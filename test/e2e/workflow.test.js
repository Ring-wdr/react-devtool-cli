import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { createCli, startFixtureServer } from "../support/cli.js";

const fixtureSource = await fs.readFile(new URL("../fixtures/app.jsx", import.meta.url), "utf8");
const lineOf = (text) => fixtureSource.slice(0, fixtureSource.indexOf(text)).split("\n").length;

// The steps share one session on purpose: this is how an agent uses rdt.
describe("one session, start to finish", () => {
  let cli;
  let server;
  let find;

  before(async () => {
    [cli, server] = await Promise.all([createCli(), startFixtureServer()]);
    find = async (name) => (await cli.ok("node", "search", name)).find((node) => node.displayName === name);
    const opened = await cli.ok("session", "open", "--url", server.url, "--session", "app");
    assert.equal(opened.sessionName, "app");
    assert.equal(opened.reactDetected, true);
    assert.equal(opened.errorCount, 0);
  });
  after(async () => {
    await cli.cleanup();
    await server.close();
  });

  test("tree outline is small and its ids work in other commands", async () => {
    const outline = await cli.ok("tree", "outline", "--format", "text");
    assert.match(outline, /App \[n\d+\]/);
    assert.ok(outline.length < 1500, `${outline.length} characters`);
    const [, snapshotId] = outline.match(/^# (snapshot-[^:]+):/);
    const [, nodeId] = outline.match(/Legacy \[(n\d+)\]/);

    const node = await cli.ok("node", "inspect", nodeId, "--snapshot", snapshotId);
    assert.equal(node.displayName, "Legacy");
    assert.deepEqual(node.state, { clicks: 0 });
  });

  test("source locations point at the original file, not the bundle", async () => {
    const node = await cli.ok("node", "inspect", (await find("Legacy")).id);
    assert.match(node.source.fileName, /test\/fixtures\/app\.jsx$/);
    assert.equal(node.source.lineNumber, lineOf("<Legacy />"));

    const { definedIn } = await cli.ok("node", "inspect", (await find("SearchBox")).id);
    const start = lineOf("function SearchBox()");
    assert.ok(definedIn.lineNumber > start && definedIn.lineNumber < start + 12, JSON.stringify(definedIn));
  });

  test("typed text arrives unchanged", async () => {
    for (const text of ["007", "", "true", "--flag", "한글 🎉"]) {
      await cli.ok("interact", "type", "--target-text", "Search", "--text", text);
      const echo = await cli.ok("interact", "wait", "--text", JSON.stringify(text));
      assert.equal(echo.ok, true, text);
    }
  });

  test("role and name select one of many buttons", async () => {
    const result = await cli.ok("interact", "click", "--role", "button", "--name", "Toggle modal", "--strict");
    assert.equal(result.matchCount, 1);
    assert.equal(result.target.id, "toggle");
    await cli.ok("interact", "wait", "--component", "Modal");
    await cli.ok("interact", "click", "--selector", "#toggle");
    await cli.ok("interact", "wait", "--component", "Modal", "--state", "hidden");
  });

  test("wait follows asynchronous updates and explains a timeout", async () => {
    await cli.ok("interact", "click", "--selector", "#show-late");
    const waited = await cli.ok("interact", "wait", "--component", "Modal");
    assert.ok(waited.waitedMs > 50);

    const error = await cli.fails("interact", "wait", "--component", "NeverMounted", "--timeout-ms", "300");
    assert.equal(error.code, "wait-timeout");
    assert.equal(error.exitCode, 1);
    assert.equal(error.details.component, "NeverMounted");
  });

  test("failed interactions name the reason", async () => {
    assert.equal((await cli.fails("interact", "click", "--role", "button", "--strict")).code, "interact-click-strict-mismatch");
    assert.equal((await cli.fails("interact", "click", "--selector", "#nope", "--timeout-ms", "200")).code, "interact-timeout");
    assert.equal((await cli.fails("interact", "click", "--selector", "#count", "--nth", "4")).code, "interact-click-index-out-of-range");
  });

  test("logs can be read incrementally", async () => {
    const { nextSince } = await cli.ok("page", "logs");
    await cli.ok("interact", "click", "--selector", "#log-error");
    await cli.ok("interact", "click", "--selector", "#throw-error");
    const logs = await cli.ok("page", "logs", "--since", String(nextSince), "--level", "error");
    assert.deepEqual(logs.items.map((entry) => entry.source), ["console", "exception"]);
    assert.match(logs.items[0].text, /fixture failure/);
    assert.match(logs.items[1].text, /fixture crash/);
    assert.deepEqual((await cli.ok("page", "logs", "--since", String(logs.nextSince))).items, []);
  });

  test("a profile explains renders and survives as a file", async () => {
    assert.equal((await cli.fails("profiler", "stop")).code, "profiler-not-active");

    await cli.ok("profiler", "start", "--profile-id", "baseline");
    await cli.ok("interact", "click", "--selector", "#count");
    await cli.ok("interact", "click", "--selector", "#count");
    const summary = await cli.ok("profiler", "stop");
    assert.equal(summary.commitCount, 2);

    const report = await cli.ok("profiler", "report");
    const row = report.components.find((entry) => entry.displayName === "ActionRow");
    assert.equal(row.renderCount, 2);
    assert.equal(row.avoidableRenderCount, 2);
    assert.ok(report.findings.some((finding) => JSON.stringify(finding).includes("onSelect")), JSON.stringify(report.findings));
    assert.ok(!report.components.some((entry) => entry.displayName === "Row"), "a working memo must not show up");

    const [first] = await cli.ok("profiler", "commits");
    const commit = await cli.ok("profiler", "commit", first.commitId, "--limit", "2");
    assert.ok(commit.changedNodes.length <= 2);
    assert.ok((await cli.ok("profiler", "ranked", first.commitId, "--limit", "3")).items.length <= 3);
    assert.ok(await cli.ok("profiler", "flamegraph", first.commitId));

    const exported = await cli.ok("profiler", "export", "--profile-id", "baseline", "--output", "before.jsonl.gz");
    assert.equal(exported.compressed, true);
    await fs.access(path.join(cli.directory, "before.jsonl.gz"));
  });

  test("reload starts clean and says that old ids are gone", async () => {
    const { id } = await find("Legacy");
    const { snapshotId } = await cli.ok("tree", "stats");
    const reloaded = await cli.ok("page", "reload");
    assert.equal(reloaded.reactDetected, true);
    assert.equal(reloaded.errorCount, 0);
    assert.match(reloaded.runtimeWarnings[0], /no longer valid/);

    const expired = await cli.fails("node", "inspect", id, "--snapshot", snapshotId);
    assert.equal(expired.code, "snapshot-expired");
    assert.match(expired.hint, /tree outline/);
  });

  test("a second profile compares against the exported one", async () => {
    await cli.ok("profiler", "start", "--profile-id", "after");
    await cli.ok("interact", "click", "--selector", "#count");
    await cli.ok("profiler", "stop");
    const result = await cli.ok("profiler", "compare", "--left", "before.jsonl.gz", "--right", "after");
    assert.ok(result.renderedComponentCount.delta < 0);
    assert.deepEqual(result.renderCountDeltas.find((entry) => entry.displayName === "ActionRow"), {
      displayName: "ActionRow",
      left: 2,
      right: 1,
      delta: -1,
    });
  });

  test("person-facing commands work", async () => {
    const { id } = await find("Legacy");
    assert.ok(await cli.ok("node", "highlight", id));
    assert.equal((await cli.fails("node", "pick", "--timeout-ms", "300")).code, "pick-timeout");
    assert.equal((await cli.ok("source", "reveal", id, "--structured")).status, "available");
  });

  test("missing nodes are errors", async () => {
    const error = await cli.fails("node", "inspect", "n99999");
    assert.equal(error.code, "node-not-found");
    assert.equal(error.stdout, "");
  });
});
