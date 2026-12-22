import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { CliError } from "../../src/errors.js";
import { getRequestTimeoutMs, requestSession } from "../../src/http-client.js";
import {
  closeSessionWithFallback,
  forceKillProcessTree,
  isSessionProcess,
  listSessions,
  openSession,
  resolveSessionName,
} from "../../src/session-control.js";
import { buildSessionCapabilities, normalizeBrowserName, normalizeEngine, normalizeTransport } from "../../src/session-model.js";
import { getSessionPaths, readMetadata, removeSessionFiles, writeMetadata } from "../../src/session-store.js";

const DEAD_PID = 2 ** 30;
let home;
const originalHome = process.env.RDT_HOME;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "rdt-unit-"));
  process.env.RDT_HOME = home;
});

afterEach(async () => {
  if (originalHome === undefined) {
    delete process.env.RDT_HOME;
  } else {
    process.env.RDT_HOME = originalHome;
  }
  await fs.rm(home, { recursive: true, force: true });
});

describe("session files", () => {
  test("names cannot leave the session directory", () => {
    const { sessionDir } = getSessionPaths("../../etc/passwd");
    assert.equal(path.dirname(sessionDir), path.join(home, "sessions"));
  });

  test("an empty name is refused, because it would stand for every session", async () => {
    await writeMetadata("other", { sessionName: "other", pid: DEAD_PID });
    for (const name of ["", "  "]) {
      await assert.rejects(openSession({ session: name, transport: "open", url: "http://x" }), { code: "invalid-session-name", exitCode: 2 });
      await assert.rejects(removeSessionFiles(name), { code: "invalid-session-name" });
    }
    assert.equal((await readMetadata("other")).sessionName, "other");
  });

  test("metadata holds the secret, so only the owner can read it", { skip: process.platform === "win32" }, async () => {
    await writeMetadata("app", { secret: "s" });
    const { mode } = await fs.stat(getSessionPaths("app").metadataPath);
    assert.equal(mode & 0o777, 0o600);
  });

  test("a missing session says where rdt looked", async () => {
    await assert.rejects(readMetadata("nope"), (error) => {
      assert.equal(error.code, "session-not-found");
      assert.equal(error.details.searchedIn, path.join(home, "sessions"));
      return true;
    });
  });
});

