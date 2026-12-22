import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { gzipSync } from "node:zlib";

import { compareProfiles, parseProfilerExportFile, writeProfilerExport } from "../../src/profiler-artifacts.js";

let directory;
before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "rdt-profile-"));
});
after(() => fs.rm(directory, { recursive: true, force: true }));

function createProfile(profileId, renderedRows) {
  const nodes = [
    { id: "n1", tag: 0, displayName: "App" },
    ...Array.from({ length: 5 }, (_, index) => ({ id: `n${index + 2}`, tag: 0, displayName: "Row" })),
  ];
  const rendered = new Set(nodes.slice(0, renderedRows + 1).map((node) => node.id));
  return {
    profileId,
    engine: "devtools",
    enginePreference: "auto",
    selectedEngine: "devtools",
    measurementSource: "devtools-hook-profiler",
    summary: { profileId, commitCount: 1, maxNodeCount: 6, averageNodeCount: 6, measurementMode: "actual-duration", measuresComponentDuration: true },
    events: [{
      eventType: "commit",
      commitId: "commit-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      renderDuration: rendered.size,
      renderedComponentCount: rendered.size,
      nodeCount: 6,
      reasonCounts: { "props-changed": renderedRows },
      changedNodeIds: [...rendered],
      treeSnapshot: { nodes },
      nodeAnalysisById: Object.fromEntries(nodes.map((node) => [node.id, { rendered: rendered.has(node.id), changedPropKeys: ["onSelect"] }])),
      nodeMetricsById: Object.fromEntries(nodes.map((node) => [node.id, { totalTime: rendered.has(node.id) ? 1 : 0 }])),
    }],
  };
}

describe("profile files", () => {
  test("round-trip with and without compression, whatever the extension", async () => {
    const profile = createProfile("baseline", 5);
    for (const [name, compress, compressed] of [["a.jsonl", false, false], ["b.jsonl.gz", false, true], ["c.jsonl", true, true]]) {
      const output = path.join(directory, name);
      const written = await writeProfilerExport("app", profile, { output, compress });
      assert.deepEqual([written.outputPath, written.compressed, written.eventCount], [output, compressed, 1]);
      const parsed = await parseProfilerExportFile(output);
      assert.equal(parsed.profileId, "baseline");
      assert.equal(parsed.summary.selectedEngine, "devtools");
      assert.equal(parsed.summary.measurementSource, "devtools-hook-profiler");
      assert.deepEqual(parsed.events, profile.events);
    }
  });

  test("unreadable and foreign files have their own codes", async () => {
    await assert.rejects(parseProfilerExportFile(path.join(directory, "missing.jsonl")), { code: "profile-file-unreadable" });
    const foreign = path.join(directory, "notes.txt");
    await fs.writeFile(foreign, "hello");
    await assert.rejects(parseProfilerExportFile(foreign), { code: "invalid-profile-file" });
  });

  test("damaged and unrelated files never pass as a profile without renders", async () => {
    const compressed = gzipSync(JSON.stringify({ profileId: "p", recordType: "summary", summary: {} }));
    const corrupt = Buffer.from(compressed);
    corrupt[14] ^= 0xff;
    const files = {
      "truncated.jsonl.gz": compressed.subarray(0, 20),
      "corrupt.jsonl.gz": corrupt,
      "empty.jsonl": "",
      "package.json": JSON.stringify({ name: "app" }),
      "null.jsonl": "null\n",
    };
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(directory, name);
      await fs.writeFile(file, contents);
      await assert.rejects(parseProfilerExportFile(file), { code: "invalid-profile-file" }, name);
    }
  });
});

describe("compareProfiles", () => {
  test("shows whether a change reduced renders", () => {
    const result = compareProfiles(createProfile("before", 5), createProfile("after", 1));
    assert.deepEqual(result.renderedComponentCount, { left: 6, right: 2, delta: -4 });
    assert.deepEqual(result.renderDuration, { left: 6, right: 2, delta: -4 });
    assert.deepEqual(result.renderCountDeltas, [{ displayName: "Row", left: 5, right: 1, delta: -4 }]);
    assert.deepEqual(result.topReasonDeltas[0], { reason: "props-changed", left: 5, right: 1, delta: -4 });
  });

  test("rejects profiles from versions that did not record renders, on either side", async () => {
    const outdated = createProfile("old", 5);
    for (const commit of outdated.events) {
      delete commit.renderedComponentCount;
      delete commit.renderDuration;
      for (const analysis of Object.values(commit.nodeAnalysisById)) {
        delete analysis.rendered;
      }
    }
    const { outputPath } = await writeProfilerExport("app", outdated, { output: path.join(directory, "old.jsonl") });
    const file = await parseProfilerExportFile(outputPath);
    const current = createProfile("new", 1);

    assert.throws(() => compareProfiles(file, current), (error) => {
      assert.equal(error.code, "outdated-profile");
      assert.ok(error.message.includes(outputPath), "names the profile to record again");
      assert.match(error.hint, /Record/);
      return true;
    });
    assert.throws(() => compareProfiles(current, file), { code: "outdated-profile" });
    assert.throws(() => compareProfiles(file, file), { code: "outdated-profile" });
  });

  test("a recording without commits is a valid profile with no renders", () => {
    const idle = { ...createProfile("idle", 0), events: [] };
    assert.deepEqual(compareProfiles(createProfile("before", 5), idle).renderedComponentCount, { left: 6, right: 0, delta: -6 });
  });

  test("identical profiles have no deltas", () => {
    const profile = createProfile("same", 3);
    const result = compareProfiles(profile, profile);
    assert.equal(result.renderedComponentCount.delta, 0);
    assert.deepEqual(result.renderCountDeltas, []);
  });
});
