import assert from "node:assert/strict";
import { test } from "node:test";

import { CliError } from "../../src/errors.js";
import { classifyPlaywrightError } from "../../src/session-server.js";

const classify = (message) => classifyPlaywrightError(new Error(message), "fallback");

test("a version mismatch names both versions instead of printing a banner", () => {
  const error = classify([
    "browserType.connect: WebSocket error: ws://127.0.0.1:1/x 428 Precondition Required",
    "╔═══╗",
    "║   - server version: v1.66 ║",
    "║   - client version: v1.63 ║",
    "Call log:",
    "\u001b[2m  - <ws connecting>\u001b[22m",
  ].join("\n"));
  assert.equal(error.code, "playwright-version-mismatch");
  assert.deepEqual(error.details, { serverVersion: "v1.66", clientVersion: "v1.63" });
  assert.match(error.hint, /RDT_PLAYWRIGHT_PATH/);
  assert.ok(!error.message.includes("\n"));
});

test("missing browsers and closed pages are recognized", () => {
  assert.equal(classify("browserType.launch: Executable doesn't exist at /x\n╔══╗").code, "browser-not-installed");
  assert.equal(classify("Failed to launch chromium because executable doesn't exist at /x").code, "browser-not-installed");
  assert.equal(classify("page.evaluate: Target page, context or browser has been closed").code, "page-closed");
});

test("other errors use the fallback code without the call log", () => {
  const error = classify("page.goto: net::ERR_CONNECTION_REFUSED at http://x/\nCall log:\n  - navigating");
  assert.equal(error.code, "fallback");
  assert.equal(error.message, "page.goto: net::ERR_CONNECTION_REFUSED at http://x/");
  const own = new CliError("mine", { code: "mine" });
  assert.equal(classifyPlaywrightError(own, "fallback"), own);
});
