export function runtimeBootstrap() {
  if (window.__RDT_CLI_RUNTIME__) {
    return;
  }

  const OBSERVED = "observed";
  const INFERRED = "inferred";
  const STRUCTURAL_ONLY = "structural-only";
  const ACTUAL_DURATION = "actual-duration";
  const MIXED = "mixed";
  const COMMIT = "commit";
  const ENGINE_AUTO = "auto";
  const ENGINE_CUSTOM = "custom";
  const ENGINE_DEVTOOLS = "devtools";
  const NO_REACT_WARNING = "No React fiber roots were detected on the current page";
  const NO_SOURCE_WARNING = "No source location is available for this node in the current build";
  const REASON_LIMITATION = "render participation is read from React's own work flags; rerender reasons are derived by comparing each fiber with its previous version";
  const RANKING_FALLBACK_LIMITATION = "duration metrics were unavailable; ranking falls back to changed subtree breadth";
  const FLAMEGRAPH_FALLBACK_LIMITATION = "duration metrics were unavailable; flamegraph timings fall back to null values";
  const COMMIT_RANKING_WARNING = "Duration metrics were unavailable for this commit; ranking uses changed subtree breadth";
  const COMMIT_DETAIL_WARNING = "Duration metrics were unavailable for this commit; subtree ranking uses structural fallbacks";
  const COMMIT_FLAMEGRAPH_WARNING = "Duration metrics were unavailable for this commit; flamegraph emphasizes changed subtree structure";
  const COMMIT_LIST_WARNING = "Duration metrics were unavailable for this commit; ranked views use structural fallbacks";
  const PROFILER_FOLLOWUP_WARNING = "Profiler data is commit-oriented only; use inspect/tree snapshots for follow-up analysis";
  const PROFILER_STRUCTURAL_WARNING = "The current React build does not expose render durations; the profiler still reports which components rendered and why";
  const INITIAL_MOUNT_WARNING = "Initial mount commits can dominate the first recorded commit after profiler start";

  const MAX_PROFILER_COMMITS = 200;

  // Every page load gets its own id so snapshot ids from a previous load can never resolve to new nodes.
  const loadId = Date.now().toString(36).slice(-6);

  const RENDERING_TAGS = new Set([0, 1, 2, 9, 11, 14, 15]);
  const COMPONENT_TAGS = new Set([0, 1, 2, 11, 15]);
  const OUTLINE_TAGS = new Set([0, 1, 2, 9, 10, 11, 13, 15, 31]);
  const HOST_TAGS = new Set([5, 26, 27]);
  const FUNCTION_TAGS = new Set([0, 2, 11, 15]);

  const state = {
    nextNodeId: 1,
    nextSnapshotId: 1,
    nextRootId: 1,
    fiberIds: new WeakMap(),
    roots: new Map(),
    renderers: new Map(),
    snapshotIndex: new Map(),
    snapshotStores: {
      [ENGINE_CUSTOM]: {
        latestSnapshotId: null,
        maxSnapshots: 5,
        snapshots: new Map(),
      },
      [ENGINE_DEVTOOLS]: {
        latestSnapshotId: null,
        maxSnapshots: 5,
        snapshots: new Map(),
      },
    },
    profiler: {
      active: false,
      profileId: null,
      enginePreference: ENGINE_AUTO,
      selectedEngine: ENGINE_CUSTOM,
      startedAt: null,
      stoppedAt: null,
      events: [],
      nextCommitId: 1,
      knownNodeIds: new Set(),
      sourceHandles: new Map(),
      droppedCommitCount: 0,
      captureError: null,
      profileIndex: new Map(),
      profilesByEngine: {
        [ENGINE_CUSTOM]: new Map(),
        [ENGINE_DEVTOOLS]: new Map(),
      },
      maxProfiles: 10,
    },
    overlay: null,
  };

  const commonLimitations = {
    snapshot: [
      "node ids identify a mounted component instance; a remount or page reload assigns new ids",
      "snapshot contents are frozen at collection time and do not follow later updates",
    ],
    inspect: [
      "hooks are simplified serialized state derived from memoizedState",
      "ownerStack is a lightweight owner chain, not a full component stack",
      "source is where the element was created and definedIn is the first JSX element inside the component; both need a development build",
    ],
    profiler: [
      "nodeCount is live tree size at commit, not changed fiber count",
      "parent-render is assigned by elimination when a component rendered without its own prop, state, hook, or context change",
    ],
  };

  function hasDurationMetrics(measurementMode) {
    return measurementMode === ACTUAL_DURATION || measurementMode === MIXED;
  }

  function getSelectedEngine(preferredEngine) {
    return detectDevtoolsCapabilities(preferredEngine).selectedEngine;
  }

  function getSnapshotStore(engineName) {
    return state.snapshotStores[engineName] || state.snapshotStores[ENGINE_CUSTOM];
  }

  function getProfilerStore(engineName) {
    return state.profiler.profilesByEngine[engineName] || state.profiler.profilesByEngine[ENGINE_CUSTOM];
  }

  function getProfilerLimitations(measurementMode) {
    const limitations = commonLimitations.profiler.slice();
    if (!hasDurationMetrics(measurementMode)) {
      limitations.splice(1, 0, "component durations are not measured");
    }
    return limitations;
  }

  function normalizeEnginePreference(value) {
    if (value === ENGINE_CUSTOM || value === ENGINE_DEVTOOLS) {
      return value;
    }

    return ENGINE_AUTO;
  }

  function detectDurationMetricsFromRoots() {
    const stack = [];
    for (const entry of state.roots.values()) {
      const current = entry.root?.current?.child || null;
      if (current) {
        stack.push(current);
      }
    }

    while (stack.length) {
      const fiber = stack.pop();
      if (!fiber) {
        continue;
      }

      if (typeof fiber.actualDuration === "number") {
        return true;
      }

      if (fiber.sibling) {
        stack.push(fiber.sibling);
      }

      if (fiber.child) {
        stack.push(fiber.child);
      }
    }

    return false;
  }

  function getRendererVersions() {
    const versions = [];
    for (const renderer of state.renderers.values()) {
      const version = renderer?.version || renderer?.reconcilerVersion || null;
      if (version && !versions.includes(String(version))) {
        versions.push(String(version));
      }
    }
    return versions;
  }

  function getHighestRendererMajor(versions) {
    const majors = (versions || [])
      .map((version) => Number.parseInt(String(version).split(".")[0], 10))
      .filter((value) => Number.isInteger(value));

    if (!majors.length) {
      return null;
    }

    return Math.max(...majors);
  }

  function getSourceCapability(details) {
    const rendererVersions = getRendererVersions();
    const location = details?.source || details?.definedIn || null;
    if (location) {
      const legacy = location.origin === "debug-source";
      return {
        status: "ok",
        mode: legacy ? "legacy-debug-source" : "debug-stack",
        available: true,
        rendererVersions,
        reason: legacy
          ? "_debugSource is available for the inspected node"
          : "React recorded an owner stack for the inspected node",
      };
    }

    const highestRendererMajor = getHighestRendererMajor(rendererVersions);
    const react19OrNewer = highestRendererMajor != null && highestRendererMajor >= 19;
    return {
      status: "partial",
      mode: react19OrNewer ? "react19-stack-unavailable" : "build-stripped-or-unavailable",
      available: false,
      rendererVersions,
      reason: react19OrNewer
        ? "React did not record an owner stack for this node; production builds and root nodes have none"
        : "_debugSource is unavailable in the current build or runtime",
    };
  }

  function isHostLikeTagName(tagName) {
    return typeof tagName === "string" && tagName.startsWith("Host");
  }

  function detectDevtoolsCapabilities(preferredEngine) {
    const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__ || null;
    const rendererCount = state.renderers.size;
    const rendererVersions = getRendererVersions();
    const rootCount = Array.from(state.roots.values()).filter((entry) => entry.root?.current?.child).length;
    const reactDetected = rootCount > 0;
    const durationMetricsAvailable = detectDurationMetricsFromRoots();
    const canUseDevtoolsEngine = Boolean(hook) && rendererCount > 0 && rootCount > 0;
    const normalizedPreference = normalizeEnginePreference(preferredEngine);
    const recommendedEngine = canUseDevtoolsEngine ? ENGINE_DEVTOOLS : ENGINE_CUSTOM;
    const selectedEngine = normalizedPreference === ENGINE_AUTO
      ? recommendedEngine
      : (normalizedPreference === ENGINE_DEVTOOLS && canUseDevtoolsEngine ? ENGINE_DEVTOOLS : ENGINE_CUSTOM);

    return {
      hookPresent: Boolean(hook),
      rendererCount,
      rendererVersions,
      rootCount,
      reactDetected,
      durationMetricsAvailable,
      canUseDevtoolsEngine,
      inspectionAvailable: reactDetected,
      profilerAvailable: reactDetected,
      selectedEngine,
      recommendedEngine,
      availableEngines: canUseDevtoolsEngine
        ? [ENGINE_CUSTOM, ENGINE_DEVTOOLS]
        : [ENGINE_CUSTOM],
      enginePreference: normalizedPreference,
      engineFallback: normalizedPreference === ENGINE_DEVTOOLS && selectedEngine !== ENGINE_DEVTOOLS,
      engineReasons: canUseDevtoolsEngine
        ? [
            "React renderer roots are available through the DevTools global hook",
            durationMetricsAvailable
              ? "React runtime exposes duration metrics for at least one live fiber"
              : "DevTools-aligned engine is available, but duration metrics are not exposed in the current runtime",
          ]
        : [
            "Falling back to the custom engine because DevTools-aligned renderer data is not yet available on this page",
          ],
    };
  }

  function buildEngineMetadata(preferredEngine) {
    const capabilities = detectDevtoolsCapabilities(preferredEngine);
    return buildResolvedEngineMetadata(capabilities.enginePreference, capabilities.selectedEngine, capabilities);
  }

  function buildResolvedEngineMetadata(enginePreference, selectedEngine, capabilitiesInput) {
    const capabilities = capabilitiesInput || detectDevtoolsCapabilities(enginePreference);
    const resolvedEngine = selectedEngine || capabilities.selectedEngine;
    return {
      enginePreference: normalizeEnginePreference(enginePreference),
      engine: resolvedEngine,
      selectedEngine: resolvedEngine,
      recommendedEngine: capabilities.recommendedEngine,
      availableEngines: capabilities.availableEngines,
      engineFallback: normalizeEnginePreference(enginePreference) === ENGINE_DEVTOOLS && resolvedEngine !== ENGINE_DEVTOOLS,
      engineReasons: capabilities.engineReasons,
      inspectionSource: resolvedEngine === ENGINE_DEVTOOLS ? "devtools-aligned-fiber" : "custom-fiber",
      measurementSource: resolvedEngine === ENGINE_DEVTOOLS ? "devtools-hook-profiler" : "custom-snapshot-profiler",
      snapshotModel: resolvedEngine === ENGINE_DEVTOOLS ? "snapshot-scoped-devtools-aligned" : "snapshot-scoped-custom",
      devtoolsCapabilities: {
        hookPresent: capabilities.hookPresent,
        rendererCount: capabilities.rendererCount,
        rootCount: capabilities.rootCount,
        durationMetricsAvailable: capabilities.durationMetricsAvailable,
        inspectionAvailable: capabilities.inspectionAvailable,
        profilerAvailable: capabilities.profilerAvailable,
      },
    };
  }

  function createRuntimeError(code, message, details) {
    return {
      __rdtError: true,
      code,
      message,
      details: details || null,
    };
  }

  const tagNames = {
    0: "FunctionComponent",
    1: "ClassComponent",
    3: "HostRoot",
    4: "HostPortal",
    5: "HostComponent",
    6: "HostText",
    7: "Fragment",
    8: "Mode",
    9: "ContextConsumer",
    10: "ContextProvider",
    11: "ForwardRef",
    12: "Profiler",
    13: "SuspenseComponent",
    14: "MemoComponent",
    15: "SimpleMemoComponent",
    16: "LazyComponent",
    19: "SuspenseListComponent",
    22: "OffscreenComponent",
    23: "LegacyHiddenComponent",
    24: "CacheComponent",
    25: "TracingMarkerComponent",
    26: "HostHoistable",
    27: "HostSingleton",
    30: "ViewTransitionComponent",
    31: "ActivityComponent",
  };

  // React keeps two fibers per mounted instance and swaps them on every update.
  // Sharing one id across the pair keeps node ids stable for the lifetime of the instance.
  function getFiberId(fiber) {
    let id = state.fiberIds.get(fiber);
    if (!id && fiber.alternate) {
      id = state.fiberIds.get(fiber.alternate);
    }
    if (!id) {
      id = "n" + state.nextNodeId++;
    }

    state.fiberIds.set(fiber, id);
    return id;
  }

  function getRootState(root) {
    let entry = state.roots.get(root);
    if (!entry) {
      entry = {
        rootId: "root-" + state.nextRootId++,
        rendererId: null,
        root,
      };
      state.roots.set(root, entry);
    }

    return entry;
  }

  function pruneSnapshots(engineName) {
    const store = getSnapshotStore(engineName);
    while (store.snapshots.size > store.maxSnapshots) {
      const oldestSnapshotId = store.snapshots.keys().next().value;
      if (!oldestSnapshotId) {
        break;
      }

      store.snapshots.delete(oldestSnapshotId);
      state.snapshotIndex.delete(oldestSnapshotId);
      if (store.latestSnapshotId === oldestSnapshotId) {
        store.latestSnapshotId = store.snapshots.size
          ? Array.from(store.snapshots.keys()).pop()
          : null;
      }
    }
  }

  function pruneProfiles(engineName) {
    const store = getProfilerStore(engineName);
    while (store.size > state.profiler.maxProfiles) {
      const oldestProfileId = store.keys().next().value;
      if (!oldestProfileId) {
        break;
      }
      store.delete(oldestProfileId);
      state.profiler.profileIndex.delete(oldestProfileId);
    }
  }

  function describeElementType(type) {
    if (typeof type === "string") {
      return type;
    }
    return getTypeName(type) || "Anonymous";
  }

  function safeSerialize(value, depth = 0, ancestors) {
    if (value == null || typeof value === "boolean") {
      return value;
    }

    if (typeof value === "string") {
      return value.length > 2000
        ? value.slice(0, 2000) + "[+" + (value.length - 2000) + " more characters]"
        : value;
    }

    if (typeof value === "number") {
      return Number.isFinite(value) ? value : String(value);
    }

    if (typeof value === "bigint") {
      return String(value);
    }

    if (typeof value === "function") {
      return value.name ? "[Function: " + value.name + "]" : "[Function]";
    }

    if (typeof value === "symbol") {
      return value.toString();
    }

    if (value.$$typeof && "props" in value) {
      return "[ReactElement <" + describeElementType(value.type) + ">]";
    }

    if (typeof Node !== "undefined" && value instanceof Node) {
      return "[" + (value.nodeType === 1 ? "Element <" + value.nodeName.toLowerCase() + ">" : "Node " + value.nodeName) + "]";
    }

    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "[Invalid Date]" : value.toISOString();
    }

    if (value instanceof RegExp || value instanceof Error) {
      return String(value);
    }

    if (typeof value.then === "function") {
      return "[Promise]";
    }

    if (depth > 3) {
      return "[MaxDepth]";
    }

    // Only ancestors count as circular; the same object referenced twice side by side is legitimate data.
    const path = ancestors || [];
    if (path.includes(value)) {
      return "[Circular]";
    }
    path.push(value);

    try {
      if (value instanceof Map || value instanceof Set) {
        const isMap = value instanceof Map;
        return {
          $type: isMap ? "Map" : "Set",
          size: value.size,
          entries: Array.from(value).slice(0, 20).map((entry) => safeSerialize(entry, depth + 1, path)),
        };
      }

      if (Array.isArray(value)) {
        const items = value.slice(0, 20).map((item) => safeSerialize(item, depth + 1, path));
        if (value.length > 20) {
          items.push("[+" + (value.length - 20) + " more items]");
        }
        return items;
      }

      const output = {};
      const keys = Object.keys(value);
      for (const key of keys.slice(0, 30)) {
        try {
          output[key] = safeSerialize(value[key], depth + 1, path);
        } catch {
          output[key] = "[Unreadable]";
        }
      }
      if (keys.length > 30) {
        output["[truncated]"] = "+" + (keys.length - 30) + " more keys";
      }
      return output;
    } finally {
      path.pop();
    }
  }

  // Bounded structural comparison. It answers "is this provably the same value?", so every doubt returns false.
  function isStructurallyEqual(left, right, depth = 0, budget = { remaining: 20000 }) {
    if (Object.is(left, right)) {
      return true;
    }

    budget.remaining -= 1;
    if (budget.remaining < 0 || depth > 8 || typeof left !== typeof right || left == null || right == null) {
      return false;
    }

    if (typeof left === "function") {
      return left.toString() === right.toString();
    }

    if (typeof left !== "object" || Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) {
      return false;
    }

    if (left.$$typeof) {
      return left.$$typeof === right.$$typeof
        && left.type === right.type
        && left.key === right.key
        && isStructurallyEqual(left.props, right.props, depth + 1, budget);
    }

    if (Array.isArray(left)) {
      return left.length === right.length
        && left.every((item, index) => isStructurallyEqual(item, right[index], depth + 1, budget));
    }

    if (left instanceof Date) {
      return left.getTime() === right.getTime();
    }

    const prototype = Object.getPrototypeOf(left);
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
      return false;
    }

    const leftKeys = Object.keys(left);
    return leftKeys.length === Object.keys(right).length
      && leftKeys.every((key) => key in right && isStructurallyEqual(left[key], right[key], depth + 1, budget));
  }

  function getCommitEvents() {
    return state.profiler.events.filter((event) => event.eventType === COMMIT);
  }

  function getSnapshotLimitations() {
    return commonLimitations.snapshot.slice();
  }

  function getObservedTree(runtimeWarnings, tree, preferredEngine) {
    const engineMeta = buildEngineMetadata(preferredEngine);
    return {
      ...engineMeta,
      snapshotId: null,
      snapshotScoped: true,
      identityStableAcrossCommits: true,
      observationLevel: OBSERVED,
      limitations: getSnapshotLimitations(),
      runtimeWarnings,
      generatedAt: tree.generatedAt,
      reactDetected: tree.reactDetected,
      roots: tree.roots,
      nodes: tree.nodes,
      selectedNodeId: tree.selectedNodeId,
    };
  }

  function getCommitNotFoundError(commitId) {
    return createRuntimeError(
      "commit-not-found",
      "Commit \"" + commitId + "\" is not available in the current profiler buffer.",
      { commitId },
    );
  }

  function getProfileNotFoundError(profileId) {
    return createRuntimeError(
      "profile-not-found",
      "Profile \"" + profileId + "\" is not available in the current profiler history.",
      { profileId },
    );
  }

  function getNoProfileError() {
    return createRuntimeError("profiler-no-data", "No profile has been recorded since the page was loaded.", null);
  }

  function getCommitObservation(measurementMode, warning, extraLimitations) {
    return {
      observationLevel: measurementMode === ACTUAL_DURATION ? OBSERVED : INFERRED,
      limitations: getProfilerLimitations(measurementMode).concat(
        measurementMode === ACTUAL_DURATION
          ? [REASON_LIMITATION]
          : extraLimitations,
      ),
      runtimeWarnings: measurementMode === ACTUAL_DURATION ? [] : [warning],
    };
  }

  function getTypeName(type) {
    if (!type) {
      return null;
    }

    if (typeof type === "function") {
      return type.displayName || type.name || null;
    }

    if (typeof type === "object") {
      if (typeof type.displayName === "string" && type.displayName) {
        return type.displayName;
      }
      if (type.render) {
        return getTypeName(type.render);
      }
      if (type.type) {
        return getTypeName(type.type);
      }
    }

    return null;
  }

  function getDisplayName(fiber) {
    if (!fiber) {
      return null;
    }

    if (typeof fiber.type === "string") {
      return fiber.type;
    }

    const fallback = fiber._debugInfo?.name || tagNames[fiber.tag] || "Anonymous";

    if (fiber.tag === 9 || fiber.tag === 10) {
      const context = fiber.type?._context || fiber.type;
      return (context?.displayName || "Context") + (fiber.tag === 10 ? ".Provider" : ".Consumer");
    }

    if (fiber.tag === 14) {
      const explicitName = fiber.elementType?.displayName;
      return explicitName || "Memo(" + (getTypeName(fiber.type) || "Anonymous") + ")";
    }

    // elementType keeps the memo/lazy wrapper, type is what React actually renders.
    return getTypeName(fiber.elementType) || getTypeName(fiber.type) || fallback;
  }

  function parseStackFrame(line) {
    const match = line.match(/^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/)
      || line.match(/^(.*?)@(.+?):(\d+):(\d+)\s*$/);
    if (!match) {
      return null;
    }

    return {
      functionName: match[1] || null,
      fileName: match[2],
      lineNumber: Number(match[3]),
      columnNumber: Number(match[4]),
    };
  }

  function isLibraryFrame(frame) {
    return /\/node_modules\/|\/\.vite\/deps\//.test(frame.fileName);
  }

  // React 19 replaced _debugSource with an Error captured where the element was created.
  function getStackLocation(debugStack) {
    const stack = typeof debugStack === "string" ? debugStack : debugStack?.stack;
    if (!stack) {
      return null;
    }

    const lines = String(stack).split("\n");
    const topIndex = lines.findIndex((line) => line.includes("react-stack-top-frame"));
    const frames = [];
    for (const line of lines.slice(topIndex + 1)) {
      if (/react[-_]stack[-_]bottom[-_]frame/.test(line)) {
        break;
      }
      const frame = parseStackFrame(line);
      if (frame) {
        frames.push(frame);
      }
    }

    // The first frame is the JSX runtime itself.
    const callers = frames.slice(1).filter((frame) => !/UnknownOwner|fakeJSXCallSite/.test(frame.functionName || ""));
    const frame = callers.find((candidate) => !isLibraryFrame(candidate)) || callers[0] || null;
    return frame ? { ...frame, origin: "debug-stack", inLibrary: isLibraryFrame(frame) } : null;
  }

  function getFiberSource(fiber) {
    const source = fiber?._debugSource;
    if (!source) {
      return null;
    }

    return {
      fileName: source.fileName || null,
      lineNumber: source.lineNumber || null,
      columnNumber: source.columnNumber || null,
      origin: "debug-source",
    };
  }

  // Stacks are kept unparsed at collection time because formatting thousands of them is slow.
  function getSourceHandle(fiber) {
    return getFiberSource(fiber) || fiber?._debugStack || null;
  }

  function resolveSourceHandle(handle) {
    if (!handle) {
      return null;
    }
    return handle.origin === "debug-source" ? handle : getStackLocation(handle);
  }

  function getOwnerStack(fiber) {
    const stack = [];
    let current = fiber?._debugOwner || fiber?.return || null;

    while (current && stack.length < 25) {
      if (typeof current.tag === "number") {
        stack.push({
          id: getFiberId(current),
          displayName: getDisplayName(current),
        });
        current = current._debugOwner || current.return || null;
      } else {
        // Server components show up as plain descriptors instead of fibers.
        stack.push({
          id: null,
          displayName: current.name || "Anonymous",
          environment: current.env || null,
        });
        current = current.owner || null;
      }
    }

    return stack;
  }

  function isEffectState(value) {
    return Boolean(value) && typeof value === "object" && "create" in value && "deps" in value && typeof value.tag === "number";
  }

  function getHookNodes(fiber) {
    const nodes = [];
    if (!fiber || !FUNCTION_TAGS.has(fiber.tag)) {
      return nodes;
    }

    let cursor = fiber.memoizedState || null;
    while (cursor && typeof cursor === "object" && "next" in cursor && nodes.length < 50) {
      nodes.push(cursor);
      cursor = cursor.next;
    }
    return nodes;
  }

  // React records hook names in development; some hooks occupy no slot and some occupy several.
  function getHookNames(fiber, hookCount) {
    const slotCounts = {
      use: 0,
      useContext: 0,
      useDebugValue: 0,
      useHostTransitionStatus: 0,
      useTransition: 2,
      useSyncExternalStore: 2,
      useActionState: 3,
      useFormState: 3,
    };
    const names = [];
    for (const name of fiber._debugHookTypes || []) {
      const slots = slotCounts[name] ?? 1;
      for (let index = 0; index < slots; index += 1) {
        names.push(name);
      }
    }
    return names.length === hookCount ? names : [];
  }

  function getHooks(fiber) {
    const nodes = getHookNodes(fiber);
    const names = getHookNames(fiber, nodes.length);
    return nodes.map((hook, index) => {
      if (isEffectState(hook.memoizedState)) {
        return {
          index,
          name: names[index] || null,
          kind: "effect",
          deps: safeSerialize(hook.memoizedState.deps),
          hasQueue: false,
        };
      }

      return {
        index,
        name: names[index] || null,
        memoizedState: safeSerialize(hook.memoizedState),
        baseState: safeSerialize(hook.baseState),
        hasQueue: Boolean(hook.queue),
      };
    });
  }

  function getContextDependencies(fiber) {
    const contexts = [];
    let cursor = fiber?.dependencies?.firstContext || null;

    while (cursor && contexts.length < 20) {
      contexts.push({
        displayName: cursor.context?.displayName || cursor.context?._context?.displayName || "Context",
        value: safeSerialize(cursor.memoizedValue),
      });
      cursor = cursor.next;
    }

    return contexts;
  }

  function getDurationMetrics(fiber) {
    const actualDuration = typeof fiber?.actualDuration === "number" ? fiber.actualDuration : null;
    const actualStartTime = typeof fiber?.actualStartTime === "number" ? fiber.actualStartTime : null;
    const treeBaseDuration = typeof fiber?.treeBaseDuration === "number" ? fiber.treeBaseDuration : null;

    return {
      actualDuration,
      actualStartTime,
      treeBaseDuration,
      totalTime: actualDuration,
      selfTime: actualDuration,
    };
  }

  function findHostDescendant(fiber) {
    const stack = [];
    if (fiber?.child) {
      stack.push(fiber.child);
    }

    while (stack.length) {
      const current = stack.pop();
      if (!current) {
        continue;
      }

      if (HOST_TAGS.has(current.tag) && current.stateNode instanceof Element) {
        return current;
      }

      if (current.sibling) {
        stack.push(current.sibling);
      }

      if (current.child) {
        stack.push(current.child);
      }
    }

    return null;
  }

  function getDomInfo(fiber) {
    const hostFiber = HOST_TAGS.has(fiber?.tag) ? fiber : findHostDescendant(fiber);
    const node = hostFiber?.stateNode;

    if (!(node instanceof Element)) {
      return null;
    }

    const rect = node.getBoundingClientRect();
    return {
      tagName: node.tagName.toLowerCase(),
      id: node.id || null,
      className: node.getAttribute("class") || null,
      textPreview: node.textContent ? node.textContent.slice(0, 120) : null,
      rect: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      },
    };
  }

  function buildNodeRecord(fiber, parentId, depth, rootId) {
    const id = getFiberId(fiber);
    return {
      id,
      parentId,
      rootId,
      depth,
      tag: fiber.tag,
      tagName: tagNames[fiber.tag] || "Unknown",
      key: fiber.key == null ? null : String(fiber.key),
      displayName: getDisplayName(fiber),
      source: getFiberSource(fiber),
      dom: getDomInfo(fiber),
    };
  }

  function buildNodeDetails(fiber, node, engineMeta) {
    return {
      ...engineMeta,
      snapshotId: null,
      snapshotScoped: true,
      identityStableAcrossCommits: true,
      observationLevel: OBSERVED,
      limitations: commonLimitations.snapshot.concat(commonLimitations.inspect),
      runtimeWarnings: [],
      id: node.id,
      displayName: node.displayName,
      tag: node.tag,
      tagName: node.tagName,
      key: node.key,
      props: safeSerialize(fiber.memoizedProps),
      // Function components keep hooks in memoizedState, which `hooks` already reports.
      state: fiber.tag === 1 ? safeSerialize(fiber.memoizedState) : null,
      hooks: getHooks(fiber),
      context: getContextDependencies(fiber),
      ownerStack: getOwnerStack(fiber),
      source: node.source,
      dom: node.dom,
    };
  }

  function traverseFiberTree(fiber, parentId, depth, rootId, output, engineMeta, reuse) {
    let current = fiber;

    while (current) {
      const id = getFiberId(current);
      const untouched = reuse && !reuse.work.has(id) ? reuse.previous.nodeDetailsById[id] : null;
      const node = untouched
        ? { ...reuse.previousNodes.get(id), parentId, depth }
        : buildNodeRecord(current, parentId, depth, rootId);
      output.nodes.push(node);
      output.nodeDetails.set(id, untouched || buildNodeDetails(current, node, engineMeta));

      const metrics = getDurationMetrics(current);
      if (reuse && !reuse.work.has(id) && metrics.actualDuration != null) {
        // React leaves the previous duration on fibers it skipped, which would look like fresh work.
        metrics.actualDuration = 0;
        metrics.totalTime = 0;
        metrics.selfTime = 0;
      }
      output.nodeMetrics.set(id, metrics);

      const sourceHandle = getSourceHandle(current);
      if (sourceHandle) {
        output.sourceHandles.set(id, sourceHandle);
        const owner = current._debugOwner;
        if (owner && typeof owner.tag === "number") {
          const ownerId = getFiberId(owner);
          if (!output.definitionHandles.has(ownerId)) {
            output.definitionHandles.set(ownerId, sourceHandle);
          }
        }
      }

      if (current.child) {
        traverseFiberTree(current.child, id, depth + 1, rootId, output, engineMeta, reuse);
      }

      current = current.sibling;
    }
  }

  function finalizeNodeMetrics(nodes, nodeMetrics) {
    const childrenById = new Map();
    for (const node of nodes) {
      if (!childrenById.has(node.id)) {
        childrenById.set(node.id, []);
      }
      if (node.parentId) {
        const siblings = childrenById.get(node.parentId) || [];
        siblings.push(node.id);
        childrenById.set(node.parentId, siblings);
      }
    }

    const nodesByDepth = nodes.slice().sort((left, right) => right.depth - left.depth);
    for (const node of nodesByDepth) {
      const metrics = nodeMetrics.get(node.id);
      if (!metrics || typeof metrics.totalTime !== "number") {
        continue;
      }

      const childIds = childrenById.get(node.id) || [];
      const childTotal = childIds.reduce((sum, childId) => {
        const childMetrics = nodeMetrics.get(childId);
        return sum + (typeof childMetrics?.totalTime === "number" ? childMetrics.totalTime : 0);
      }, 0);

      metrics.selfTime = Math.max(0, metrics.totalTime - childTotal);
    }
  }

  function getLiveRoots() {
    return Array.from(state.roots.values()).filter((entry) => entry.root?.current?.child);
  }

  function collectLiveTree(preferredEngine, reuse) {
    const output = {
      nodes: [],
      nodeDetails: new Map(),
      nodeMetrics: new Map(),
      sourceHandles: new Map(),
      definitionHandles: new Map(),
    };
    const engineMeta = buildEngineMetadata(preferredEngine);
    const roots = [];

    for (const entry of getLiveRoots()) {
      const firstFiber = entry.root.current.child;
      roots.push({
        id: entry.rootId,
        rendererId: entry.rendererId,
        nodeId: getFiberId(firstFiber),
      });
      traverseFiberTree(firstFiber, null, 0, entry.rootId, output, engineMeta, reuse);
    }

    finalizeNodeMetrics(output.nodes, output.nodeMetrics);

    return {
      generatedAt: new Date().toISOString(),
      reactDetected: roots.length > 0,
      roots,
      selectedNodeId: null,
      ...output,
    };
  }

  function visitLiveFibers(visitor) {
    for (const entry of getLiveRoots()) {
      const stack = [entry.root.current.child];
      while (stack.length) {
        const fiber = stack.pop();
        if (visitor(fiber) === false) {
          return;
        }
        if (fiber.sibling) {
          stack.push(fiber.sibling);
        }
        if (fiber.child) {
          stack.push(fiber.child);
        }
      }
    }
  }

  // Status checks run around every command, so they count fibers without serializing them.
  function describeTree() {
    let nodeCount = 0;
    visitLiveFibers(() => {
      nodeCount += 1;
    });
    const roots = getLiveRoots().map((entry) => ({
      id: entry.rootId,
      rendererId: entry.rendererId,
      nodeId: getFiberId(entry.root.current.child),
    }));
    return { reactDetected: roots.length > 0, roots, nodeCount };
  }

  function countComponents(name) {
    let count = 0;
    visitLiveFibers((fiber) => {
      if (COMPONENT_TAGS.has(fiber.tag) && getDisplayName(fiber) === name) {
        count += 1;
      }
    });
    return count;
  }

  function serializeSnapshot(snapshot, preferredEngine) {
    const engineMeta = snapshot.engineMeta || buildEngineMetadata(preferredEngine);
    return {
      ...engineMeta,
      snapshotId: snapshot.snapshotId,
      snapshotScoped: true,
      identityStableAcrossCommits: true,
      observationLevel: OBSERVED,
      limitations: getSnapshotLimitations(),
      runtimeWarnings: [],
      generatedAt: snapshot.generatedAt,
      reactDetected: snapshot.reactDetected,
      roots: snapshot.roots,
      nodes: snapshot.nodes,
      selectedNodeId: snapshot.selectedNodeId,
    };
  }

  function clampTopLimit(value, fallback = 10) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return fallback;
    }

    return Math.max(1, Math.floor(numeric));
  }

  function summarizeRoot(root, nodesById) {
    const node = nodesById.get(root.nodeId) || null;
    return {
      rootId: root.id,
      rendererId: root.rendererId,
      nodeId: root.nodeId,
      displayName: node?.displayName || null,
      tagName: node?.tagName || null,
    };
  }

  function collectTopLevelComponents(snapshot, limit) {
    const nodes = snapshot.nodes || [];
    const seen = new Set();
    const components = [];

    for (const root of snapshot.roots || []) {
      let candidates = nodes.filter((node) => {
        return node.rootId === root.id && node.depth === 1 && !isHostLikeTagName(node.tagName);
      });

      if (candidates.length === 0) {
        const fallbackDepth = nodes
          .filter((node) => node.rootId === root.id && !isHostLikeTagName(node.tagName))
          .reduce((minimum, node) => Math.min(minimum, node.depth), Number.POSITIVE_INFINITY);

        if (Number.isFinite(fallbackDepth)) {
          candidates = nodes.filter((node) => {
            return node.rootId === root.id && node.depth === fallbackDepth && !isHostLikeTagName(node.tagName);
          });
        }
      }

      for (const candidate of candidates) {
        const dedupeKey = `${candidate.rootId}:${candidate.displayName}:${candidate.tagName}:${candidate.depth}`;
        if (seen.has(dedupeKey)) {
          continue;
        }

        seen.add(dedupeKey);
        components.push({
          rootId: candidate.rootId,
          nodeId: candidate.id,
          displayName: candidate.displayName,
          tagName: candidate.tagName,
          depth: candidate.depth,
        });

        if (components.length >= limit) {
          return components;
        }
      }
    }

    return components;
  }

  function treeStats(top, preferredEngine) {
    const observedTree = collectTree(preferredEngine);
    const nodes = observedTree.nodes || [];
    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    const topLimit = clampTopLimit(top, 10);
    const topLevelComponents = observedTree.snapshotId
      ? collectTopLevelComponents(observedTree, topLimit)
      : [];

    return {
      enginePreference: observedTree.enginePreference,
      engine: observedTree.engine,
      selectedEngine: observedTree.selectedEngine,
      recommendedEngine: observedTree.recommendedEngine,
      availableEngines: observedTree.availableEngines,
      engineFallback: observedTree.engineFallback,
      engineReasons: observedTree.engineReasons,
      inspectionSource: observedTree.inspectionSource,
      measurementSource: observedTree.measurementSource,
      snapshotModel: observedTree.snapshotModel,
      devtoolsCapabilities: observedTree.devtoolsCapabilities,
      snapshotId: observedTree.snapshotId || null,
      snapshotScoped: true,
      identityStableAcrossCommits: true,
      observationLevel: OBSERVED,
      limitations: getSnapshotLimitations(),
      runtimeWarnings: observedTree.runtimeWarnings || [],
      generatedAt: observedTree.generatedAt || null,
      reactDetected: observedTree.reactDetected,
      rootCount: (observedTree.roots || []).length,
      nodeCount: nodes.length,
      rootSummaries: (observedTree.roots || []).map((root) => summarizeRoot(root, nodesById)),
      topLevelComponents,
      topLevelComponentCount: topLevelComponents.length,
    };
  }

  function cacheSnapshot(tree, preferredEngine) {
    const selectedEngine = getSelectedEngine(preferredEngine);
    const store = getSnapshotStore(selectedEngine);
    const snapshotId = "snapshot-" + loadId + "-" + state.nextSnapshotId++;
    const snapshot = {
      snapshotId,
      generatedAt: tree.generatedAt,
      reactDetected: tree.reactDetected,
      roots: tree.roots,
      nodes: tree.nodes,
      selectedNodeId: tree.selectedNodeId,
      nodeDetails: tree.nodeDetails,
      nodeMetrics: tree.nodeMetrics,
      sourceHandles: tree.sourceHandles,
      definitionHandles: tree.definitionHandles,
      enginePreference: normalizeEnginePreference(preferredEngine),
      selectedEngine,
      engineMeta: buildResolvedEngineMetadata(preferredEngine, selectedEngine),
    };

    store.snapshots.set(snapshot.snapshotId, snapshot);
    store.latestSnapshotId = snapshot.snapshotId;
    state.snapshotIndex.set(snapshot.snapshotId, selectedEngine);
    pruneSnapshots(selectedEngine);
    return snapshot;
  }

  function collectTree(preferredEngine) {
    const liveTree = collectLiveTree(preferredEngine);
    if (!liveTree.reactDetected) {
      return getObservedTree([NO_REACT_WARNING], liveTree, preferredEngine);
    }

    const snapshot = cacheSnapshot(liveTree, preferredEngine);
    return serializeSnapshot(snapshot, preferredEngine);
  }

  function resolveSnapshot(snapshotId, createIfMissing = true, preferredEngine) {
    if (snapshotId) {
      const indexedEngine = state.snapshotIndex.get(snapshotId);
      const indexedStore = indexedEngine ? getSnapshotStore(indexedEngine) : null;
      const pageReloaded = !snapshotId.startsWith("snapshot-" + loadId + "-");
      return indexedStore?.snapshots.get(snapshotId) || createRuntimeError(
        "snapshot-expired",
        "Snapshot \"" + snapshotId + "\" is no longer available because "
          + (pageReloaded ? "it was not collected during the current page load" : "newer snapshots replaced it")
          + ". Collect a fresh snapshot and look the node up again.",
        { snapshotId, reason: pageReloaded ? "different-page-load" : "evicted" },
      );
    }

    const selectedEngine = getSelectedEngine(preferredEngine);
    const store = getSnapshotStore(selectedEngine);
    if (store.latestSnapshotId) {
      return store.snapshots.get(store.latestSnapshotId) || null;
    }

    if (!createIfMissing) {
      return null;
    }

    const snapshot = collectTree(preferredEngine);
    if (!snapshot.reactDetected || !snapshot.snapshotId) {
      return null;
    }

    const indexedEngine = state.snapshotIndex.get(snapshot.snapshotId);
    const indexedStore = indexedEngine ? getSnapshotStore(indexedEngine) : null;
    return indexedStore?.snapshots.get(snapshot.snapshotId) || null;
  }

  function getProfilerCommit(commitId) {
    return state.profiler.events.find((event) => event.eventType === COMMIT && event.commitId === commitId) || null;
  }

  function getNodeNotFoundError(nodeId, context) {
    return createRuntimeError(
      "node-not-found",
      `Node "${nodeId}" does not exist in ${context.commitId ? `commit "${context.commitId}"` : `snapshot "${context.snapshotId}"`}.`,
      { nodeId, ...context },
    );
  }

  function attachLocations(details, nodeId, sourceHandles, definitionHandles) {
    const source = resolveSourceHandle(sourceHandles?.get(nodeId));
    const definedIn = resolveSourceHandle(definitionHandles?.get(nodeId));
    return {
      ...details,
      runtimeWarnings: source || definedIn ? details.runtimeWarnings : details.runtimeWarnings.concat(NO_SOURCE_WARNING),
      source,
      definedIn,
    };
  }

  function inspectNode(nodeId, snapshotId, commitId, preferredEngine) {
    if (commitId) {
      const commit = getProfilerCommit(commitId);
      if (!commit) {
        return getCommitNotFoundError(commitId);
      }

      const details = commit.nodeDetailsById[nodeId];
      if (!details) {
        return getNodeNotFoundError(nodeId, { commitId });
      }

      const handles = state.profiler.sourceHandles.get(commitId);
      return {
        ...(commit.engineMeta || buildResolvedEngineMetadata(
          preferredEngine || commit.enginePreference,
          commit.selectedEngine || commit.engine,
        )),
        ...attachLocations(details, nodeId, handles?.sourceHandles, handles?.definitionHandles),
        commitId,
        profiler: commit.nodeAnalysisById[nodeId] || null,
        metrics: commit.nodeMetricsById[nodeId] || null,
      };
    }

    const snapshot = resolveSnapshot(snapshotId, true, preferredEngine);
    if (snapshot?.__rdtError) {
      return snapshot;
    }

    if (!snapshot) {
      return createRuntimeError("not-react-app", NO_REACT_WARNING, null);
    }

    const details = snapshot.nodeDetails.get(nodeId);
    if (!details) {
      return getNodeNotFoundError(nodeId, { snapshotId: snapshot.snapshotId });
    }

    return {
      ...attachLocations(details, nodeId, snapshot.sourceHandles, snapshot.definitionHandles),
      snapshotId: snapshot.snapshotId,
    };
  }

  function treeOutline(options) {
    const { snapshotId, rootNodeId, preferredEngine, includeHost, expandSiblings } = options || {};
    const maxDepth = options?.depth == null ? Number.POSITIVE_INFINITY : options.depth;
    const maxNodes = options?.maxNodes == null ? 200 : options.maxNodes;

    let snapshot;
    if (snapshotId) {
      snapshot = resolveSnapshot(snapshotId, false, preferredEngine);
      if (snapshot.__rdtError) {
        return snapshot;
      }
    } else {
      const collected = collectTree(preferredEngine);
      if (!collected.snapshotId) {
        return createRuntimeError("not-react-app", NO_REACT_WARNING, null);
      }
      snapshot = resolveSnapshot(collected.snapshotId, false, preferredEngine);
    }

    const isVisible = (node) => OUTLINE_TAGS.has(node.tag) || (includeHost && HOST_TAGS.has(node.tag));
    const childrenById = new Map();
    const topLevel = [];
    const visibleAncestor = new Map();
    let componentCount = 0;
    let rootDepthNode = null;

    // Nodes are stored parent-first, so a single pass can attach each one to its closest visible ancestor.
    for (const node of snapshot.nodes) {
      const parentAnchor = node.parentId ? visibleAncestor.get(node.parentId) || null : null;
      if (COMPONENT_TAGS.has(node.tag)) {
        componentCount += 1;
      }
      if (node.id === rootNodeId) {
        rootDepthNode = node;
      }
      if (!isVisible(node) && node.id !== rootNodeId) {
        visibleAncestor.set(node.id, parentAnchor);
        continue;
      }

      visibleAncestor.set(node.id, node.id);
      if (parentAnchor) {
        if (!childrenById.has(parentAnchor)) {
          childrenById.set(parentAnchor, []);
        }
        childrenById.get(parentAnchor).push(node);
      } else {
        topLevel.push(node);
      }
    }

    if (rootNodeId && !rootDepthNode) {
      return getNodeNotFoundError(rootNodeId, { snapshotId: snapshot.snapshotId });
    }

    const lines = [];
    let truncated = false;
    let collapsedCount = 0;

    function countNested(node) {
      return (childrenById.get(node.id) || []).reduce((sum, child) => sum + 1 + countNested(child), 0);
    }

    function writeSiblings(siblings, depth) {
      const indent = "  ".repeat(depth);
      let index = 0;
      while (index < siblings.length) {
        if (lines.length >= maxNodes) {
          truncated = true;
          return;
        }

        const node = siblings[index];
        let runEnd = index + 1;
        while (runEnd < siblings.length && siblings[runEnd].displayName === node.displayName) {
          runEnd += 1;
        }

        const children = childrenById.get(node.id) || [];
        const hidden = depth + 1 > maxDepth ? countNested(node) : 0;
        lines.push(
          indent + node.displayName
            + (node.key == null ? "" : " key=" + JSON.stringify(node.key))
            + " [" + node.id + "]"
            + (hidden ? " (+" + hidden + " nested)" : ""),
        );
        if (!hidden) {
          writeSiblings(children, depth + 1);
        }

        const repeats = runEnd - index - 1;
        if (!expandSiblings && repeats >= 3) {
          lines.push(indent + "... " + repeats + " more " + node.displayName);
          collapsedCount += repeats;
          index = runEnd;
        } else {
          index += 1;
        }
      }
    }

    writeSiblings(rootDepthNode ? [rootDepthNode] : topLevel, 0);

    const runtimeWarnings = [];
    if (truncated) {
      runtimeWarnings.push("The outline stopped at " + maxNodes + " lines. Narrow it with --root <nodeId> or --depth <n>, or raise --max-nodes.");
    }

    return {
      ...snapshot.engineMeta,
      snapshotId: snapshot.snapshotId,
      observationLevel: OBSERVED,
      limitations: getSnapshotLimitations(),
      runtimeWarnings,
      generatedAt: snapshot.generatedAt,
      rootNodeId: rootNodeId || null,
      nodeCount: snapshot.nodes.length,
      componentCount,
      collapsedCount,
      truncated,
      outline: lines.join("\n"),
    };
  }

  function searchNodes(query, snapshotId, preferredEngine, structured, limit) {
    const snapshot = resolveSnapshot(snapshotId, true, preferredEngine);
    if (snapshot?.__rdtError) {
      return snapshot;
    }

    const normalizedLimit = limit == null ? null : Number(limit);
    if (limit != null && (!Number.isInteger(normalizedLimit) || normalizedLimit <= 0)) {
      return createRuntimeError(
        "invalid-search-limit",
        `Invalid search limit: ${limit}. Expected a positive integer.`,
        { limit },
      );
    }

    if (!snapshot) {
      return structured
        ? {
            items: [],
            query: String(query || ""),
            snapshotId: null,
            matchCount: 0,
            returnedCount: 0,
            truncated: false,
            runtimeWarnings: [],
          }
        : [];
    }

    const lower = String(query || "").toLowerCase();
    const items = snapshot.nodes.filter((node) => {
      return String(node.displayName || "").toLowerCase().includes(lower);
    }).map((node) => ({
      ...node,
      snapshotId: snapshot.snapshotId,
      engine: snapshot.selectedEngine || buildEngineMetadata(preferredEngine).selectedEngine,
    }));
    const returnedItems = normalizedLimit == null ? items : items.slice(0, normalizedLimit);

    if (!structured) {
      return returnedItems;
    }

    const runtimeWarnings = items.length === 0
      ? [
          `No matches were found in snapshot "${snapshot.snapshotId}". The component may exist in the app but not be rendered in the current UI state.`,
          "Do not treat a zero-match snapshot search as proof that the component is absent from the codebase.",
        ]
      : [];
    if (normalizedLimit != null && items.length > returnedItems.length) {
      runtimeWarnings.push(
        `Search matched ${items.length} components; returning the first ${returnedItems.length} because --limit ${normalizedLimit} was requested.`,
      );
    }

    return {
      items: returnedItems,
      query: String(query || ""),
      snapshotId: snapshot.snapshotId,
      matchCount: items.length,
      returnedCount: returnedItems.length,
      truncated: returnedItems.length < items.length,
      runtimeWarnings,
    };
  }

  function revealSource(nodeId, snapshotId, commitId, preferredEngine, structured) {
    const details = inspectNode(nodeId, snapshotId, commitId, preferredEngine);
    if (details?.__rdtError) {
      return details;
    }

    if (!structured) {
      return details.source;
    }

    const sourceCapability = getSourceCapability(details);
    return {
      status: sourceCapability.available ? "available" : "unavailable",
      available: sourceCapability.available,
      mode: sourceCapability.mode,
      reason: sourceCapability.reason,
      rendererVersions: sourceCapability.rendererVersions,
      snapshotId: details.snapshotId || snapshotId || null,
      nodeId,
      source: details.source || null,
      definedIn: details.definedIn || null,
    };
  }

  function ensureOverlay() {
    if (state.overlay?.isConnected) {
      return state.overlay;
    }

    const overlay = document.createElement("div");
    overlay.setAttribute("data-rdt-cli-overlay", "true");
    overlay.style.position = "fixed";
    overlay.style.pointerEvents = "none";
    overlay.style.zIndex = "2147483647";
    overlay.style.border = "2px solid #ff5d00";
    overlay.style.background = "rgba(255, 93, 0, 0.12)";
    overlay.style.boxSizing = "border-box";
    overlay.style.display = "none";
    document.documentElement.appendChild(overlay);
    state.overlay = overlay;
    return overlay;
  }

  function highlightNode(nodeId, snapshotId, preferredEngine) {
    const details = inspectNode(nodeId, snapshotId, null, preferredEngine);
    if (details?.__rdtError) {
      return details;
    }

    if (!details.dom?.rect) {
      return createRuntimeError("node-without-dom", `Node "${nodeId}" does not render a DOM element to highlight.`, { nodeId });
    }

    const overlay = ensureOverlay();
    overlay.style.display = "block";
    overlay.style.left = details.dom.rect.x + "px";
    overlay.style.top = details.dom.rect.y + "px";
    overlay.style.width = details.dom.rect.width + "px";
    overlay.style.height = details.dom.rect.height + "px";
    return details.dom;
  }

  function resolveFiberFromElement(element) {
    let current = element;
    while (current) {
      for (const key of Object.keys(current)) {
        if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) {
          return current[key];
        }
      }
      current = current.parentElement;
    }

    return null;
  }

  function pickNode(timeoutMs, preferredEngine) {
    return new Promise((resolve) => {
      const snapshot = collectTree(preferredEngine);
      const snapshotId = snapshot.snapshotId;

      function cleanup(result) {
        document.removeEventListener("mouseover", handleHover, true);
        document.removeEventListener("click", handleClick, true);
        if (state.overlay) {
          state.overlay.style.display = "none";
        }
        resolve(result);
      }

      function handleHover(event) {
        const fiber = resolveFiberFromElement(event.target);
        if (!fiber) {
          return;
        }

        highlightNode(getFiberId(fiber), snapshotId, preferredEngine);
      }

      function handleClick(event) {
        event.preventDefault();
        event.stopPropagation();
        const fiber = resolveFiberFromElement(event.target);
        if (!fiber) {
          cleanup(null);
          return;
        }

        cleanup(inspectNode(getFiberId(fiber), snapshotId, null, preferredEngine));
      }

      document.addEventListener("mouseover", handleHover, true);
      document.addEventListener("click", handleClick, true);
      window.setTimeout(() => cleanup(null), timeoutMs);
    });
  }

  function summarizeProfiler() {
    const commitEvents = getCommitEvents();
    const nodeCounts = commitEvents.map((event) => event.nodeCount);
    const totalNodeCount = nodeCounts.reduce((sum, count) => sum + count, 0);
    const measurementModes = [...new Set(commitEvents.map((event) => event.measurementMode || STRUCTURAL_ONLY))];
    const commitRecommendations = getProfileCommitRecommendations(commitEvents);

    const measurementMode = measurementModes.length > 1 ? MIXED : measurementModes[0] || STRUCTURAL_ONLY;
    const measuresComponentDuration = hasDurationMetrics(measurementMode);
    const engineMeta = buildResolvedEngineMetadata(state.profiler.enginePreference, state.profiler.selectedEngine);
    const runtimeWarnings = state.profiler.active ? [] : [PROFILER_FOLLOWUP_WARNING];
    if (state.profiler.droppedCommitCount) {
      runtimeWarnings.push(
        "Recording stopped after " + MAX_PROFILER_COMMITS + " commits; "
          + state.profiler.droppedCommitCount + " later commits were not captured. Profile a shorter interaction.",
      );
    }
    if (state.profiler.captureError) {
      runtimeWarnings.push("At least one commit could not be captured: " + state.profiler.captureError);
    }
    if (commitRecommendations.commitClassifications.some((entry) => entry.isLikelyInitialMount)) {
      runtimeWarnings.push(INITIAL_MOUNT_WARNING);
    }
    return {
      ...engineMeta,
      observationLevel: OBSERVED,
      limitations: getProfilerLimitations(measurementMode),
      runtimeWarnings,
      profileId: state.profiler.profileId,
      active: state.profiler.active,
      startedAt: state.profiler.startedAt,
      stoppedAt: state.profiler.stoppedAt,
      commitCount: commitEvents.length,
      commitIds: commitEvents.map((event) => event.commitId),
      maxNodeCount: nodeCounts.length ? Math.max(...nodeCounts) : 0,
      minNodeCount: nodeCounts.length ? Math.min(...nodeCounts) : 0,
      averageNodeCount: nodeCounts.length ? totalNodeCount / nodeCounts.length : 0,
      roots: [...new Set(commitEvents.map((event) => event.rootId))],
      measurementMode,
      measuresComponentDuration,
      tracksChangedFibers: true,
      droppedCommitCount: state.profiler.droppedCommitCount,
      renderedComponentCount: commitEvents.reduce((sum, event) => sum + event.renderedComponentCount, 0),
      nodeCountMeaning: "live-tree-size-at-commit",
      primaryUpdateCommitId: commitRecommendations.primaryUpdateCommitId,
      recommendedCommitIds: commitRecommendations.recommendedCommitIds,
      safeConclusions: [
        "a commit occurred",
        "live tree size at commit was captured",
        "components listed as rendered ran during that commit",
      ],
      unsafeConclusions: [
        "durations match production; development builds and profiling add overhead",
        "a prop is unnecessary without source confirmation",
      ],
    };
  }

  function getCurrentProfilerRecord() {
    const summary = summarizeProfiler();
    return {
      profileId: state.profiler.profileId,
      enginePreference: state.profiler.enginePreference,
      selectedEngine: state.profiler.selectedEngine,
      engine: summary.selectedEngine || state.profiler.selectedEngine || ENGINE_CUSTOM,
      measurementSource: summary.measurementSource || null,
      summary,
      events: state.profiler.events.slice(),
    };
  }

  function storeProfilerRecord(record) {
    if (!record?.profileId) {
      return;
    }

    const selectedEngine = record.selectedEngine || record.summary?.selectedEngine || ENGINE_CUSTOM;
    const store = getProfilerStore(selectedEngine);
    store.set(record.profileId, record);
    state.profiler.profileIndex.set(record.profileId, selectedEngine);
    pruneProfiles(selectedEngine);
  }

  function getStoredProfilerRecord(profileId) {
    if (profileId && profileId === state.profiler.profileId) {
      return getCurrentProfilerRecord();
    }

    const indexedEngine = state.profiler.profileIndex.get(profileId);
    if (!indexedEngine) {
      return null;
    }

    return getProfilerStore(indexedEngine).get(profileId) || null;
  }

  function doctor(preferredEngine) {
    const engineMeta = buildEngineMetadata(preferredEngine);
    const tree = describeTree();
    const measuresComponentDuration = engineMeta.devtoolsCapabilities.durationMetricsAvailable;
    const limitations = commonLimitations.snapshot.concat(
      commonLimitations.inspect,
      getProfilerLimitations(measuresComponentDuration ? ACTUAL_DURATION : STRUCTURAL_ONLY),
    );
    const checks = {
      reactRuntime: {
        status: tree.reactDetected ? "ok" : "failed",
        reactDetected: tree.reactDetected,
        rootCount: tree.roots.length,
        nodeCount: tree.nodeCount,
      },
      snapshotCollection: {
        status: "failed",
        snapshotId: null,
      },
      inspect: {
        status: "failed",
        nodeId: null,
      },
      profiler: {
        status: measuresComponentDuration ? "ok" : "partial",
        measuresComponentDuration,
        tracksChangedFibers: true,
      },
      interact: {
        status: document.body ? "ok" : "failed",
        hasDocumentBody: Boolean(document.body),
      },
      sourceReveal: {
        status: "failed",
        available: false,
      },
    };

    if (!tree.reactDetected) {
      return {
        ...engineMeta,
        status: "failed",
        observationLevel: OBSERVED,
        limitations,
        runtimeWarnings: [NO_REACT_WARNING],
        checks,
      };
    }

    const runtimeWarnings = [];
    const snapshot = collectTree(preferredEngine);
    checks.snapshotCollection = {
      status: snapshot.snapshotId ? "ok" : "failed",
      snapshotId: snapshot.snapshotId || null,
    };

    // The root component has no owner, so the most telling node for source checks is a component something else rendered.
    const handles = resolveSnapshot(snapshot.snapshotId, false, preferredEngine)?.sourceHandles;
    const sampleNode = snapshot.nodes.find((node) => COMPONENT_TAGS.has(node.tag) && handles?.has(node.id))
      || snapshot.nodes.find((node) => COMPONENT_TAGS.has(node.tag))
      || snapshot.nodes[0];
    const details = inspectNode(sampleNode.id, snapshot.snapshotId, null, preferredEngine);
    const sourceCapability = getSourceCapability(details);
    checks.inspect = {
      status: details.__rdtError ? "failed" : "ok",
      nodeId: sampleNode.id,
    };
    checks.sourceReveal = {
      status: sourceCapability.status,
      available: sourceCapability.available,
    };
    if (!sourceCapability.available) {
      runtimeWarnings.push(sourceCapability.reason);
    }
    if (!measuresComponentDuration) {
      runtimeWarnings.push(PROFILER_STRUCTURAL_WARNING);
    }

    const statuses = Object.values(checks).map((check) => check.status);
    return {
      ...engineMeta,
      status: statuses.includes("failed") ? "failed" : (statuses.includes("partial") ? "partial" : "ok"),
      observationLevel: OBSERVED,
      limitations,
      runtimeWarnings,
      checks,
      sourceCapability,
      recommendedWorkflow: [
        "run tree outline for a compact component tree and its snapshotId",
        "reuse snapshotId for node search, inspect, highlight, and source reveal",
        "start the profiler, reproduce one interaction, then stop it",
        "read profiler report first; use commit, ranked, and flamegraph only to drill down",
      ],
      recommendedProfilerWorkflow: [
        "start profiler",
        "reproduce exactly one interaction",
        "stop profiler",
        "read profiler report for what rendered, why, and which renders were avoidable",
        "export the profile before editing code, then compare it with a new profile after the change",
      ],
      recommendedCommitSelection: [
        "prefer primaryUpdateCommitId, the update commit with the most render work",
        "treat initial-mount commits as setup noise unless no update commit exists",
      ],
      unsafeConclusions: [
        "a component is slow because it appears in the tree",
        "component-level timing is available when measurementMode is structural-only",
        "development-build durations match production",
      ],
    };
  }

  function getChangedKeys(previous, next) {
    const prev = previous && typeof previous === "object" ? previous : {};
    const curr = next && typeof next === "object" ? next : {};
    return Array.from(new Set(Object.keys(prev).concat(Object.keys(curr)))).filter((key) => {
      return !Object.is(prev[key], curr[key]);
    });
  }

  function getChangedHooks(previousFiber, fiber) {
    const previousHooks = getHookNodes(previousFiber);
    const changed = [];
    getHookNodes(fiber).forEach((hook, index) => {
      // Only hooks with an update queue can trigger a render; effects and memos change as a result of one.
      if (hook.queue && !Object.is(previousHooks[index]?.memoizedState, hook.memoizedState)) {
        changed.push(index);
      }
    });
    return changed;
  }

  function getChangedContexts(previousFiber, fiber) {
    const changed = [];
    let previous = previousFiber.dependencies?.firstContext || null;
    let current = fiber.dependencies?.firstContext || null;
    while (previous && current) {
      if (!Object.is(previous.memoizedValue, current.memoizedValue)) {
        const context = current.context;
        changed.push(context?.displayName || context?._context?.displayName || "Context");
      }
      previous = previous.next;
      current = current.next;
    }
    return changed;
  }

  function isMemoized(fiber) {
    return fiber.tag === 14 || fiber.tag === 15 || fiber.return?.tag === 14;
  }

  function createAnalysis(fiber) {
    return {
      nodeId: getFiberId(fiber),
      changed: false,
      rendered: false,
      mounted: false,
      memoized: isMemoized(fiber),
      rerenderReasons: [],
      observedReasons: [],
      inferredReasons: [],
      reasonConfidence: "high",
      changedPropKeys: [],
      referenceOnlyPropKeys: [],
      changedHookIndexes: [],
      changedContextNames: [],
      matchingConfidence: "high",
    };
  }

  function analyzeMount(fiber) {
    const analysis = createAnalysis(fiber);
    analysis.changed = true;
    analysis.mounted = true;
    analysis.rendered = RENDERING_TAGS.has(fiber.tag);
    analysis.observedReasons.push("mount");
    analysis.rerenderReasons = analysis.observedReasons.slice();
    return analysis;
  }

  function analyzeUpdate(previousFiber, fiber) {
    const analysis = createAnalysis(fiber);

    if (!RENDERING_TAGS.has(fiber.tag)) {
      if (fiber.tag === 6) {
        analysis.changedPropKeys = Object.is(previousFiber.memoizedProps, fiber.memoizedProps) ? [] : ["textContent"];
      } else if (HOST_TAGS.has(fiber.tag)) {
        // New handler or style identities never reach the DOM, so only value changes count for host nodes.
        analysis.changedPropKeys = getChangedKeys(previousFiber.memoizedProps, fiber.memoizedProps).filter((key) => {
          const previousValue = previousFiber.memoizedProps?.[key];
          const value = fiber.memoizedProps?.[key];
          if (key === "children" && (typeof previousValue === "object" || typeof value === "object")) {
            return false;
          }
          return !isStructurallyEqual(previousValue, value);
        });
      }
      if (analysis.changedPropKeys.length) {
        analysis.changed = true;
        analysis.observedReasons.push("props-changed");
        analysis.rerenderReasons = analysis.observedReasons.slice();
      }
      return analysis;
    }

    // PerformedWork is the flag React sets for DevTools whenever it actually called the component.
    const flags = fiber.flags ?? fiber.effectTag ?? 0;
    analysis.rendered = (flags & 1) === 1;
    if (!analysis.rendered) {
      return analysis;
    }

    analysis.changed = true;
    analysis.changedPropKeys = getChangedKeys(previousFiber.memoizedProps, fiber.memoizedProps);
    analysis.referenceOnlyPropKeys = analysis.changedPropKeys.filter((key) => {
      return isStructurallyEqual(previousFiber.memoizedProps?.[key], fiber.memoizedProps?.[key]);
    });
    analysis.changedHookIndexes = getChangedHooks(previousFiber, fiber);
    analysis.changedContextNames = getChangedContexts(previousFiber, fiber);

    if (analysis.changedPropKeys.length) {
      analysis.observedReasons.push("props-changed");
    }
    if (fiber.tag === 1 && !Object.is(previousFiber.memoizedState, fiber.memoizedState)) {
      analysis.observedReasons.push("state-changed");
    }
    if (analysis.changedHookIndexes.length) {
      analysis.observedReasons.push("hooks-changed");
    }
    if (analysis.changedContextNames.length) {
      analysis.observedReasons.push("context-changed");
    }
    if (!analysis.observedReasons.length) {
      analysis.inferredReasons.push("parent-render");
      analysis.reasonConfidence = "medium";
    }
    analysis.rerenderReasons = analysis.observedReasons.concat(analysis.inferredReasons);
    return analysis;
  }

  // Walks only the part of the tree React worked on. When a fiber still points at the same child as its
  // previous version, React skipped everything below it.
  function collectCommitWork(root) {
    const work = new Map();

    function visitMounted(fiber) {
      work.set(getFiberId(fiber), analyzeMount(fiber));
      for (let child = fiber.child; child; child = child.sibling) {
        visitMounted(child);
      }
    }

    function visitUpdated(fiber, previousFiber) {
      work.set(getFiberId(fiber), analyzeUpdate(previousFiber, fiber));
      visitChildren(fiber, previousFiber);
    }

    function visitChildren(fiber, previousFiber) {
      if (fiber.child === previousFiber?.child) {
        return;
      }
      for (let child = fiber.child; child; child = child.sibling) {
        if (child.alternate) {
          visitUpdated(child, child.alternate);
        } else {
          visitMounted(child);
        }
      }
    }

    visitChildren(root.current, root.current.alternate);
    return work;
  }

  function countEntries(values, labelKey) {
    const counts = new Map();
    for (const value of values) {
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((left, right) => right[1] - left[1])
      .slice(0, 10)
      .map(([value, count]) => ({ [labelKey]: value, count }));
  }

  function buildCommitDiff(commit, work, previousNodeIds) {
    const nodes = commit.treeSnapshot.nodes;
    const analysisById = {};
    const changedNodeIds = [];
    const mountedNodeIds = [];
    const reasonCounts = {
      mount: 0,
      unmount: 0,
      "props-changed": 0,
      "state-changed": 0,
      "hooks-changed": 0,
      "context-changed": 0,
      "parent-render": 0,
    };
    let renderedComponentCount = 0;

    for (const node of nodes) {
      const analysis = work.get(node.id);
      if (!analysis) {
        continue;
      }

      analysisById[node.id] = { commitId: commit.commitId, ...analysis };
      if (analysis.changed) {
        changedNodeIds.push(node.id);
      }
      if (analysis.mounted) {
        mountedNodeIds.push(node.id);
      }
      if (analysis.rendered && COMPONENT_TAGS.has(node.tag)) {
        renderedComponentCount += 1;
      }
      for (const reason of analysis.rerenderReasons) {
        reasonCounts[reason] += 1;
      }
    }

    const currentNodeIds = new Set(nodes.map((node) => node.id));
    const unmountedNodeIds = Array.from(previousNodeIds).filter((nodeId) => !currentNodeIds.has(nodeId));
    reasonCounts.unmount = unmountedNodeIds.length;

    const changedNodeSet = new Set(changedNodeIds);
    const changedDescendantCounts = {};
    for (const node of nodes.slice().sort((left, right) => right.depth - left.depth)) {
      const total = (changedDescendantCounts[node.id] || 0) + (changedNodeSet.has(node.id) ? 1 : 0);
      changedDescendantCounts[node.id] = total;
      if (node.parentId) {
        changedDescendantCounts[node.parentId] = (changedDescendantCounts[node.parentId] || 0) + total;
      }
    }

    const changed = changedNodeIds.map((nodeId) => analysisById[nodeId]);
    return {
      nodeAnalysisById: analysisById,
      changedNodeIds,
      mountedNodeIds,
      unmountedNodeIds,
      renderedComponentCount,
      changedSubtreeRootIds: nodes
        .filter((node) => changedNodeSet.has(node.id) && !changedNodeSet.has(node.parentId))
        .map((node) => node.id),
      changedDescendantCounts,
      reasonCounts,
      topChangedProps: countEntries(changed.flatMap((entry) => entry.changedPropKeys), "key"),
      topChangedHooks: countEntries(changed.flatMap((entry) => entry.changedHookIndexes), "index"),
      topChangedContexts: countEntries(changed.flatMap((entry) => entry.changedContextNames), "name"),
    };
  }

  function serializeMap(map) {
    return Object.fromEntries(Array.from(map.entries()));
  }

  function buildCommitEvent(rendererId, rootState, priorityLevel, liveTree, work, previousNodeIds) {
    const commitId = "commit-" + state.profiler.nextCommitId++;
    const measurementMode = Array.from(liveTree.nodeMetrics.values()).some((metrics) => typeof metrics.actualDuration === "number")
      ? ACTUAL_DURATION
      : STRUCTURAL_ONLY;
    const engineMeta = buildResolvedEngineMetadata(state.profiler.enginePreference, state.profiler.selectedEngine);

    const rootDuration = rootState.root.current.actualDuration;
    const commit = {
      engine: engineMeta.selectedEngine,
      engineMeta,
      enginePreference: state.profiler.enginePreference,
      selectedEngine: engineMeta.selectedEngine,
      eventType: COMMIT,
      commitId,
      timestamp: new Date().toISOString(),
      rootId: rootState.rootId,
      rendererId,
      priorityLevel: priorityLevel == null ? null : priorityLevel,
      nodeCount: liveTree.nodes.length,
      measurementMode,
      treeSnapshot: {
        roots: liveTree.roots,
        nodes: liveTree.nodes,
        generatedAt: liveTree.generatedAt,
      },
      nodeDetailsById: serializeMap(liveTree.nodeDetails),
      nodeMetricsById: serializeMap(liveTree.nodeMetrics),
      renderDuration: typeof rootDuration === "number" ? rootDuration : null,
    };
    Object.assign(commit, buildCommitDiff(commit, work, previousNodeIds));

    // React also times fibers it visited only to skip. That is bookkeeping, not render work.
    for (const [nodeId, metrics] of Object.entries(commit.nodeMetricsById)) {
      if (metrics.actualDuration != null && !commit.changedDescendantCounts[nodeId]) {
        metrics.actualDuration = 0;
        metrics.totalTime = 0;
        metrics.selfTime = 0;
      }
    }
    return commit;
  }

  function getCommitMeasurementMode(commit) {
    return commit?.measurementMode || STRUCTURAL_ONLY;
  }

  function classifyCommit(commit) {
    const counts = commit?.reasonCounts || {};
    const mounts = counts.mount || 0;
    const unmounts = counts.unmount || 0;
    const updateSignals = (counts["props-changed"] || 0)
      + (counts["state-changed"] || 0)
      + (counts["hooks-changed"] || 0)
      + (counts["context-changed"] || 0)
      + (counts["parent-render"] || 0);
    const isLikelyInitialMount = mounts > 0 && unmounts === 0 && updateSignals === 0;
    let commitKind = "mixed";
    if (isLikelyInitialMount) {
      commitKind = "initial-mount";
    } else if (updateSignals > 0) {
      commitKind = "update";
    }

    return {
      commitKind,
      isLikelyInitialMount,
      isInteractionCandidate: commitKind === "update" || (commitKind === "mixed" && updateSignals > 0),
    };
  }

  function getProfileCommitRecommendations(commitEvents) {
    const commitClassifications = commitEvents.map((commit) => ({
      commitId: commit.commitId,
      changedNodeCount: commit.changedNodeIds.length,
      ...classifyCommit(commit),
    }));
    const candidates = commitClassifications.filter((entry) => entry.isInteractionCandidate && entry.changedNodeCount > 0);
    const commitsById = new Map(commitEvents.map((commit) => [commit.commitId, commit]));
    const heaviest = candidates.slice().sort((left, right) => {
      const leftCommit = commitsById.get(left.commitId);
      const rightCommit = commitsById.get(right.commitId);
      return (rightCommit.renderDuration || 0) - (leftCommit.renderDuration || 0)
        || rightCommit.renderedComponentCount - leftCommit.renderedComponentCount;
    })[0];

    return {
      primaryUpdateCommitId: heaviest ? heaviest.commitId : null,
      recommendedCommitIds: candidates.map((entry) => entry.commitId),
      commitClassifications,
    };
  }

  function getCommitSummary(commit) {
    const changedNodeCount = commit.changedNodeIds.length;
    const commitClassification = classifyCommit(commit);
    return {
      commitId: commit.commitId,
      timestamp: commit.timestamp,
      rootId: commit.rootId,
      rendererId: commit.rendererId,
      priorityLevel: commit.priorityLevel,
      nodeCount: commit.nodeCount,
      measurementMode: getCommitMeasurementMode(commit),
      changedNodeCount,
      renderedComponentCount: commit.renderedComponentCount,
      renderDuration: commit.renderDuration,
      mountedNodeCount: commit.mountedNodeIds.length,
      unmountedNodeCount: commit.unmountedNodeIds.length,
      changedSubtreeRootCount: commit.changedSubtreeRootIds.length,
      reasonCounts: commit.reasonCounts,
      topChangedProps: commit.topChangedProps || [],
      topChangedHooks: commit.topChangedHooks || [],
      topChangedContexts: commit.topChangedContexts || [],
      ...commitClassification,
    };
  }

  function listProfilerCommits() {
    return getCommitEvents()
      .map((commit) => ({
        ...(commit.engineMeta || buildResolvedEngineMetadata(commit.enginePreference, commit.selectedEngine || commit.engine)),
        ...getCommitObservation(getCommitMeasurementMode(commit), COMMIT_LIST_WARNING, [
          REASON_LIMITATION,
        ]),
        ...getCommitSummary(commit),
      }));
  }

  function aggregateRenders(commits) {
    const components = new Map();

    for (const commit of commits) {
      const nodesById = new Map(commit.treeSnapshot.nodes.map((node) => [node.id, node]));
      for (const analysis of Object.values(commit.nodeAnalysisById)) {
        const node = nodesById.get(analysis.nodeId);
        if (!analysis.rendered || !COMPONENT_TAGS.has(node.tag)) {
          continue;
        }

        if (!components.has(node.displayName)) {
          components.set(node.displayName, {
            displayName: node.displayName,
            exampleNodeId: node.id,
            exampleCommitId: commit.commitId,
            instanceIds: new Set(),
            renderCount: 0,
            mountCount: 0,
            avoidableRenderCount: 0,
            selfTime: null,
            memoized: analysis.memoized,
            reasons: [],
            changedProps: [],
            referenceOnlyProps: [],
            changedHooks: [],
            changedContexts: [],
          });
        }

        const entry = components.get(node.displayName);
        entry.instanceIds.add(node.id);
        entry.renderCount += 1;
        entry.mountCount += analysis.mounted ? 1 : 0;
        entry.reasons.push(...analysis.rerenderReasons);
        entry.changedProps.push(...analysis.changedPropKeys);
        entry.referenceOnlyProps.push(...analysis.referenceOnlyPropKeys);
        entry.changedHooks.push(...analysis.changedHookIndexes);
        entry.changedContexts.push(...analysis.changedContextNames);

        // Nothing the component reads had a new value, so memoization with stable references would skip this render.
        const ownInputsChanged = analysis.mounted
          || analysis.changedHookIndexes.length > 0
          || analysis.changedContextNames.length > 0
          || analysis.observedReasons.includes("state-changed")
          || analysis.changedPropKeys.length > analysis.referenceOnlyPropKeys.length;
        entry.avoidableRenderCount += ownInputsChanged ? 0 : 1;

        const selfTime = commit.nodeMetricsById[node.id]?.selfTime;
        if (typeof selfTime === "number") {
          entry.selfTime = (entry.selfTime || 0) + selfTime;
        }
      }
    }

    return Array.from(components.values())
      .map((entry) => {
        const { instanceIds, ...rest } = entry;
        return {
          ...rest,
          instanceCount: instanceIds.size,
          selfTime: entry.selfTime == null ? null : Math.round(entry.selfTime * 100) / 100,
          reasons: countEntries(entry.reasons, "reason"),
          changedProps: countEntries(entry.changedProps, "key"),
          referenceOnlyProps: countEntries(entry.referenceOnlyProps, "key"),
          changedHooks: countEntries(entry.changedHooks, "index"),
          changedContexts: countEntries(entry.changedContexts, "name"),
        };
      })
      .sort((left, right) => (right.selfTime || 0) - (left.selfTime || 0) || right.renderCount - left.renderCount);
  }

  function describeFindings(components) {
    // Memoization that does not work is a definite mistake, so it outranks components nobody tried to memoize.
    return components
      .filter((entry) => entry.avoidableRenderCount > 0)
      .sort((left, right) => Number(right.memoized) - Number(left.memoized) || right.avoidableRenderCount - left.avoidableRenderCount)
      .slice(0, 5)
      .map((entry) => {
        const unstable = entry.referenceOnlyProps.map((prop) => prop.key);
        let suggestion;
        if (!unstable.length) {
          suggestion = "It re-rendered only because its parent did; wrapping it in memo would skip these renders.";
        } else if (entry.memoized) {
          suggestion = "It is memoized, but " + unstable.join(", ") + " got a new reference with the same value each time; stabilize them.";
        } else {
          suggestion = "It needs memo plus stable references for " + unstable.join(", ") + ".";
        }
        return {
          kind: unstable.length ? "unstable-props" : "parent-render-only",
          displayName: entry.displayName,
          avoidableRenderCount: entry.avoidableRenderCount,
          renderCount: entry.renderCount,
          unstableProps: unstable,
          suggestion,
        };
      });
  }

  function profilerReport(profileId, limit) {
    const record = profileId ? getStoredProfilerRecord(profileId) : getCurrentProfilerRecord();
    if (!record) {
      return getProfileNotFoundError(profileId);
    }
    if (!record.profileId) {
      return getNoProfileError();
    }

    const { summary } = record;
    const commits = record.events.filter((event) => event.eventType === COMMIT);
    const components = aggregateRenders(commits);
    const maxItems = limit == null ? 15 : limit;
    const runtimeWarnings = summary.runtimeWarnings.filter((warning) => warning !== PROFILER_FOLLOWUP_WARNING);
    if (!commits.length) {
      runtimeWarnings.push("No commits were recorded, so the interaction did not update React state while the profiler was active.");
    }

    return {
      ...buildResolvedEngineMetadata(record.enginePreference, record.selectedEngine),
      observationLevel: summary.measurementMode === ACTUAL_DURATION ? OBSERVED : INFERRED,
      limitations: summary.limitations.concat([
        REASON_LIMITATION,
        "avoidable renders compare props structurally with a bounded budget; functions count as equal when their source text matches, even if they close over different values",
      ]),
      runtimeWarnings,
      profileId: record.profileId,
      active: summary.active,
      measurementMode: summary.measurementMode,
      commitCount: summary.commitCount,
      primaryUpdateCommitId: summary.primaryUpdateCommitId,
      renderDuration: commits.reduce((sum, commit) => sum + (commit.renderDuration || 0), 0),
      renderedComponentCount: summary.renderedComponentCount,
      componentTypeCount: components.length,
      truncated: components.length > maxItems,
      components: components.slice(0, maxItems),
      findings: describeFindings(components),
    };
  }

  function getProfilerCommitDetail(commitId, limit) {
    const commit = getProfilerCommit(commitId);
    if (!commit) {
      return getCommitNotFoundError(commitId);
    }

    const nodesById = new Map(commit.treeSnapshot.nodes.map((node) => [node.id, node]));
    const listedNodeIds = limit == null ? commit.changedNodeIds : commit.changedNodeIds.slice(0, limit);
    const changedNodes = listedNodeIds.map((nodeId) => {
      const node = nodesById.get(nodeId);
      const analysis = commit.nodeAnalysisById[nodeId] || {};
      return {
        id: nodeId,
        displayName: node?.displayName || null,
        depth: node?.depth ?? null,
        reasons: analysis.rerenderReasons || [],
        observedReasons: analysis.observedReasons || [],
        inferredReasons: analysis.inferredReasons || [],
        reasonConfidence: analysis.reasonConfidence || "low",
        changedPropKeys: analysis.changedPropKeys || [],
        referenceOnlyPropKeys: analysis.referenceOnlyPropKeys || [],
        changedHookIndexes: analysis.changedHookIndexes || [],
        changedContextNames: analysis.changedContextNames || [],
        metrics: commit.nodeMetricsById[nodeId] || null,
        changedDescendantCount: commit.changedDescendantCounts[nodeId] || 0,
      };
    });

    return {
      ...(commit.engineMeta || buildResolvedEngineMetadata(commit.enginePreference, commit.selectedEngine || commit.engine)),
      ...getCommitObservation(getCommitMeasurementMode(commit), COMMIT_DETAIL_WARNING, [
        COMMIT_DETAIL_WARNING,
        REASON_LIMITATION,
      ]),
      ...getCommitSummary(commit),
      ...(limit == null
        ? {
            changedNodeIds: commit.changedNodeIds,
            mountedNodeIds: commit.mountedNodeIds,
            unmountedNodeIds: commit.unmountedNodeIds,
            changedSubtreeRootIds: commit.changedSubtreeRootIds,
          }
        : {}),
      changedNodes,
      truncated: listedNodeIds.length < commit.changedNodeIds.length,
      topChangedProps: commit.topChangedProps || [],
      topChangedHooks: commit.topChangedHooks || [],
      topChangedContexts: commit.topChangedContexts || [],
      safeConclusions: [
        "components listed here rendered during this commit",
        "nodes missing from this list were skipped by React",
      ],
      unsafeConclusions: [
        "duration-based ordering is precise when measurementMode is structural-only",
      ],
    };
  }

  function getReasonSummary(reasons) {
    return (reasons || []).length ? reasons.join(", ") : "unchanged";
  }

  function getHotspotLabel(item) {
    if ((item.rerenderReasons || []).includes("mount")) {
      return "mount-heavy";
    }

    if ((item.changedDescendantCount || 0) >= 25) {
      return "broad-update";
    }

    if ((item.changed || false) && (item.changedDescendantCount || 0) <= 2) {
      return "leaf-hotspot";
    }

    return "mixed-update";
  }

  function getCommitHotspotSummaries(commit) {
    const nodes = commit.treeSnapshot.nodes.map((node) => {
      const metrics = commit.nodeMetricsById[node.id] || {};
      const analysis = commit.nodeAnalysisById[node.id] || { rerenderReasons: [], changed: false };
      return {
        id: node.id,
        displayName: node.displayName,
        changed: Boolean(analysis.changed),
        rerenderReasons: analysis.rerenderReasons || [],
        totalTime: typeof metrics.totalTime === "number" ? metrics.totalTime : null,
        changedDescendantCount: commit.changedDescendantCounts[node.id] || 0,
      };
    });

    const hottestSubtrees = nodes
      .filter((node) => node.totalTime != null || node.changedDescendantCount > 0)
      .sort((left, right) => {
        const rightValue = right.totalTime == null ? right.changedDescendantCount : right.totalTime;
        const leftValue = left.totalTime == null ? left.changedDescendantCount : left.totalTime;
        return rightValue - leftValue;
      })
      .slice(0, 10)
      .map((node) => ({
        id: node.id,
        displayName: node.displayName,
        totalTime: node.totalTime,
        changedDescendantCount: node.changedDescendantCount,
      }));

    const widestChangedSubtrees = nodes
      .filter((node) => node.changedDescendantCount > 0)
      .sort((left, right) => right.changedDescendantCount - left.changedDescendantCount)
      .slice(0, 10)
      .map((node) => ({
        id: node.id,
        displayName: node.displayName,
        changedDescendantCount: node.changedDescendantCount,
      }));

    const mostCommonReasons = Object.entries(commit.reasonCounts || {})
      .sort((left, right) => right[1] - left[1])
      .slice(0, 10)
      .map(([reason, count]) => ({ reason, count }));

    return {
      hottestSubtrees,
      widestChangedSubtrees,
      mostCommonReasons,
    };
  }

  function rankProfilerCommit(commitId, limit) {
    const commit = getProfilerCommit(commitId);
    if (!commit) {
      return getCommitNotFoundError(commitId);
    }

    const ranked = commit.treeSnapshot.nodes.map((node) => {
      const metrics = commit.nodeMetricsById[node.id] || {};
      const analysis = commit.nodeAnalysisById[node.id] || {
        rerenderReasons: [],
        matchingConfidence: "low",
      };
      return {
        commitId,
        id: node.id,
        displayName: node.displayName,
        depth: node.depth,
        tagName: node.tagName,
        selfTime: metrics.selfTime == null ? null : metrics.selfTime,
        totalTime: metrics.totalTime == null ? null : metrics.totalTime,
        changed: Boolean(analysis.changed),
        rerenderReasons: analysis.rerenderReasons || [],
        observedReasons: analysis.observedReasons || [],
        inferredReasons: analysis.inferredReasons || [],
        reasonConfidence: analysis.reasonConfidence || "low",
        reasonSummary: getReasonSummary(analysis.rerenderReasons || []),
        changedDescendantCount: commit.changedDescendantCounts[node.id] || 0,
        matchingConfidence: analysis.matchingConfidence || "low",
      };
    });

    const measurementMode = getCommitMeasurementMode(commit);
    ranked.sort((left, right) => {
      if (measurementMode === ACTUAL_DURATION) {
        const rightDuration = typeof right.totalTime === "number" ? right.totalTime : -1;
        const leftDuration = typeof left.totalTime === "number" ? left.totalTime : -1;
        if (rightDuration !== leftDuration) {
          return rightDuration - leftDuration;
        }
      }

      if (right.changedDescendantCount !== left.changedDescendantCount) {
        return right.changedDescendantCount - left.changedDescendantCount;
      }

      return left.depth - right.depth;
    });

    const items = ranked.slice(0, Math.max(1, limit || 20));
    for (const item of items) {
      item.hotspotLabel = getHotspotLabel(item);
    }
    return {
      ...(commit.engineMeta || buildResolvedEngineMetadata(commit.enginePreference, commit.selectedEngine || commit.engine)),
      ...getCommitObservation(measurementMode, COMMIT_RANKING_WARNING, [
        RANKING_FALLBACK_LIMITATION,
        REASON_LIMITATION,
      ]),
      commitId,
      measurementMode,
      ...classifyCommit(commit),
      hotspotSummaries: getCommitHotspotSummaries(commit),
      items,
    };
  }

  function buildFlamegraphNode(nodeId, nodesById, childrenById, commit) {
    const node = nodesById[nodeId];
    const metrics = commit.nodeMetricsById[nodeId] || {};
    const analysis = commit.nodeAnalysisById[nodeId] || {
      rerenderReasons: [],
      changed: false,
      matchingConfidence: "low",
    };

    return {
      id: node.id,
      displayName: node.displayName,
      depth: node.depth,
      tagName: node.tagName,
      selfTime: metrics.selfTime == null ? null : metrics.selfTime,
      totalTime: metrics.totalTime == null ? null : metrics.totalTime,
      changed: Boolean(analysis.changed),
      changedDescendantCount: commit.changedDescendantCounts[nodeId] || 0,
      rerenderReasons: analysis.rerenderReasons || [],
      observedReasons: analysis.observedReasons || [],
      inferredReasons: analysis.inferredReasons || [],
      reasonConfidence: analysis.reasonConfidence || "low",
      reasonSummary: getReasonSummary(analysis.rerenderReasons || []),
      hotspotLabel: getHotspotLabel({
        changed: Boolean(analysis.changed),
        rerenderReasons: analysis.rerenderReasons || [],
        changedDescendantCount: commit.changedDescendantCounts[nodeId] || 0,
      }),
      matchingConfidence: analysis.matchingConfidence || "low",
      children: (childrenById[nodeId] || []).map((childId) => buildFlamegraphNode(childId, nodesById, childrenById, commit)),
    };
  }

  function flamegraphProfilerCommit(commitId) {
    const commit = getProfilerCommit(commitId);
    if (!commit) {
      return getCommitNotFoundError(commitId);
    }

    const nodesById = {};
    const childrenById = {};
    const rootNodeIds = [];

    for (const node of commit.treeSnapshot.nodes) {
      nodesById[node.id] = node;
      childrenById[node.id] = childrenById[node.id] || [];
      if (node.parentId) {
        childrenById[node.parentId] = childrenById[node.parentId] || [];
        childrenById[node.parentId].push(node.id);
      } else {
        rootNodeIds.push(node.id);
      }
    }

    return {
      ...(commit.engineMeta || buildResolvedEngineMetadata(commit.enginePreference, commit.selectedEngine || commit.engine)),
      ...getCommitObservation(getCommitMeasurementMode(commit), COMMIT_FLAMEGRAPH_WARNING, [
        FLAMEGRAPH_FALLBACK_LIMITATION,
        REASON_LIMITATION,
      ]),
      commitId,
      measurementMode: getCommitMeasurementMode(commit),
      ...classifyCommit(commit),
      ...getCommitHotspotSummaries(commit),
      roots: rootNodeIds.map((nodeId) => buildFlamegraphNode(nodeId, nodesById, childrenById, commit)),
    };
  }

  function recordCommit(rendererId, root, priorityLevel) {
    const rootState = getRootState(root);
    rootState.rendererId = rendererId;
    rootState.root = root;

    if (!state.profiler.active) {
      return;
    }

    if (getCommitEvents().length >= MAX_PROFILER_COMMITS) {
      state.profiler.droppedCommitCount += 1;
      return;
    }

    const work = collectCommitWork(root);
    const previous = getCommitEvents().slice(-1)[0] || null;
    const reuse = previous
      ? { work, previous, previousNodes: new Map(previous.treeSnapshot.nodes.map((node) => [node.id, node])) }
      : { work, previous: { nodeDetailsById: {} }, previousNodes: new Map() };
    const liveTree = collectLiveTree(state.profiler.enginePreference, reuse);
    const commit = buildCommitEvent(rendererId, rootState, priorityLevel, liveTree, work, state.profiler.knownNodeIds);
    state.profiler.knownNodeIds = new Set(liveTree.nodes.map((node) => node.id));
    state.profiler.sourceHandles.set(commit.commitId, {
      sourceHandles: liveTree.sourceHandles,
      definitionHandles: liveTree.definitionHandles,
    });
    state.profiler.events.push(commit);
  }

  const hook = window.__REACT_DEVTOOLS_GLOBAL_HOOK__ || {};
  hook.__RDT_CLI_COMPAT__ = true;
  hook.supportsFiber = true;
  hook.renderers = hook.renderers || new Map();
  hook.inject = function inject(renderer) {
    const rendererId = hook.renderers.size + 1;
    hook.renderers.set(rendererId, renderer);
    state.renderers.set(rendererId, renderer);
    return rendererId;
  };
  hook.onCommitFiberRoot = function onCommitFiberRoot(rendererId, root, priorityLevel) {
    try {
      recordCommit(rendererId, root, priorityLevel);
    } catch (error) {
      // React swallows hook errors, so keep the reason where the profiler can report it.
      state.profiler.captureError = String(error?.message || error);
    }
  };
  hook.onCommitFiberUnmount = hook.onCommitFiberUnmount || function onCommitFiberUnmount() {};
  hook.sub = hook.sub || function sub() {
    return function unsubscribe() {};
  };
  hook.on = hook.on || function on() {};
  hook.off = hook.off || function off() {};
  hook.emit = hook.emit || function emit() {};
  hook.getFiberRoots = function getFiberRoots(rendererId) {
    const roots = new Set();
    for (const entry of state.roots.values()) {
      if (rendererId == null || entry.rendererId === rendererId) {
        roots.add(entry.root);
      }
    }
    return roots;
  };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;

  window.__RDT_CLI_RUNTIME__ = {
    getEngineInfo(preferredEngine) {
      return buildEngineMetadata(preferredEngine);
    },
    collectTree,
    describeTree,
    countComponents,
    treeOutline,
    inspectNode,
    searchNodes,
    highlightNode,
    pickNode,
    startProfiler(profileId, preferredEngine) {
      const discarded = state.profiler.active ? state.profiler.profileId : null;
      state.profiler.active = true;
      state.profiler.profileId = profileId;
      state.profiler.enginePreference = normalizeEnginePreference(preferredEngine);
      state.profiler.selectedEngine = getSelectedEngine(preferredEngine);
      state.profiler.startedAt = new Date().toISOString();
      state.profiler.stoppedAt = null;
      state.profiler.events = [];
      state.profiler.nextCommitId = 1;
      state.profiler.droppedCommitCount = 0;
      state.profiler.captureError = null;
      state.profiler.sourceHandles = new Map();
      // Components already on the page are the baseline, so the first commit reports updates instead of mounts.
      state.profiler.knownNodeIds = new Set();
      visitLiveFibers((fiber) => {
        state.profiler.knownNodeIds.add(getFiberId(fiber));
      });
      const summary = summarizeProfiler();
      if (discarded) {
        summary.runtimeWarnings.push("Profile \"" + discarded + "\" was still recording and has been discarded.");
      }
      return summary;
    },
    stopProfiler() {
      if (!state.profiler.active) {
        return createRuntimeError(
          "profiler-not-active",
          state.profiler.profileId
            ? "The profiler is already stopped."
            : "The profiler is not recording on this page. A page reload discards an active recording.",
          { lastProfileId: state.profiler.profileId },
        );
      }
      state.profiler.active = false;
      state.profiler.stoppedAt = new Date().toISOString();
      const record = getCurrentProfilerRecord();
      storeProfilerRecord(record);
      return record.summary;
    },
    exportProfiler(profileId) {
      const record = profileId ? getStoredProfilerRecord(profileId) : getCurrentProfilerRecord();
      if (!record) {
        return getProfileNotFoundError(profileId);
      }
      return record.profileId ? record : getNoProfileError();
    },
    profilerProfile(profileId) {
      const record = getStoredProfilerRecord(profileId);
      return record || getProfileNotFoundError(profileId);
    },
    profilerCommits: listProfilerCommits,
    profilerCommit: getProfilerCommitDetail,
    profilerRanked: rankProfilerCommit,
    profilerFlamegraph: flamegraphProfilerCommit,
    profilerSummary: summarizeProfiler,
    profilerReport,
    isProfilerActive() {
      return state.profiler.active;
    },
    treeStats,
    revealSource,
    doctor,
  };
}

export function createRuntimeScript() {
  return `(${runtimeBootstrap.toString()})();`;
}