describe("choosing a session", () => {
  const running = (sessionName) => writeMetadata(sessionName, { sessionName, pid: process.pid });

  test("uses the only running session and ignores stale ones", async () => {
    await running("app");
    await writeMetadata("old", { sessionName: "old", pid: DEAD_PID });
    assert.equal(await resolveSessionName(undefined), "app");
    assert.equal(await resolveSessionName("explicit"), "explicit");
    assert.deepEqual((await listSessions()).map((entry) => [entry.sessionName, entry.status]), [["app", "running"], ["old", "stale"]]);
  });

  test("a finished process that nobody reaped is not running", { skip: process.platform !== "linux" }, async () => {
    // The shell becomes a program that never waits for its child. The child outlives that switch, or the shell
    // would still reap it.
    const parent = spawn("sh", ["-c", "sleep 0.5 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const [output] = await once(parent.stdout, "data");
      const pid = Number(output);
      await writeMetadata("app", { sessionName: "app", pid });
      const deadline = Date.now() + 5000;
      while ((await listSessions())[0].status !== "stale") {
        assert.ok(Date.now() < deadline, "the zombie still counts as running");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.doesNotThrow(() => process.kill(pid, 0), "the process must still be in the process table");
    } finally {
      parent.kill();
    }
  });

  test("refuses to guess", async () => {
    await assert.rejects(resolveSessionName(undefined), { code: "missing-session" });
    await running("a");
    await running("b");
    await assert.rejects(resolveSessionName(undefined), (error) => {
      assert.deepEqual(error.details.runningSessions, ["a", "b"]);
      return true;
    });
  });
});

describe("closing a session", () => {
  function createDependencies(overrides = {}) {
    const calls = [];
    return {
      calls,
      dependencies: {
        readMetadataImpl: async () => ({ pid: 321, sessionName: "demo" }),
        requestSessionImpl: async () => ({ result: { closed: true, sessionName: "demo" } }),
        waitForExitImpl: async () => true,
        isSessionProcessImpl: () => true,
        forceKillProcessTreeImpl: (pid) => calls.push(["kill", pid]),
        removeSessionFilesImpl: async (name) => calls.push(["remove", name]),
        ...overrides,
      },
    };
  }
  const timeout = async () => {
    throw new CliError("timeout", { code: "session-request-timeout" });
  };

  test("a responsive session closes gracefully", async () => {
    const { calls, dependencies } = createDependencies();
    assert.deepEqual(await closeSessionWithFallback("demo", dependencies), { closed: true, sessionName: "demo", forced: false });
    assert.deepEqual(calls, []);
  });

  test("an unresponsive session is killed", async () => {
    const { calls, dependencies } = createDependencies({ requestSessionImpl: timeout });
    const result = await closeSessionWithFallback("demo", dependencies);
    assert.equal(result.forced, true);
    assert.equal(result.recoveredFrom, "session-request-timeout");
    assert.deepEqual(calls, [["kill", 321], ["remove", "demo"]]);
  });

  test("a session that acknowledges but never exits is killed", async () => {
    const { calls, dependencies } = createDependencies({ waitForExitImpl: async () => false });
    assert.equal((await closeSessionWithFallback("demo", dependencies)).recoveredFrom, "session-close-timeout");
    assert.deepEqual(calls[0], ["kill", 321]);
  });

  test("a recycled pid that belongs to another program is left alone", async () => {
    const { calls, dependencies } = createDependencies({ requestSessionImpl: timeout, isSessionProcessImpl: () => false });
    assert.equal((await closeSessionWithFallback("demo", dependencies)).forced, false);
    assert.deepEqual(calls, [["remove", "demo"]]);
  });

  test("closing twice is fine", async () => {
    assert.deepEqual(await closeSessionWithFallback("never-opened"), {
      closed: true,
      sessionName: "never-opened",
      forced: false,
      alreadyClosed: true,
    });
  });

  test("processes are identified by their full session name", () => {
    const check = (stdout) => isSessionProcess(1, "app", { platform: "linux", spawnSyncImpl: () => ({ stdout }) });
    assert.equal(check("node /x/server.js --session-name app\n"), true);
    assert.equal(check("node /x/server.js --session-name app-2\n"), false);
    assert.equal(check("vim notes.txt\n"), false);
    assert.equal(isSessionProcess(1, "app", { platform: "win32" }), null);
  });

  test("Windows uses taskkill on the whole tree", () => {
    const calls = [];
    forceKillProcessTree(123, {
      platform: "win32",
      spawnSyncImpl(command, args) {
        calls.push([command, args]);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.deepEqual(calls, [["taskkill", ["/PID", "123", "/T", "/F"]]]);
    assert.throws(() => forceKillProcessTree(0), { code: "invalid-session-pid" });
  });
});

describe("requestSession", () => {
  async function withServer(handler, run) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      return await run({ port: server.address().port, secret: "secret" });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  test("times out when the session does not answer", () => withServer(() => {}, async (metadata) => {
    await assert.rejects(requestSession("t", "session.status", {}, { metadata, timeoutMs: 50 }), { code: "session-request-timeout" });
  }));

  test("passes error codes and details through", () => withServer((request, response) => {
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "node-not-found", message: "gone", details: { nodeId: "n1" } } }));
  }, async (metadata) => {
    await assert.rejects(requestSession("t", "node.inspect", {}, { metadata }), (error) => {
      assert.equal(error.code, "node-not-found");
      assert.deepEqual(error.details, { nodeId: "n1" });
      assert.ok(error.hint);
      return true;
    });
  }));

  test("reports a dead session as unreachable", async () => {
    const metadata = await withServer(() => {}, async (value) => value);
    await assert.rejects(requestSession("t", "session.status", {}, { metadata }), { code: "session-unreachable" });
  });

  test("always outlives the operation it waits for", () => {
    assert.equal(getRequestTimeoutMs(undefined), 30000);
    assert.equal(getRequestTimeoutMs(60000), 70000);
  });
});

describe("session model", () => {
  test("validates transport, browser, and engine", () => {
    assert.equal(normalizeTransport("connect"), "connect");
    assert.equal(normalizeBrowserName("webkit", "open"), "webkit");
    assert.equal(normalizeEngine(undefined), "auto");
    assert.throws(() => normalizeTransport("ssh"), { code: "unsupported-transport" });
    assert.throws(() => normalizeBrowserName("firefox", "attach"), { code: "unsupported-browser-for-cdp" });
    assert.throws(() => normalizeEngine("unknown"), { code: "unsupported-engine" });
  });

  test("describes what each transport can do", () => {
    assert.equal(buildSessionCapabilities({ transport: "open", persistent: true }).ownsBrowserLifecycle, true);
    assert.equal(buildSessionCapabilities({ transport: "attach" }).supportsHighFidelityProtocol, false);
  });
});
