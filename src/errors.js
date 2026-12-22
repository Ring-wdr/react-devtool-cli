export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_SESSION = 3;

// What to do next for each failure a caller can recover from. Kept in one place so the CLI, the session
// server, and the MCP server all give the same advice.
const HINTS = {
  "cdp-attach-failed": "Start Chromium with --remote-debugging-port=<port> and pass its http://127.0.0.1:<port> address.",
  "commit-not-found": "List available commits with `rdt profiler commits`. Commits are discarded when a new profile starts or the page reloads.",
  "connect-failed": "Check that the Playwright server is running and that the wsEndpoint includes its full path.",
  "interact-timeout": "Check the target with `rdt tree outline`, or take a look at the page state. Raise --timeout-ms if the element appears late.",
  "invalid-profile-file": "Pass a file written by `rdt profiler export`. If the export was interrupted, record and export the profile again.",
  "missing-playwright": "Install it with `npm install playwright`, or set RDT_PLAYWRIGHT_PATH to a resolvable module entry.",
  "missing-session": "Pass --session <name>. It may be omitted only when exactly one session is running; see `rdt session list`.",
  "navigation-failed": "Make sure the dev server is running and the URL is reachable from this machine.",
  "node-not-found": "Look the node up again with `rdt node search <name>` and use the snapshotId from that response.",
  "not-react-app": "Confirm the URL renders React, wait for it with `rdt interact wait --component <Name>`, or check `rdt page logs` for a startup error.",
  "outdated-profile": "Record the interaction again with this version. If it is a baseline, go back to the code from before the change first. Close sessions opened by the earlier version.",
  "page-closed": "The page or browser is gone. Close this session and open a new one.",
  "pick-timeout": "Nobody clicked a React element in time. Picking needs a visible browser (--headless=false); otherwise use `rdt node search`.",
  "playwright-version-mismatch": "Set RDT_PLAYWRIGHT_PATH to the entry file of a Playwright install with the server's version.",
  "profile-not-found": "Profiles live in the page and are lost on reload. Export them with `rdt profiler export` before reloading.",
  "profiler-no-data": "Run `rdt profiler start`, reproduce the interaction, then `rdt profiler stop`.",
  "profiler-not-active": "Run `rdt profiler start` first. If the recording already stopped, read it with `rdt profiler report`.",
  "session-exists": "Reuse it, close it with `rdt session close`, or pass --replace to close it and open a new one.",
  "session-not-found": "Run `rdt session list`. Sessions are stored under the directory where they were opened unless RDT_HOME is set.",
  "session-request-timeout": "The page may be busy or blocked. Retry with a longer --timeout-ms, or close the session with `rdt session close`.",
  "session-unreachable": "The session process has exited. Clean it up with `rdt session close` and open a new one.",
  "snapshot-expired": "Run `rdt tree outline` or `rdt tree get` again, then repeat the lookup with the new snapshotId.",
  "wait-timeout": "Check `rdt page logs --level error` for a crash, or raise --timeout-ms.",
};

const SESSION_CODES = new Set([
  "missing-session",
  "session-exists",
  "session-not-found",
  "session-request-timeout",
  "session-start-failed",
  "session-start-timeout",
  "session-unreachable",
]);

export class CliError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "CliError";
    this.code = options.code ?? "cli-error";
    this.exitCode = options.exitCode ?? (SESSION_CODES.has(this.code) ? EXIT_SESSION : EXIT_FAILURE);
    this.details = options.details ?? null;
    this.hint = options.hint ?? HINTS[this.code] ?? null;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      details: this.details,
    };
  }
}

export class UsageError extends CliError {
  constructor(message, options = {}) {
    super(message, { ...options, exitCode: EXIT_USAGE });
  }
}

export function ensure(condition, message, options) {
  if (!condition) {
    throw new CliError(message, options);
  }
}

export function ensureUsage(condition, message, options) {
  if (!condition) {
    throw new UsageError(message, options);
  }
}

export function normalizeError(error, fallbackCode = "unexpected-error") {
  if (error instanceof CliError) {
    return error;
  }

  const normalized = new CliError(error?.message ?? String(error), {
    code: typeof error?.code === "string" ? error.code : fallbackCode,
    details: error?.details,
  });
  if (error?.stack) {
    normalized.stack = error.stack;
  }
  return normalized;
}
