import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import playwrightPackage from "playwright/package.json" with { type: "json" };

import { createCli, isAlive, startFixtureServer, waitUntil } from "../support/cli.js";

describe("session lifecycle", () => {
  let cli;
  let server;
  before(async () => {
    [cli, server] = await Promise.all([createCli(), startFixtureServer()]);
  });
  afterEach(() => cli.ok("session", "close", "--all"));
  after(async () => {
    await cli.cleanup();
    await server.close();
  });

  const open = (name, ...rest) => cli.ok("session", "open", "--url", server.url, "--session", name, ...rest);
  const list = async () => (await cli.ok("session", "list")).sessions;

  test("a running name is protected, and --replace takes it over", async () => {
    await open("app");
    const [first] = await list();
    const error = await cli.fails("session", "open", "--url", server.url, "--session", "app");
    assert.equal(error.code, "session-exists");
    assert.equal(error.exitCode, 3);
    assert.match(error.hint, /--replace/);
    assert.ok(isAlive(first.pid), "the refused open must not disturb the session");

    await open("app", "--replace");
    const [second, ...others] = await list();
    assert.deepEqual(others, []);
    assert.notEqual(second.pid, first.pid);
    assert.equal(isAlive(first.pid), false);
    assert.equal((await cli.ok("session", "status")).reactDetected, true);
  });

  test("--session is required once it is ambiguous", async () => {
    await Promise.all([open("one"), open("two")]);
    const error = await cli.fails("tree", "outline");
    assert.equal(error.code, "missing-session");
    assert.equal(error.exitCode, 2);
    assert.deepEqual(error.details.runningSessions, ["one", "two"]);
    assert.ok(await cli.ok("tree", "stats", "--session", "two"));

    const closed = await cli.ok("session", "close", "--all");
    assert.equal(closed.sessions.length, 2);
    assert.deepEqual(await list(), []);
  });

  test("the secret never appears on a command line", { skip: process.platform === "win32" }, async () => {
    await open("app");
    const [{ pid }] = await list();
    const metadata = JSON.parse(await fs.readFile(path.join(cli.env.RDT_HOME, "sessions", "app", "metadata.json"), "utf8"));
    const { stdout } = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "args="], { encoding: "utf8" });
    assert.match(stdout, /--session-name app/);
    assert.ok(metadata.secret && !stdout.includes(metadata.secret));

    const response = await fetch(`http://127.0.0.1:${metadata.port}/command`, {
      method: "POST",
      headers: { "x-rdt-session-secret": "guess" },
      body: JSON.stringify({ action: "session.status" }),
    });
    assert.equal(response.status, 403);
  });

  test("a daemon that died is stale, reported, and replaceable", async () => {
    await open("app");
    const [{ pid }] = await list();
    process.kill(pid, "SIGKILL");
    await waitUntil(() => !isAlive(pid), "the daemon to die");
    assert.equal((await list())[0].status, "stale");

    const error = await cli.fails("tree", "outline", "--session", "app");
    assert.equal(error.code, "session-unreachable");
    assert.equal(error.exitCode, 3);
    await open("app");
    assert.equal((await list())[0].status, "running");
  });

  test("closing a session that does not exist succeeds, using one does not", async () => {
    assert.equal((await cli.ok("session", "close", "--session", "ghost")).alreadyClosed, true);
    assert.equal((await cli.fails("tree", "outline", "--session", "ghost")).code, "session-not-found");
  });

  test("failed starts return the reason quickly and leave nothing behind", async () => {
    const unused = http.createServer();
    await new Promise((resolve) => unused.listen(0, "127.0.0.1", resolve));
    const { port } = unused.address();
    await new Promise((resolve) => unused.close(resolve));

    const startedAt = Date.now();
    const refused = await cli.fails("session", "open", "--url", `http://127.0.0.1:${port}`, "--session", "bad");
    assert.equal(refused.code, "navigation-failed");
    assert.match(refused.message, /ERR_CONNECTION_REFUSED/);
    assert.ok(Date.now() - startedAt < 10000);

    const missing = await cli.fails("session", "open", "--url", server.url, "--executable-path", path.join(cli.directory, "no-browser"));
    assert.equal(missing.code, "browser-not-installed");
    assert.match(missing.hint, /--executable-path/);

    const environment = { ...cli.env };
    delete cli.env.RDT_EXECUTABLE_PATH;
    cli.env.PLAYWRIGHT_BROWSERS_PATH = path.join(cli.directory, "empty");
    const uninstalled = await cli.fails("session", "open", "--url", server.url);
    delete cli.env.PLAYWRIGHT_BROWSERS_PATH;
    Object.assign(cli.env, environment);
    assert.equal(uninstalled.code, "browser-not-installed");
    assert.ok(uninstalled.hint.includes(`npx playwright@${playwrightPackage.version} install chromium`), uninstalled.hint);

    assert.equal((await cli.fails("session", "open", "--url", server.url, "--device", "Nokia 3310")).code, "invalid-device");
    assert.deepEqual(await list(), []);
  });
});

describe("without a session", () => {
  test("help, version, and the command list need no browser", async () => {
    const cli = await createCli();
    try {
      assert.match(await cli.ok("--version"), /^\d+\.\d+\.\d+\s*$/);
      assert.match(await cli.ok("--help"), /tree outline/);
      assert.match(await cli.ok("profiler", "report", "--help"), /--limit/);
      assert.ok((await cli.ok("commands")).commands.length > 25);
      const typo = await cli.fails("tree", "outlin");
      assert.equal(typo.exitCode, 2);
    } finally {
      await cli.cleanup();
    }
  });
});
