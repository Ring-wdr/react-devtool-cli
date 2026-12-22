import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { createPage, openFixture } from "../support/runtime-page.js";

for (const reactMajor of [18, 19]) {
  describe(`inspection on React ${reactMajor}`, () => {
    let page;
    before(async () => {
      page = await openFixture(reactMajor);
    });
    after(() => page.close());

    const inspect = (name) => {
      const { snapshotId } = page.call("collectTree", "auto");
      return page.call("inspectNode", page.find(name, snapshotId).id, snapshotId);
    };

    test("names memo, forwardRef, and context components after what the developer wrote", () => {
      const names = new Set(page.call("collectTree", "auto").nodes.map((node) => node.displayName));
      for (const name of ["App", "Row", "ActionRow", "FancyInput", "Legacy", "Theme.Provider"]) {
        assert.ok(names.has(name), `${name} is missing`);
      }
      assert.ok(!names.has("SimpleMemoComponent"));
      assert.ok(!names.has("ForwardRef"));
    });

    test("keeps node ids across updates", async () => {
      const first = page.find("App", page.call("collectTree", "auto").snapshotId);
      const legacy = page.find("Legacy");
      for (let round = 0; round < 3; round += 1) {
        await page.click("#count");
        const { snapshotId } = page.call("collectTree", "auto");
        assert.equal(page.find("App", snapshotId).id, first.id);
        assert.equal(page.find("Legacy", snapshotId).id, legacy.id);
      }
    });

    test("freezes snapshot contents while the page moves on", async () => {
      const before_ = page.call("collectTree", "auto").snapshotId;
      const { id } = page.find("App", before_);
      const count = page.call("inspectNode", id, before_).hooks[0].memoizedState;
      await page.click("#count");
      const after_ = page.call("collectTree", "auto").snapshotId;

      assert.equal(page.call("inspectNode", id, before_).hooks[0].memoizedState, count);
      assert.equal(page.call("inspectNode", id, after_).hooks[0].memoizedState, count + 1);
    });

    test("reports hooks by name and keeps function component state out of `state`", () => {
      const details = inspect("DataProbe");
      assert.deepEqual(details.hooks.map((hook) => hook.name), ["useRef", "useMemo", "useEffect"]);
      assert.deepEqual(details.hooks[2], { index: 2, name: "useEffect", kind: "effect", deps: [25], hasQueue: false });
      assert.equal(details.hooks[0].memoizedState.current, "[Element <div>]");
      assert.equal(details.state, null);
    });

    test("reports class state without inventing hooks", () => {
      const details = inspect("Legacy");
      assert.equal(typeof details.state.clicks, "number");
      assert.deepEqual(details.hooks, []);
    });

    test("reports context values", () => {
      assert.deepEqual(inspect("ThemeLabel").context, [{ displayName: "Theme", value: "light" }]);
    });

    test("serializes props without losing or inventing information", () => {
      const { data } = inspect("DataProbe").props;
      assert.deepEqual(data.left, { unit: "px" });
      assert.deepEqual(data.right, { unit: "px" }, "a shared reference is not circular");
      assert.equal(data.circular.self, "[Circular]");
      assert.deepEqual(data.map, { $type: "Map", size: 1, entries: [["a", 1]] });
      assert.deepEqual(data.set, { $type: "Set", size: 1, entries: ["x"] });
      assert.equal(data.date, "2026-01-02T03:04:05.000Z");
      assert.equal(data.long.length, 21);
      assert.equal(data.long.at(-1), "[+5 more items]");
      assert.equal(data.element, "[ReactElement <Static>]");
      assert.equal(data.notANumber, "NaN");
      assert.ok(data.text.endsWith("[+100 more characters]"));
    });

    test("locates where a node was created and where its component is defined", () => {
      const { source, definedIn } = inspect("SearchBox");
      assert.equal(source.origin, reactMajor === 18 ? "debug-source" : "debug-stack");
      assert.match(source.fileName, reactMajor === 18 ? /fixtures[\\/]app\.jsx$/ : /assets\/fixture\.js$/);
      assert.ok(definedIn.lineNumber > 0);
      if (reactMajor === 19) {
        assert.equal(source.functionName, "App");
        assert.equal(definedIn.functionName, "SearchBox");
      }
    });

    test("doctor reports ok when every capability works", () => {
      const doctor = page.call("doctor", "auto");
      assert.equal(doctor.status, "ok");
      assert.deepEqual(doctor.runtimeWarnings, []);
      assert.equal(doctor.sourceCapability.available, true);
    });

    test("doctor never disturbs snapshots of a session pinned to another engine", () => {
      const mine = page.call("collectTree", "custom");
      const { snapshotId } = page.call("doctor", "custom").checks.snapshotCollection;
      assert.notEqual(snapshotId, mine.snapshotId);
      const id = mine.nodes.find((node) => node.displayName === "App").id;
      const details = page.call("inspectNode", id, mine.snapshotId);
      assert.equal(details.snapshotId, mine.snapshotId);
      assert.equal(details.selectedEngine, "custom");
    });

    test("explains why a snapshot is gone", () => {
      const { snapshotId } = page.call("collectTree", "auto");
      for (let round = 0; round < 5; round += 1) {
        page.call("collectTree", "auto");
      }
      const evicted = page.call("inspectNode", "n1", snapshotId);
      assert.equal(evicted.code, "snapshot-expired");
      assert.equal(evicted.details.reason, "evicted");

      const foreign = page.call("inspectNode", "n1", "snapshot-zzzzzz-1");
      assert.equal(foreign.code, "snapshot-expired");
      assert.equal(foreign.details.reason, "different-page-load");
    });

    test("reports a missing node instead of returning nothing", () => {
      const { snapshotId } = page.call("collectTree", "auto");
      const error = page.call("inspectNode", "n99999", snapshotId);
      assert.equal(error.code, "node-not-found");
      assert.deepEqual(error.details, { nodeId: "n99999", snapshotId });
    });

    test("reuses one overlay and refuses nodes without DOM", () => {
      const { snapshotId } = page.call("collectTree", "auto");
      for (const name of ["Legacy", "Static"]) {
        page.call("highlightNode", page.find(name, snapshotId).id, snapshotId);
      }
      assert.equal(page.document.querySelectorAll("[data-rdt-cli-overlay]").length, 1);
      assert.equal(page.call("highlightNode", page.find("Silent", snapshotId).id, snapshotId).code, "node-without-dom");
    });

    test("counts mounted components by exact name", () => {
      assert.equal(page.call("countComponents", "Item"), 6);
      assert.equal(page.call("countComponents", "Ite"), 0);
    });
  });

  describe(`outline on React ${reactMajor}`, () => {
    let page;
    before(async () => {
      page = await openFixture(reactMajor);
    });
    after(() => page.close());

    const outline = (options) => page.call("treeOutline", { preferredEngine: "auto", ...options });

    test("shows components only and collapses repeated siblings", () => {
      const { outline: text, collapsedCount, snapshotId, truncated } = outline();
      const lines = text.split("\n");
      assert.match(lines[0], /^App \[n\d+\]$/);
      assert.ok(lines.some((line) => /^ {4}Item key="1" \[n\d+\]$/.test(line.replace(/^ {2}/, ""))));
      assert.ok(lines.some((line) => line.trim() === "... 5 more Item"));
      assert.ok(!/\bbutton\b|\bul\b/.test(text));
      assert.equal(collapsedCount, 5);
      assert.equal(truncated, false);
      assert.ok(snapshotId);
    });

    test("ids in the outline resolve in its snapshot", () => {
      const { outline: text, snapshotId } = outline();
      const [, id] = text.match(/ItemList \[(n\d+)\]/);
      assert.equal(page.call("inspectNode", id, snapshotId).displayName, "ItemList");
    });

    test("can start at a node, limit depth, expand siblings, and include host elements", () => {
      const { outline: text, snapshotId } = outline();
      const [, rootNodeId] = text.match(/ItemList \[(n\d+)\]/);
      assert.equal(outline({ snapshotId, rootNodeId, expandSiblings: true }).outline.split("\n").length, 7);
      assert.match(outline({ snapshotId, rootNodeId, depth: 0 }).outline, /^ItemList \[n\d+\] \(\+6 nested\)$/);
      assert.match(outline({ snapshotId, rootNodeId, includeHost: true }).outline, /\n {2}section \[/);
      assert.equal(outline({ snapshotId, rootNodeId: "n99999" }).code, "node-not-found");
    });

    test("stops at the line budget and says so", () => {
      const result = outline({ maxNodes: 2 });
      assert.equal(result.truncated, true);
      assert.equal(result.outline.split("\n").length, 2);
      assert.match(result.runtimeWarnings[0], /--root/);
    });
  });
}

describe("pages without usable React data", () => {
  test("a page without React fails with a code instead of an empty result", () => {
    const page = createPage();
    assert.equal(page.call("treeOutline", {}).code, "not-react-app");
    assert.equal(page.call("inspectNode", "n1").code, "not-react-app");
    assert.equal(page.call("doctor", "auto").status, "failed");
    assert.deepEqual(page.call("describeTree"), { reactDetected: false, roots: [], nodeCount: 0 });
    page.close();
  });

  test("a production build still gives trees and rerender reasons, and admits what is missing", async () => {
    const page = await openFixture(19, { production: true });
    const doctor = page.call("doctor", "auto");
    assert.equal(doctor.status, "partial");
    assert.equal(doctor.sourceCapability.available, false);

    const summary = await page.profile(() => page.click("#legacy"));
    assert.equal(summary.measurementMode, "structural-only");
    assert.equal(summary.renderedComponentCount, 1);
    page.close();
  });
});
