import fs from "node:fs";
import fsPromises from "node:fs/promises";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { CliError, ensureUsage } from "./errors.js";
import { requestSession } from "./http-client.js";
import {
  createSessionName,
  ensureSessionDir,
  getSessionPaths,
  listSessionNames,
  readMetadata,
  readRuntime,
  readStartupError,
  removeSessionFiles,
} from "./session-store.js";

const DEFAULT_NAVIGATION_TIMEOUT_MS = 30000;
const STARTUP_GRACE_MS = 15000;

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error?.code === "EPERM";
  }

  // In containers PID 1 often never reaps orphans, so a finished daemon can stay in the process table for good.
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch {
    return true;
  }
}

async function waitForExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

// A stale metadata file can point at a pid the system has since given to something else.
// Returns null when the platform offers no cheap way to tell.
export function isSessionProcess(pid, sessionName, dependencies = {}) {
  const platform = dependencies.platform ?? process.platform;
  const spawnSyncImpl = dependencies.spawnSyncImpl ?? spawnSync;
  if (platform === "win32") {
    return null;
  }

  const result = spawnSyncImpl("ps", ["-ww", "-p", String(pid), "-o", "args="], { encoding: "utf8" });
  if (result.error) {
    return null;
  }
  return result.stdout.trimEnd().endsWith(`--session-name ${sessionName}`);
}

function isMissingProcessMessage(message) {
  const normalized = String(message || "").toLowerCase();
  return normalized.includes("not found")
    || normalized.includes("cannot find")
    || normalized.includes("no running instance")
    || normalized.includes("no instance")
    || normalized.includes("not exist");
}

export function forceKillProcessTree(pid, dependencies = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new CliError(`Invalid session pid: ${pid}`, { code: "invalid-session-pid" });
  }

  const spawnSyncImpl = dependencies.spawnSyncImpl ?? spawnSync;
  const killImpl = dependencies.killImpl ?? process.kill;
  const platform = dependencies.platform ?? process.platform;

  if (platform === "win32") {
    const result = spawnSyncImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      windowsHide: true,
    });

    if (result.status === 0 || isMissingProcessMessage(result.stdout) || isMissingProcessMessage(result.stderr)) {
      return { ok: true, strategy: "taskkill" };
    }

    throw new CliError(
      `Failed to terminate session process tree ${pid}: ${result.stderr?.trim() || result.stdout?.trim() || "taskkill failed"}`,
      { code: "session-force-close-failed" },
    );
  }

  try {
    killImpl(-pid, "SIGKILL");
    return { ok: true, strategy: "process-group" };
  } catch (error) {
    if (error?.code !== "ESRCH") {
      try {
        killImpl(pid, "SIGKILL");
        return { ok: true, strategy: "process" };
      } catch (innerError) {
        if (innerError?.code !== "ESRCH") {
          throw new CliError(
            `Failed to terminate session process tree ${pid}: ${innerError?.message ?? String(innerError)}`,
            { code: "session-force-close-failed" },
          );
        }
      }
    }
  }

  return { ok: true, strategy: "process-missing", missing: true };
}

export async function closeSessionWithFallback(sessionName, dependencies = {}) {
  const requestSessionImpl = dependencies.requestSessionImpl ?? requestSession;
  const readMetadataImpl = dependencies.readMetadataImpl ?? readMetadata;
  const removeSessionFilesImpl = dependencies.removeSessionFilesImpl ?? removeSessionFiles;
  const forceKillProcessTreeImpl = dependencies.forceKillProcessTreeImpl ?? forceKillProcessTree;
  const isSessionProcessImpl = dependencies.isSessionProcessImpl ?? isSessionProcess;
  const waitForExitImpl = dependencies.waitForExitImpl ?? waitForExit;

  let metadata;
  try {
    metadata = await readMetadataImpl(sessionName);
  } catch (error) {
    if (error?.code !== "session-not-found") {
      throw error;
    }
    return { closed: true, sessionName, forced: false, alreadyClosed: true };
  }

  try {
    const response = await requestSessionImpl(sessionName, "session.close", {}, { metadata, timeoutMs: 3000 });
    // The browser shuts down after the response, so a new session could otherwise collide with this one.
    if (!await waitForExitImpl(Number(metadata.pid))) {
      throw new CliError("The session process did not exit.", { code: "session-close-timeout" });
    }
    return { ...response.result, forced: false };
  } catch (error) {
    const pid = Number(metadata.pid);
    const ownsProcess = isSessionProcessImpl(pid, metadata.sessionName ?? sessionName);
    if (ownsProcess !== false) {
      forceKillProcessTreeImpl(pid);
    }
    await removeSessionFilesImpl(sessionName);

    return {
      closed: true,
      sessionName,
      forced: ownsProcess !== false,
      recoveredFrom: error?.code ?? "session-close-failed",
    };
  }
}

