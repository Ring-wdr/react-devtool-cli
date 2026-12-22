import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { chromium } from "playwright";

import { createCli, startFixtureServer } from "../support/cli.js";

const executablePath = process.env.RDT_EXECUTABLE_PATH;

describe("browsers rdt did not launch", () => {
  let cli;
  let server;
  before(async () => {
    [cli, server] = await Promise.all([createCli(), startFixtureServer()]);
  });
  after(async () => {
    await cli.cleanup();
    await server.close();
  });

  async function checkSession(name) {
    await cli.ok("interact", "click", "--session", name, "--role", "button", "--name", "Toggle modal");
    await cli.ok("interact", "wait", "--session", name, "--component", "Modal");
    assert.match(await cli.ok("tree", "outline", "--session", name, "--format", "text"), /Modal/);
  }

  test("connect opens its own page on a Playwright browser server", async () => {
    const browserServer = await chromium.launchServer({ executablePath });
    try {
      const wsEndpoint = browserServer.wsEndpoint();
      const error = await cli.fails("session", "connect", "--ws-endpoint", wsEndpoint);
      assert.equal(error.code, "page-not-found");
      assert.match(error.hint, /--url/);

      const opened = await cli.ok("session", "connect", "--ws-endpoint", wsEndpoint, "--url", server.url, "--session", "remote");
      assert.equal(opened.transport, "connect");
      await checkSession("remote");
      await cli.ok("session", "close", "--session", "remote");
      assert.equal(browserServer.process().exitCode, null, "the server belongs to someone else");
    } finally {
      await browserServer.close();
    }
  });

  test("connect joins a shared browser and leaves its page open", async () => {
    const browser = await chromium.launch({ executablePath });
    try {
      const page = await browser.newPage();
      await page.goto(server.url);
      const { endpoint } = await browser.bind("rdt-e2e", { host: "127.0.0.1", port: 0 });
      await cli.ok("session", "connect", "--ws-endpoint", endpoint, "--target-url", server.url, "--session", "shared");
      await checkSession("shared");
      await cli.ok("session", "close", "--session", "shared");
      assert.equal(page.isClosed(), false);
    } finally {
      await browser.close();
    }
  });

  test("attach works over CDP, and the session ends with the browser", async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const browser = await chromium.launch({ executablePath, args: [`--remote-debugging-port=${port}`] });
    try {
      const page = await browser.newPage();
      await page.goto(server.url);
      const opened = await cli.ok("session", "attach", "--cdp-url", `http://127.0.0.1:${port}`, "--target-url", server.url, "--session", "cdp");
      assert.equal(opened.transport, "attach");
      await checkSession("cdp");
      await cli.ok("session", "close", "--session", "cdp");
      assert.equal(page.isClosed(), false);

      await cli.ok("session", "attach", "--cdp-url", `http://127.0.0.1:${port}`, "--target-url", server.url, "--session", "cdp");
    } finally {
      await browser.close();
    }

    const deadline = Date.now() + 10000;
    while ((await cli.ok("session", "list")).sessions.length > 0) {
      assert.ok(Date.now() < deadline, "the session outlived its browser");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
});
