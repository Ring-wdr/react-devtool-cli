import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { createCli, startFixtureServer } from "../support/cli.js";

describe("pages other than the happy path", () => {
  let cli;
  let server;
  before(async () => {
    [cli, server] = await Promise.all([createCli(), startFixtureServer()]);
  });
  after(async () => {
    await cli.cleanup();
    await server.close();
  });

  test("a page without React opens and says so", async () => {
    const opened = await cli.ok("session", "open", "--url", `${server.url}/plain`, "--session", "app");
    assert.equal(opened.reactDetected, false);
    const error = await cli.fails("tree", "outline");
    assert.equal(error.code, "not-react-app");
    assert.match(error.hint, /page logs/);
    assert.equal((await cli.ok("doctor")).status, "failed");
  });

  test("a page that crashes on startup reports the exception", async () => {
    const broken = await cli.ok("page", "goto", "/broken");
    assert.equal(broken.reactDetected, false);
    assert.equal(broken.errorCount, 1);
    assert.match(broken.errors[0].text, /boot failure/);
    assert.match((await cli.fails("tree", "outline")).details.recentErrors[0].text, /boot failure/);
  });

  test("React 18 works the same way", async () => {
    assert.equal((await cli.ok("page", "goto", "/react18")).reactDetected, true);
    assert.equal((await cli.ok("doctor")).status, "ok");
    assert.match(await cli.ok("tree", "outline", "--format", "text"), /ActionRow \[n\d+\]/);
  });
});