export async function listSessions() {
  const sessions = [];
  for (const name of await listSessionNames()) {
    let metadata;
    try {
      metadata = await readMetadata(name);
    } catch {
      continue;
    }

    const runtime = await readRuntime(name);
    sessions.push({
      sessionName: metadata.sessionName,
      status: isProcessAlive(metadata.pid) ? "running" : "stale",
      transport: metadata.transport,
      browserName: metadata.browserName,
      target: runtime?.target ?? null,
      createdAt: metadata.createdAt,
      pid: metadata.pid,
    });
  }
  return sessions;
}

export async function closeAllSessions() {
  const results = [];
  for (const { sessionName } of await listSessions()) {
    results.push(await closeSessionWithFallback(sessionName));
  }
  return { closed: true, sessions: results };
}

// Agents usually work with one session, so the name is only required when it would be ambiguous.
export async function resolveSessionName(session) {
  if (session !== undefined) {
    return session;
  }

  const running = (await listSessions()).filter((entry) => entry.status === "running");
  ensureUsage(
    running.length === 1,
    running.length === 0
      ? "Missing required option --session: no session is running."
      : `Missing required option --session: ${running.length} sessions are running.`,
    { code: "missing-session", details: { runningSessions: running.map((entry) => entry.sessionName) } },
  );
  return running[0].sessionName;
}

function spawnSessionServer(sessionName, options, logPath) {
  const logFd = fs.openSync(logPath, "a", 0o600);
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./server.js", import.meta.url)), "--session-name", sessionName],
      {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
        env: { ...process.env, RDT_SESSION_OPTIONS: JSON.stringify({ ...options, sessionName }) },
      },
    );
    child.unref();
    return child;
  } finally {
    fs.closeSync(logFd);
  }
}

async function readLogTail(logPath) {
  try {
    return (await fsPromises.readFile(logPath, "utf8")).slice(-2000) || null;
  } catch {
    return null;
  }
}

async function waitForSessionReady(sessionName, child, secret, timeoutMs) {
  const startedAt = Date.now();
  let exitCode;
  child.once("exit", (code, signal) => {
    exitCode = code ?? signal;
  });
  child.once("error", (error) => {
    exitCode = error.message;
  });

  while (Date.now() - startedAt < timeoutMs) {
    const metadata = await readMetadata(sessionName).catch(() => null);
    if (metadata?.secret === secret) {
      return (await requestSession(sessionName, "session.status", {}, { metadata })).result;
    }

    if (exitCode !== undefined) {
      const startupError = await readStartupError(sessionName);
      throw new CliError(startupError?.message ?? `The session process exited early (${exitCode}).`, {
        code: startupError?.code ?? "session-start-failed",
        hint: startupError?.hint,
        details: startupError ? startupError.details : { log: await readLogTail(getSessionPaths(sessionName).logPath) },
      });
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const log = await readLogTail(getSessionPaths(sessionName).logPath);
  forceKillProcessTree(child.pid);
  throw new CliError(`Session "${sessionName}" did not become ready within ${timeoutMs}ms.`, {
    code: "session-start-timeout",
    details: { log },
  });
}

export async function openSession({ session, replace, ...options }) {
  const { sessionName } = getSessionPaths(session ?? createSessionName());
  const existing = (await listSessions()).find((entry) => entry.sessionName === sessionName);

  if (existing?.status === "running" && !replace) {
    throw new CliError(`Session "${sessionName}" is already running.`, {
      code: "session-exists",
      details: existing,
    });
  }
  if (existing) {
    await closeSessionWithFallback(sessionName);
  }

  await removeSessionFiles(sessionName);
  const { logPath } = await ensureSessionDir(sessionName);
  const secret = randomUUID();
  const child = spawnSessionServer(sessionName, { ...options, secret }, logPath);
  try {
    return await waitForSessionReady(
      sessionName,
      child,
      secret,
      (options.timeout ?? DEFAULT_NAVIGATION_TIMEOUT_MS) + STARTUP_GRACE_MS,
    );
  } catch (error) {
    await removeSessionFiles(sessionName);
    throw error;
  }
}
