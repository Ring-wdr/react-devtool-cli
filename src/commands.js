// The single definition of every rdt command. The CLI parser, help output, `rdt commands`, and the MCP server
// are all generated from this list, so they cannot drift apart.
//
// readOnly: changes neither the page nor any file.
// additive: changes something, but cannot discard or overwrite anything. MCP clients are told that every other
// command may be destructive, so that they can ask a person first.
import fs from "node:fs";
import path from "node:path";

import { ensureUsage, UsageError } from "./errors.js";
import { getRequestTimeoutMs, requestSession } from "./http-client.js";
import { compareProfiles, parseProfilerExportFile, writeProfilerExport } from "./profiler-artifacts.js";
import {
  closeAllSessions,
  closeSessionWithFallback,
  listSessions,
  openSession,
  resolveSessionName,
} from "./session-control.js";
import { SUPPORTED_BROWSERS, SUPPORTED_ENGINES } from "./session-model.js";

const SESSION = {
  type: "string",
  description: "Session name. Optional when exactly one session is running.",
};
const SNAPSHOT = {
  type: "string",
  description: "snapshotId the node id came from. Defaults to the latest collected snapshot.",
};
const TIMEOUT = {
  type: "integer",
  minimum: 1,
  description: "How long to wait for the action, in milliseconds. Defaults to the session timeout or 10000.",
};
const NODE_ID = { name: "nodeId", required: true, missingCode: "missing-node-id", description: "Node id such as n42." };
const COMMIT_ID = {
  name: "commitId",
  required: true,
  option: "commit",
  missingCode: "missing-commit-id",
  description: "Commit id such as commit-1.",
};
const TARGET_MODIFIERS = {
  name: { type: "string", description: "Accessible name that narrows --role, such as the button label." },
  nth: { type: "integer", description: "Zero-based index when several elements match." },
  strict: { type: "boolean", description: "Fail unless exactly one element matches." },
  timeoutMs: TIMEOUT,
};
const LAUNCH_OPTIONS = {
  engine: { type: "string", enum: [...SUPPORTED_ENGINES], description: "Inspection engine label. Keep auto." },
  timeout: { type: "integer", minimum: 1, description: "Navigation and default action timeout, in milliseconds." },
  replace: { type: "boolean", description: "Close a running session with the same name first." },
};
const BROWSER = { type: "string", enum: [...SUPPORTED_BROWSERS], description: "Browser to use. Defaults to chromium." };

async function send(input, action, payload = {}, operationTimeoutMs) {
  const response = await requestSession(await resolveSessionName(input.session), action, payload, {
    timeoutMs: getRequestTimeoutMs(operationTimeoutMs),
  });
  return response.result;
}

function collectTarget(input, command, targetKeys, required) {
  const given = targetKeys.filter((key) => input[key] !== undefined);
  const flags = targetKeys.map((key) => (key === "targetText" ? "--target-text" : `--${key}`)).join(", ");
  const usesModifiers = input.strict || input.nth !== undefined || input.name !== undefined;

  ensureUsage(given.length > 0 || !(required || usesModifiers), `Missing ${command} target. Use one of ${flags}.`, {
    code: `missing-${command}-target`,
  });
  ensureUsage(given.length <= 1, `Use exactly one of ${flags} for \`rdt interact ${command}\`.`, {
    code: `conflicting-${command}-target`,
  });
  ensureUsage(!(input.strict && input.nth !== undefined), "Do not combine --strict with --nth.", {
    code: `invalid-${command}-targeting`,
  });
  ensureUsage(input.name === undefined || input.role !== undefined, "--name only works together with --role.", {
    code: `invalid-${command}-targeting`,
  });

  return {
    ...Object.fromEntries(given.map((key) => [key, input[key]])),
    name: input.name,
    nth: input.nth,
    strict: Boolean(input.strict),
    timeoutMs: input.timeoutMs,
  };
}

function isExistingFile(reference) {
  return fs.statSync(path.resolve(reference), { throwIfNoEntry: false })?.isFile() ?? false;
}

