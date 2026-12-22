# RDT to React DevTools Concept Mapping

This note maps the current `rdt` runtime to the public concepts exposed by `react-devtools-core`.
It is a maintenance aid for agents and contributors. It is not a commitment to runtime integration.

## Summary

- `rdt` remains a custom Playwright-native CLI runtime.
- `react-devtools-core` is used as a reference for naming and concept comparison.

## Reference Packages

### `react-devtools-core`

- Primary reference package for backend/frontend DevTools concepts.
- Useful for:
  - global hook and renderer registration concepts
  - backend/frontend separation
  - profiler and inspected-element terminology
- Not currently used in the runtime path.

## Concept Mapping

| `rdt` concept | Current source | Closest DevTools concept | Notes |
|---|---|---|---|
| Playwright-managed session | `src/session-server.js` | Runtime/backend host process | `rdt` owns browser/session lifecycle directly rather than embedding a socket-connected backend. |
| `__REACT_DEVTOOLS_GLOBAL_HOOK__` shim | `src/runtime-script.js` | DevTools global hook | `rdt` uses the hook for renderer/root discovery, but does not speak the official frontend protocol. |
| `state.roots` + `rootId` | `src/runtime-script.js` | Fiber roots / renderer root registry | `rdt` assigns CLI-friendly `root-*` ids per discovered root. |
| `collectTree()` snapshot | `src/runtime-script.js` | Inspected tree payload | `rdt` serializes a tree for CLI use instead of streaming updates to a frontend. |
| `tree outline` | `src/runtime-script.js` | Components tab with host elements filtered out | Compact view for agents; collapses repeated siblings and stays within a line budget. |
| `tree stats` | `src/runtime-script.js` | No direct public equivalent | Snapshot summary view for large trees; returns metadata without the full node dump. |
| `snapshotId` | `src/runtime-script.js` | No direct public equivalent | Intentional divergence. This is a CLI-specific stability layer for follow-up commands. |
| `node id` like `n68` | `src/runtime-script.js` | Element/fiber identity in inspector payloads | Follows one mounted instance across updates. A remount or page reload assigns a new id. |
| `node inspect` payload | `src/runtime-script.js` | Inspected element details | Closest conceptual match to DevTools inspected element data. |
| `ownerStack` | `src/runtime-script.js` | Owner chain / component stack | Serialized as lightweight `{id, displayName}` records. |
| `hooks` | `src/runtime-script.js` | Hook inspection data | Derived from `memoizedState`; names come from `_debugHookTypes` in development builds. |
| `context` | `src/runtime-script.js` | Context dependencies / inspected context values | Derived from fiber dependencies, serialized for CLI use. |
| `source reveal` | `src/source-map.js` + `src/runtime-script.js` | View source / inspect source location | Uses `_debugSource` up to React 18 and `_debugStack` plus source maps from React 19. |
| `profiler report` | `src/runtime-script.js` | "Why did this render?" | Aggregated by component name, with avoidable renders called out. |
| `profiler` summary/export | `src/runtime-script.js` + `src/profiler-artifacts.js` | Profiler commit data | `rdt` keeps commit-oriented summaries and NDJSON export rather than full DevTools frontend state. |
| `profiler compare` | `src/profiler-artifacts.js` | No direct public equivalent | CLI-side comparison of stored profiler artifacts or exported NDJSON files. |
| `interact click|type|press|wait` | `src/session-server.js` | No direct public equivalent | Playwright-backed deterministic interaction helpers for agent workflows. |
| `interact click --delivery` | `src/session-server.js` | No direct public equivalent | CLI-specific interaction contract for choosing Playwright pointer input vs DOM dispatch. |
| `interact click --selector|--text|--role` | `src/session-server.js` | No direct public equivalent | Locator targeting helpers that resolve a single actionable match for CLI workflows. |
| `session doctor` | `src/session-server.js` + `src/runtime-script.js` | No direct public equivalent | CLI-specific preflight that reports trust boundaries, runtime readiness, Playwright resolution diagnostics, and helper import targets. |

## Intentional Divergences

- `snapshotId` and node ids are CLI-specific and should stay explicit in docs and agent workflows.
- `rdt` exposes serialized JSON snapshots, not a live DevTools backend/frontend protocol.
- `inspect` returns a stable snapshot-time payload rather than a live-updating inspected element model.
- `highlight` and `pick` are implemented as page-side DOM event flows for CLI automation, not frontend UI affordances.
- `interact` commands are CLI-side Playwright conveniences, not an attempt to expose a general DevTools automation API.
- `doctor` is CLI-specific and intentionally exposes environment limitations that DevTools frontends normally hide.

## Field Semantics

### Tree payload

- `snapshotId`: identifier for one collected tree snapshot.
- `roots[]`: root metadata for the current snapshot.
- `roots[].nodeId`: top visible node id for that root within the same snapshot.
- `nodes[]`: serialized node list for the snapshot.
- `nodes[].tag`: numeric fiber tag.
- `nodes[].tagName`: human-readable tag label derived from the fiber tag.

### Inspect payload

- `ownerStack`: lightweight owner chain, not a full DevTools stack frame model.
- `hooks`: serialized hook state view, intentionally simplified.
- `context`: serialized current context dependency values.
- `source`: where the element was created. `null` in production builds.
- `definedIn`: a location inside the component's own body, taken from an element it created.
- `source reveal --structured`: wraps source lookup in `{ status, available, mode, reason, source }`.
- `mode`: source-capability mode, not engine mode. `debug-stack` means React 19 recorded a stack trace that `rdt` maps through source maps.
- `dom`: first host element descendant summary used for CLI-oriented highlight/reveal behavior.

### Profiler payload

- `commitCount`, `maxNodeCount`, `minNodeCount`, `averageNodeCount`, `roots` are summary-level CLI metrics.
- Exported NDJSON is commit-oriented event data, not a full DevTools profiler session model.
- `measurementMode`, `measuresComponentDuration`, and `tracksChangedFibers` are explicit capability flags to prevent over-interpretation.
- When React exposes `actualDuration`-style metrics, `rdt` surfaces them as optional duration data and sets it to 0 for components React skipped. Which components rendered is read from React's `PerformedWork` flag; the reasons come from comparing fibers.
- `ranked` and `flamegraph` expose CLI hotspot summaries (`reasonSummary`, `hotspotLabel`, `hottestSubtrees`, `widestChangedSubtrees`, `mostCommonReasons`) that have no direct DevTools frontend equivalent.

## Implementation Guidance

- Prefer aligning terminology and documentation before changing runtime structure.
- Do not import `react-devtools-core` into the runtime path unless there is a clear need to adopt its messaging/runtime model.
- If future work revisits integration, compare current `rdt` snapshot commands against `react-devtools-core` backend concepts first, then decide whether to stay custom or move closer to official messaging.
