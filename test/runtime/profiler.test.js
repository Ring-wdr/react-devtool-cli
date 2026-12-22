import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { openFixture } from "../support/runtime-page.js";

for (const reactMajor of [18, 19]) {
  describe(`profiler on React ${reactMajor}`, () => {
    let page;
    beforeEach(async () => {
      page = await openFixture(reactMajor);
    });
    afterEach(() => page.close());

    const component = (report, name) => report.components.find((entry) => entry.displayName === name);

    test("the first interaction after start is an update, not a mount", async () => {
      const summary = await page.profile(() => page.click("#count"));
      assert.equal(summary.commitCount, 1);
      assert.equal(summary.primaryUpdateCommitId, "commit-1");

      const commit = page.call("profilerCommit", "commit-1");
      assert.equal(commit.commitKind, "update");
      assert.equal(commit.mountedNodeCount, 0);
      assert.equal(commit.reasonCounts.mount, 0);
    });

    test("lists exactly the components React ran", async () => {
      await page.profile(() => page.click("#count"));
      const { changedNodes } = page.call("profilerCommit", "commit-1");
      const names = new Set(changedNodes.map((node) => node.displayName));

      for (const rendered of ["App", "ActionRow", "Static", "Legacy", "ItemList"]) {
        assert.ok(names.has(rendered), `${rendered} rendered but is missing`);
      }
      // memo skipped these, and everything below them stays untouched.
      for (const skipped of ["Row", "ThemeGate", "ThemeLabel"]) {
        assert.ok(!names.has(skipped), `${skipped} was skipped by memo but is listed`);
      }
    });

    test("DOM elements count as changed only when the page changes", async () => {
      await page.profile(() => page.click("#count"));
      const { changedNodes } = page.call("profilerCommit", "commit-1");
      const names = changedNodes.map((node) => node.displayName);
      // Every button got a new onClick function, but only the counter's text is different.
      assert.ok(!names.includes("button"));
      assert.equal(names.filter((name) => name === "HostText").length, 1);
    });

    test("tells apart own state, parent renders, and unstable props", async () => {
      await page.profile(() => page.click("#count"));
      const report = page.call("profilerReport");

      const app = component(report, "App");
      assert.deepEqual(app.reasons, [{ reason: "hooks-changed", count: 1 }]);
      assert.deepEqual(app.changedHooks, [{ index: 0, count: 1 }]);
      assert.equal(app.avoidableRenderCount, 0);

      const fixed = component(report, "Static");
      assert.deepEqual(fixed.reasons, [{ reason: "parent-render", count: 1 }]);
      assert.equal(fixed.avoidableRenderCount, 1);

      const unstable = component(report, "ActionRow");
      assert.equal(unstable.memoized, true);
      assert.deepEqual(unstable.referenceOnlyProps.map((prop) => prop.key).sort(), ["onSelect", "options"]);
      assert.equal(unstable.avoidableRenderCount, 1);

      const finding = report.findings.find((entry) => entry.displayName === "ActionRow");
      assert.equal(finding.kind, "unstable-props");
      assert.deepEqual(finding.unstableProps.sort(), ["onSelect", "options"]);
      assert.match(finding.suggestion, /memoized, but/);
    });

    test("detects class state", async () => {
      await page.profile(() => page.click("#legacy"));
      const report = page.call("profilerReport");
      assert.deepEqual(report.components.map((entry) => entry.displayName), ["Legacy"]);
      assert.deepEqual(component(report, "Legacy").reasons, [{ reason: "state-changed", count: 1 }]);
    });

    test("detects context reaching a consumer through a memoized parent", async () => {
      await page.profile(() => page.click("#switch-theme"));
      const report = page.call("profilerReport");
      assert.equal(component(report, "ThemeGate"), undefined);
      const label = component(report, "ThemeLabel");
      assert.deepEqual(label.changedContexts, [{ name: "Theme", count: 1 }]);
      assert.equal(label.avoidableRenderCount, 0);
    });

    test("counts mounts and unmounts inside an update", async () => {
      await page.profile(async () => {
        await page.click("#toggle");
        await page.click("#toggle");
      });
      const [opened, closed] = page.call("profilerCommits");
      assert.equal(opened.commitKind, "update");
      assert.equal(opened.reasonCounts.mount, 2, "Modal and its div");
      assert.equal(closed.reasonCounts.mount, 0);
      assert.equal(closed.unmountedNodeCount, opened.mountedNodeCount);
    });

    test("removing the first list item does not remount the rest", async () => {
      await page.profile(() => page.click("#drop-first"));
      const commit = page.call("profilerCommits")[0];
      assert.equal(commit.reasonCounts.mount, 0);
      assert.ok(commit.unmountedNodeCount > 0);
      const items = component(page.call("profilerReport"), "Item");
      assert.equal(items.renderCount, 5);
      assert.equal(items.avoidableRenderCount, 5);
    });

    test("gives skipped components no render time", async () => {
      await page.profile(async () => {
        await page.click("#count");
        await page.click("#legacy");
      });
      const second = page.call("profilerCommits")[1];
      const ranked = page.call("profilerRanked", second.commitId, 1000);
      assert.equal(ranked.measurementMode, "actual-duration");
      const busy = ranked.items.filter((item) => item.totalTime > 0).map((item) => item.displayName);
      assert.ok(!busy.includes("ItemList"), "ItemList ran in the first commit only");
      assert.equal(second.renderedComponentCount, 1);
    });

    test("prefers the heaviest update as the primary commit", async () => {
      const summary = await page.profile(async () => {
        await page.click("#count");
        await page.click("#legacy");
      });
      assert.deepEqual(summary.recommendedCommitIds, ["commit-1", "commit-2"]);
      const [first, second] = page.call("profilerCommits");
      const heaviest = first.renderDuration >= second.renderDuration ? "commit-1" : "commit-2";
      assert.equal(summary.primaryUpdateCommitId, heaviest);
    });

    test("inspects a node as it was in a commit", async () => {
      await page.profile(async () => {
        await page.click("#count");
        await page.click("#count");
      });
      const { exampleNodeId } = component(page.call("profilerReport"), "App");
      assert.equal(page.call("inspectNode", exampleNodeId, null, "commit-1").hooks[0].memoizedState, 1);
      assert.equal(page.call("inspectNode", exampleNodeId, null, "commit-2").hooks[0].memoizedState, 2);
      assert.equal(page.call("inspectNode", "n99999", null, "commit-1").code, "node-not-found");
    });

    test("limits commit details on request", async () => {
      await page.profile(() => page.click("#count"));
      const limited = page.call("profilerCommit", "commit-1", 2);
      assert.equal(limited.changedNodes.length, 2);
      assert.equal(limited.truncated, true);
      assert.equal(limited.changedNodeIds, undefined);
      assert.ok(limited.changedNodeCount > 2);
    });

    test("fails clearly around missing recordings", async () => {
      assert.equal(page.call("stopProfiler").code, "profiler-not-active");
      assert.equal(page.call("profilerReport").code, "profiler-no-data");
      assert.equal(page.call("exportProfiler").code, "profiler-no-data");
      await page.profile(() => {});
      assert.equal(page.call("stopProfiler").code, "profiler-not-active");
      assert.match(page.call("profilerReport").runtimeWarnings.join(), /did not update React state/);
      assert.equal(page.call("profilerCommit", "commit-9").code, "commit-not-found");
      assert.equal(page.call("profilerReport", "nope").code, "profile-not-found");
    });

    test("warns when a running recording is replaced", () => {
      page.call("startProfiler", "first", "auto");
      assert.match(page.call("startProfiler", "second", "auto").runtimeWarnings.join(), /"first".*discarded/);
    });

    test("reads earlier profiles by id", async () => {
      page.call("startProfiler", "first", "auto");
      await page.click("#count");
      page.call("stopProfiler");
      page.call("startProfiler", "second", "auto");
      page.call("stopProfiler");
      assert.equal(page.call("profilerReport", "first").commitCount, 1);
      assert.equal(page.call("profilerReport", "second").commitCount, 0);
    });

    test("stops capturing at the commit cap and reports the loss", async () => {
      page.call("startProfiler", "long", "auto");
      const button = page.document.querySelector("#legacy");
      for (let index = 0; index < 203; index += 1) {
        button.dispatchEvent(new page.window.MouseEvent("click", { bubbles: true }));
        await new Promise((resolve) => setImmediate(resolve));
      }
      await page.settle();
      const summary = page.call("stopProfiler");
      assert.equal(summary.commitCount, 200);
      assert.equal(summary.droppedCommitCount, 3);
      assert.match(summary.runtimeWarnings.join(), /Recording stopped after 200 commits/);
    });
  });
}