async function loadProfile(input, reference) {
  if (isExistingFile(reference)) {
    return parseProfilerExportFile(reference);
  }
  if (/[\\/]|\.jsonl(\.gz)?$/.test(reference)) {
    throw new UsageError(`Profile file not found: ${reference}`, { code: "profile-file-not-found" });
  }
  return {
    source: "session",
    sourceRef: reference,
    ...(await send(input, "profiler.profile", { profileId: reference })),
  };
}

export const COMMANDS = [
  {
    path: ["session", "open"],
    summary: "Launch a browser, open a React app, and keep it running in the background",
    options: {
      url: { type: "string", required: true, missingCode: "missing-url", description: "URL of the running app." },
      session: { ...SESSION, description: "Name for the new session. Generated when omitted." },
      browser: BROWSER,
      ...LAUNCH_OPTIONS,
      headless: { type: "boolean", description: "Set to false to show the browser window. Defaults to true." },
      channel: { type: "string", description: "Installed browser channel, such as chrome or msedge." },
      executablePath: { type: "string", description: "Path to a browser binary. RDT_EXECUTABLE_PATH works too." },
      device: { type: "string", description: "Playwright device name to emulate." },
      storageState: { type: "string", description: "Playwright storage state file with cookies and local storage." },
      userDataDir: { type: "string", description: "Persistent browser profile directory." },
    },
    mcp: { name: "session_open", omit: ["engine", "userDataDir"] },
    run: (input) => openSession({ ...input, transport: "open" }),
  },
  {
    path: ["session", "connect"],
    summary: "Connect to a remote Playwright browser server",
    options: {
      wsEndpoint: { type: "string", required: true, missingCode: "missing-ws-endpoint", description: "Playwright wsEndpoint." },
      session: { ...SESSION, description: "Name for the new session. Generated when omitted." },
      url: { type: "string", description: "Open this URL in a new page. Needed unless the server shares its pages." },
      targetUrl: { type: "string", description: "Pick the page whose URL contains this text." },
      browser: BROWSER,
      ...LAUNCH_OPTIONS,
    },
    run: (input) => openSession({ ...input, transport: "connect" }),
  },
  {
    path: ["session", "attach"],
    summary: "Attach to a running Chromium over CDP",
    options: {
      cdpUrl: { type: "string", required: true, missingCode: "missing-cdp-url", description: "Chromium CDP URL." },
      session: { ...SESSION, description: "Name for the new session. Generated when omitted." },
      targetUrl: { type: "string", description: "Pick the page whose URL contains this text." },
      browser: BROWSER,
      ...LAUNCH_OPTIONS,
    },
    run: (input) => openSession({ ...input, transport: "attach" }),
  },
  {
    path: ["session", "list"],
    summary: "List sessions and whether each one is still running",
    readOnly: true,
    options: {},
    mcp: { name: "session_list" },
    run: async () => ({ sessions: await listSessions() }),
  },
  {
    path: ["session", "status"],
    summary: "Show the current page, React detection, and transport of a session",
    readOnly: true,
    options: { session: SESSION },
    run: (input) => send(input, "session.status"),
  },
  {
    path: ["session", "doctor"],
    aliases: [["doctor"]],
    summary: "Check what rdt can and cannot observe on the current page",
    readOnly: true,
    options: { session: SESSION },
    mcp: { name: "session_doctor" },
    run: (input) => send(input, "session.doctor"),
  },
  {
    path: ["session", "close"],
    summary: "Close a session and its browser",
    options: {
      session: SESSION,
      all: { type: "boolean", description: "Close every session, including stale ones." },
    },
    mcp: { name: "session_close" },
    run: async (input) => (input.all ? closeAllSessions() : closeSessionWithFallback(await resolveSessionName(input.session))),
  },
  {
    path: ["page", "reload"],
    summary: "Reload the page and report React detection plus any new errors",
    options: { session: SESSION, timeoutMs: TIMEOUT },
    mcp: { name: "page_reload" },
    run: (input) => send(input, "page.reload", { timeoutMs: input.timeoutMs }, input.timeoutMs),
  },
  {
    path: ["page", "goto"],
    summary: "Navigate to another URL or path and report any new errors",
    positionals: [{ name: "url", required: true, missingCode: "missing-url", description: "Absolute URL or path such as /settings." }],
    options: { session: SESSION, timeoutMs: TIMEOUT },
    mcp: { name: "page_goto" },
    run: (input) => send(input, "page.goto", { url: input.url, timeoutMs: input.timeoutMs }, input.timeoutMs),
  },
  {
    path: ["page", "logs"],
    summary: "Read console messages and uncaught errors from the page",
    readOnly: true,
    options: {
      session: SESSION,
      level: { type: "string", enum: ["error", "warning", "all"], description: "Lowest severity to include. Defaults to all." },
      since: { type: "integer", description: "Only entries after this id. Pass nextSince from the previous call." },
      limit: { type: "integer", minimum: 1, description: "Most recent entries to return. Defaults to 50." },
    },
    mcp: { name: "page_logs" },
    run: ({ level, since, limit, ...input }) => send(input, "page.logs", { level, since, limit }),
  },
  {
    path: ["tree", "outline"],
    summary: "Collect a snapshot and return a compact component outline",
    notes: "Start here. Host elements are skipped and long runs of siblings are collapsed.",
    readOnly: true,
    options: {
      session: SESSION,
      snapshot: { ...SNAPSHOT, description: "Outline an existing snapshot instead of collecting a new one." },
      root: { type: "string", description: "Node id to start from." },
      depth: { type: "integer", description: "Component levels to expand below the start." },
      maxNodes: { type: "integer", minimum: 1, description: "Line budget. Defaults to 200." },
      includeHost: { type: "boolean", description: "Also show DOM elements." },
      expandSiblings: { type: "boolean", description: "Do not collapse repeated siblings." },
    },
    mcp: { name: "tree_outline", format: "text" },
    run: ({ snapshot, root, depth, maxNodes, includeHost, expandSiblings, ...input }) => send(input, "tree.outline", {
      snapshotId: snapshot,
      rootNodeId: root,
      depth,
      maxNodes,
      includeHost,
      expandSiblings,
    }),
  },
  {
    path: ["tree", "get"],
    summary: "Collect a snapshot and return every node, including DOM elements",
    notes: "The payload can reach megabytes on real apps. Prefer tree outline unless you need every node.",
    readOnly: true,
    options: { session: SESSION },
    run: (input) => send(input, "tree.get"),
  },
  {
    path: ["tree", "stats"],
    summary: "Collect a snapshot and return only counts and top-level components",
    readOnly: true,
    options: {
      session: SESSION,
      top: { type: "integer", minimum: 1, description: "Top-level components to list. Defaults to 10." },
    },
    run: (input) => send(input, "tree.stats", { top: input.top }),
  },
  {
    path: ["node", "search"],
    summary: "Find nodes by component or element name",
    readOnly: true,
    positionals: [{ name: "query", required: true, variadic: true, missingCode: "missing-query", description: "Part of the name, case-insensitive." }],
    options: {
      session: SESSION,
      snapshot: SNAPSHOT,
      structured: { type: "boolean", description: "Wrap results with match counts and warnings." },
      limit: { type: "integer", minimum: 1, invalidCode: "invalid-search-limit", description: "Maximum items to return." },
    },
    mcp: { name: "node_search", omit: ["structured"], defaults: { structured: true, limit: 20 } },
    run: (input) => send(input, "node.search", {
      query: input.query,
      snapshotId: input.snapshot,
      structured: Boolean(input.structured),
      limit: input.limit,
    }),
  },
  {
    path: ["node", "inspect"],
    summary: "Show props, state, hooks, context, owners, and source location of a node",
    readOnly: true,
    positionals: [NODE_ID],
    options: {
      session: SESSION,
      snapshot: SNAPSHOT,
      commit: { type: "string", description: "Read the node as it was in this profiler commit." },
    },
    mcp: { name: "node_inspect" },
    run: (input) => send(input, "node.inspect", {
      nodeId: input.nodeId,
      snapshotId: input.snapshot,
      commitId: input.commit,
    }),
  },
  {
    path: ["node", "highlight"],
    summary: "Draw an overlay around a node in the page",
    positionals: [NODE_ID],
    options: { session: SESSION, snapshot: SNAPSHOT },
    run: (input) => send(input, "node.highlight", { nodeId: input.nodeId, snapshotId: input.snapshot }),
  },
  {
    path: ["node", "pick"],
    summary: "Wait for a person to click an element and return its node",
    readOnly: true,
    options: {
      session: SESSION,
      timeoutMs: { ...TIMEOUT, description: "How long to wait for the click, in milliseconds. Defaults to 30000." },
    },
    run: ({ timeoutMs = 30000, ...input }) => send(input, "node.pick", { timeoutMs }, timeoutMs),
  },
  {
    path: ["source", "reveal"],
    summary: "Show where a node was created and where its component is defined",
    readOnly: true,
    positionals: [NODE_ID],
    options: {
      session: SESSION,
      snapshot: SNAPSHOT,
      structured: { type: "boolean", description: "Include availability details instead of a bare location or null." },
    },
    run: (input) => send(input, "source.reveal", {
      nodeId: input.nodeId,
      snapshotId: input.snapshot,
      structured: Boolean(input.structured),
    }),
  },
  {
    path: ["interact", "click"],
    summary: "Click an element",
    options: {
      session: SESSION,
      selector: { type: "string", description: "CSS selector." },
      text: { type: "string", description: "Visible text." },
      role: { type: "string", description: "ARIA role, such as button." },
      ...TARGET_MODIFIERS,
      delivery: { type: "string", enum: ["auto", "playwright", "dom"], description: "Input method. Defaults to auto." },
    },
    mcp: { name: "interact_click", omit: ["delivery"] },
    run: async (input) => send(input, "interact.click", {
      ...collectTarget(input, "click", ["selector", "text", "role"], true),
      delivery: input.delivery,
    }, input.timeoutMs),
  },
  {
    path: ["interact", "type"],
    summary: "Replace the value of an input",
    options: {
      session: SESSION,
      text: { type: "string", required: true, missingCode: "missing-text", description: "Text to enter. An empty string clears the field." },
      selector: { type: "string", description: "CSS selector." },
      targetText: { type: "string", description: "Label text of the control." },
      role: { type: "string", description: "ARIA role, such as textbox." },
      ...TARGET_MODIFIERS,
    },
    mcp: { name: "interact_type" },
    run: async (input) => send(input, "interact.type", {
      ...collectTarget(input, "type", ["selector", "targetText", "role"], true),
      text: input.text,
    }, input.timeoutMs),
  },
  {
    path: ["interact", "press"],
    summary: "Press a key, optionally on a specific element",
    options: {
      session: SESSION,
      key: { type: "string", required: true, missingCode: "missing-key", description: "Key name, such as Enter or Control+A." },
      selector: { type: "string", description: "CSS selector." },
      targetText: { type: "string", description: "Label text of the control." },
      role: { type: "string", description: "ARIA role." },
      ...TARGET_MODIFIERS,
    },
    mcp: { name: "interact_press" },
    run: async (input) => send(input, "interact.press", {
      ...collectTarget(input, "press", ["selector", "targetText", "role"], false),
      key: input.key,
    }, input.timeoutMs),
  },
  {
    path: ["interact", "wait"],
    summary: "Wait for a component, element, or text, or for a fixed time",
    readOnly: true,
    options: {
      session: SESSION,
      component: { type: "string", description: "Exact React component name." },
      selector: { type: "string", description: "CSS selector." },
      text: { type: "string", description: "Visible text." },
      state: { type: "string", enum: ["visible", "hidden"], description: "Wait until it appears or disappears. Defaults to visible." },
      ms: { type: "integer", description: "Wait this long instead of for a condition." },
      timeoutMs: TIMEOUT,
    },
    mcp: { name: "interact_wait" },
    run: async ({ session, ...condition }) => {
      const given = ["component", "selector", "text", "ms"].filter((key) => condition[key] !== undefined);
      ensureUsage(given.length === 1, "Use exactly one of --component, --selector, --text, or --ms for `rdt interact wait`.", {
        code: given.length ? "conflicting-wait-condition" : "missing-ms",
      });
      return send({ session }, "interact.wait", condition, condition.ms ?? condition.timeoutMs);
    },
  },
  {
    path: ["profiler", "start"],
    summary: "Start recording commits",
    options: {
      session: SESSION,
      profileId: { type: "string", description: "Name for the profile. Generated when omitted." },
    },
    mcp: { name: "profiler_start" },
    run: (input) => send(input, "profiler.start", {
      profileId: input.profileId ?? `profile-${Date.now().toString(36)}`,
    }),
  },
  {
    path: ["profiler", "stop"],
    summary: "Stop recording and return the profile summary",
    additive: true,
    options: { session: SESSION },
    mcp: { name: "profiler_stop" },
    run: (input) => send(input, "profiler.stop"),
  },
  {
    path: ["profiler", "report"],
    summary: "Explain what rendered, why, and which renders were avoidable",
    notes: "Read this first after profiler stop.",
    readOnly: true,
    options: {
      session: SESSION,
      profileId: { type: "string", description: "Profile to read. Defaults to the most recent one." },
      limit: { type: "integer", minimum: 1, description: "Component types to list. Defaults to 15." },
    },
    mcp: { name: "profiler_report" },
    run: (input) => send(input, "profiler.report", { profileId: input.profileId, limit: input.limit }),
  },
  {
    path: ["profiler", "summary"],
    summary: "Show commit counts and the commits worth reading",
    readOnly: true,
    options: { session: SESSION },
    run: (input) => send(input, "profiler.summary"),
  },
  {
    path: ["profiler", "commits"],
    summary: "List recorded commits",
    readOnly: true,
    options: { session: SESSION },
    run: (input) => send(input, "profiler.commits"),
  },
  {
    path: ["profiler", "commit"],
    summary: "Show every node that changed in one commit and why",
    readOnly: true,
    positionals: [COMMIT_ID],
    options: {
      session: SESSION,
      limit: { type: "integer", minimum: 1, description: "Changed nodes to list. Lists all when omitted." },
    },
    mcp: { name: "profiler_commit", defaults: { limit: 30 } },
    run: (input) => send(input, "profiler.commit", { commitId: input.commitId, limit: input.limit }),
  },
  {
    path: ["profiler", "ranked"],
    summary: "Rank the nodes of one commit by render time",
    readOnly: true,
    positionals: [COMMIT_ID],
    options: {
      session: SESSION,
      limit: { type: "integer", minimum: 1, description: "Nodes to list. Defaults to 20." },
    },
    run: (input) => send(input, "profiler.ranked", { commitId: input.commitId, limit: input.limit }),
  },
  {
    path: ["profiler", "flamegraph"],
    summary: "Return the nested render tree of one commit",
    readOnly: true,
    formats: ["json", "compact", "pretty"],
    positionals: [COMMIT_ID],
    options: { session: SESSION },
    run: (input) => send(input, "profiler.flamegraph", { commitId: input.commitId }),
  },
  {
    path: ["profiler", "compare"],
    summary: "Compare two profiles, such as before and after a code change",
    notes: "Profiles are lost on reload, so export the first one to a file before editing code.",
    readOnly: true,
    options: {
      session: { ...SESSION, description: "Needed only when a side is an in-memory profile id." },
      left: { type: "string", required: true, missingCode: "missing-left-profile", description: "Baseline profile id or exported file." },
      right: { type: "string", required: true, missingCode: "missing-right-profile", description: "Candidate profile id or exported file." },
    },
    mcp: { name: "profiler_compare" },
    run: async (input) => compareProfiles(await loadProfile(input, input.left), await loadProfile(input, input.right)),
  },
  {
    path: ["profiler", "export"],
    summary: "Write a profile to a file so it survives page reloads",
    formats: ["json", "compact", "pretty"],
    options: {
      session: SESSION,
      profileId: { type: "string", description: "Profile to export. Defaults to the most recent one." },
      output: { type: "string", description: "File to write. Defaults to <session>-<profileId>.jsonl in the current directory." },
      compress: { type: "boolean", description: "Write gzip-compressed output." },
    },
    mcp: { name: "profiler_export" },
    run: async (input) => {
      const session = await resolveSessionName(input.session);
      const exported = await send({ session }, "profiler.export", { profileId: input.profileId });
      return writeProfilerExport(session, exported, input);
    },
  },
];
