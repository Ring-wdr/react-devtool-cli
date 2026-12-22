import fsPromises from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { gunzipSync, gzipSync } from "node:zlib";

import { CliError } from "./errors.js";

export async function writeProfilerExport(sessionName, exported, options) {
  const outputPath = options.output
    ? path.resolve(String(options.output))
    : path.resolve(process.cwd(), `${sessionName}-${exported.profileId}.jsonl${options.compress ? ".gz" : ""}`);

  const lines = [
    JSON.stringify({
      sessionId: sessionName,
      profileId: exported.profileId,
      recordType: "summary",
      summary: exported.summary || null,
      engine: exported.engine || exported.summary?.selectedEngine || null,
      enginePreference: exported.enginePreference || exported.summary?.enginePreference || null,
      selectedEngine: exported.selectedEngine || exported.summary?.selectedEngine || null,
      measurementSource: exported.measurementSource || exported.summary?.measurementSource || null,
    }),
    ...exported.events.map((event) => JSON.stringify({
      sessionId: sessionName,
      profileId: exported.profileId,
      recordType: "event",
      eventType: event.eventType,
      timestamp: event.timestamp,
      payload: event,
    })),
  ];

  const contents = `${lines.join("\n")}\n`;
  const compress = Boolean(options.compress) || outputPath.endsWith(".gz");

  if (compress) {
    await fsPromises.writeFile(outputPath, gzipSync(Buffer.from(contents, "utf8")));
  } else {
    await fsPromises.writeFile(outputPath, contents, "utf8");
  }

  return {
    outputPath,
    eventCount: exported.events.length,
    compressed: compress,
    summary: exported.summary,
  };
}

export async function parseProfilerExportFile(filePath) {
  const resolvedPath = path.resolve(filePath);
  let raw;
  try {
    raw = await fsPromises.readFile(resolvedPath);
  } catch (error) {
    throw new CliError(`Profile file could not be read: ${error.message}`, { code: "profile-file-unreadable" });
  }
  const invalidFile = (reason) => new CliError(`${resolvedPath} is not a profile exported by rdt: ${reason}`, {
    code: "invalid-profile-file",
  });
  const isGzip = raw[0] === 0x1f && raw[1] === 0x8b;
  let contents;
  try {
    contents = (isGzip ? gunzipSync(raw) : raw).toString("utf8");
  } catch (error) {
    throw invalidFile(`it could not be decompressed (${error.message}).`);
  }
  const events = [];
  let profileId = null;
  let summary = null;
  let exportedMeta = null;

  for (const line of contents.split("\n")) {
    if (!line.trim()) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw invalidFile("it contains a line that is not JSON.");
    }
    // Without this check an unrelated file would compare as a profile in which nothing rendered.
    if (!parsed?.profileId) {
      throw invalidFile("it contains a record without a profile id.");
    }
    profileId = profileId || parsed.profileId || null;
    if (parsed.recordType === "summary" || parsed.summary) {
      summary = parsed.summary || summary;
      exportedMeta = {
        engine: parsed.engine || parsed.selectedEngine || null,
        enginePreference: parsed.enginePreference || null,
        selectedEngine: parsed.selectedEngine || parsed.engine || null,
        measurementSource: parsed.measurementSource || null,
      };
      continue;
    }
    if (parsed.payload) {
      events.push(parsed.payload);
    }
  }

  if (!profileId) {
    throw invalidFile("it is empty.");
  }

  const fallbackSummary = buildProfilerArtifactSummary(profileId, events);
  const resolvedSummary = {
    ...fallbackSummary,
    ...(summary || {}),
  };
  if (exportedMeta) {
    resolvedSummary.engine = exportedMeta.engine || resolvedSummary.engine || null;
    resolvedSummary.enginePreference = exportedMeta.enginePreference || resolvedSummary.enginePreference || null;
    resolvedSummary.selectedEngine = exportedMeta.selectedEngine || resolvedSummary.selectedEngine || resolvedSummary.engine || null;
    resolvedSummary.measurementSource = exportedMeta.measurementSource || resolvedSummary.measurementSource || null;
  }

  return {
    source: "file",
    sourceRef: resolvedPath,
    profileId,
    events,
    summary: resolvedSummary,
  };
}

function getCommitEvents(events) {
  return (events || []).filter((event) => event?.eventType === "commit");
}

function addCount(target, key, amount = 1) {
  target[key] = (target[key] || 0) + amount;
}

const COMPONENT_TAGS = new Set([0, 1, 2, 11, 15]);

function getHotspotScore(commit, nodeId) {
  const metrics = commit.nodeMetricsById?.[nodeId] || {};
  if (typeof metrics.totalTime === "number") {
    return metrics.totalTime;
  }
  return commit.changedDescendantCounts?.[nodeId] || 0;
}

function aggregateProfilerEvents(events) {
  const reasonCounts = {};
  const propCounts = {};
  const hookCounts = {};
  const contextCounts = {};
  const hotspotScores = {};
  const renderCounts = {};

  for (const commit of getCommitEvents(events)) {
    for (const [reason, count] of Object.entries(commit.reasonCounts || {})) {
      addCount(reasonCounts, reason, count);
    }

    for (const nodeId of commit.changedNodeIds || []) {
      const analysis = commit.nodeAnalysisById?.[nodeId] || {};
      for (const key of analysis.changedPropKeys || []) {
        addCount(propCounts, key);
      }
      for (const index of analysis.changedHookIndexes || []) {
        addCount(hookCounts, String(index));
      }
      for (const name of analysis.changedContextNames || []) {
        addCount(contextCounts, name);
      }
    }

    for (const node of commit.treeSnapshot?.nodes || []) {
      const displayName = node.displayName || node.tagName || "Anonymous";
      addCount(hotspotScores, displayName, getHotspotScore(commit, node.id));
      if (COMPONENT_TAGS.has(node.tag) && commit.nodeAnalysisById?.[node.id]?.rendered) {
        addCount(renderCounts, displayName);
      }
    }
  }

  return {
    reasonCounts,
    renderCounts,
    renderedComponentCount: Object.values(renderCounts).reduce((sum, count) => sum + count, 0),
    renderDuration: getCommitEvents(events).reduce((sum, commit) => sum + (commit.renderDuration || 0), 0),
    topChangedProps: Object.entries(propCounts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([key, count]) => ({ key, count })),
    topChangedHooks: Object.entries(hookCounts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([index, count]) => ({ index: Number(index), count })),
    topChangedContexts: Object.entries(contextCounts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count })),
    topHotspots: Object.entries(hotspotScores).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([displayName, score]) => ({ displayName, score })),
  };
}

function buildProfilerArtifactSummary(profileId, events) {
  const commitEvents = getCommitEvents(events);
  const nodeCounts = commitEvents.map((event) => event.nodeCount || 0);
  const totalNodeCount = nodeCounts.reduce((sum, count) => sum + count, 0);
  const measurementModes = [...new Set(commitEvents.map((event) => event.measurementMode || "structural-only"))];
  const measurementMode = measurementModes.length === 1 ? (measurementModes[0] || "structural-only") : "mixed";

  return {
    profileId,
    commitCount: commitEvents.length,
    commitIds: commitEvents.map((event) => event.commitId),
    maxNodeCount: nodeCounts.length ? Math.max(...nodeCounts) : 0,
    minNodeCount: nodeCounts.length ? Math.min(...nodeCounts) : 0,
    averageNodeCount: nodeCounts.length ? totalNodeCount / nodeCounts.length : 0,
    measurementMode,
    measuresComponentDuration: measurementMode === "actual-duration" || measurementMode === "mixed",
  };
}

function diffTopItems(leftItems, rightItems, labelKey) {
  const leftMap = new Map((leftItems || []).map((item) => [item[labelKey], item.count ?? item.score ?? 0]));
  const rightMap = new Map((rightItems || []).map((item) => [item[labelKey], item.count ?? item.score ?? 0]));
  const labels = new Set([...leftMap.keys(), ...rightMap.keys()]);
  return [...labels]
    .map((label) => ({
      [labelKey]: label,
      left: leftMap.get(label) || 0,
      right: rightMap.get(label) || 0,
      delta: (rightMap.get(label) || 0) - (leftMap.get(label) || 0),
    }))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, 10);
}

function describeDelta(left, right) {
  return { left, right, delta: right - left };
}

// Versions before 0.3.0 did not record which components rendered. Counting that as zero renders would
// make every change look like a regression.
function assertRecordsRenders(profile) {
  if (getCommitEvents(profile.events).some((commit) => typeof commit.renderedComponentCount !== "number")) {
    throw new CliError(
      `Profile ${profile.sourceRef ?? profile.profileId} was recorded by a version of rdt before 0.3.0, which did not record which components rendered.`,
      { code: "outdated-profile" },
    );
  }
}

export function compareProfiles(left, right) {
  assertRecordsRenders(left);
  assertRecordsRenders(right);
  const leftAggregates = aggregateProfilerEvents(left.events);
  const rightAggregates = aggregateProfilerEvents(right.events);
  const leftSummary = left.summary || buildProfilerArtifactSummary(left.profileId, left.events);
  const rightSummary = right.summary || buildProfilerArtifactSummary(right.profileId, right.events);

  return {
    observationLevel: "inferred",
    limitations: [
      "profile comparison is derived from previously recorded profiler artifacts",
      "deltas are only meaningful when both profiles recorded the same interaction",
      "durations vary between runs; render counts are the more stable signal",
    ],
    runtimeWarnings: leftSummary.measurementMode === "structural-only" || rightSummary.measurementMode === "structural-only"
      ? ["At least one compared profile lacked duration metrics; hotspot deltas may reflect subtree breadth instead of time"]
      : [],
    left: {
      source: left.source,
      sourceRef: left.sourceRef,
      summary: leftSummary,
    },
    right: {
      source: right.source,
      sourceRef: right.sourceRef,
      summary: rightSummary,
    },
    leftEngine: leftSummary.selectedEngine || leftSummary.engine || null,
    rightEngine: rightSummary.selectedEngine || rightSummary.engine || null,
    renderedComponentCount: describeDelta(leftAggregates.renderedComponentCount, rightAggregates.renderedComponentCount),
    renderDuration: describeDelta(leftAggregates.renderDuration, rightAggregates.renderDuration),
    renderCountDeltas: diffTopItems(
      Object.entries(leftAggregates.renderCounts).map(([displayName, count]) => ({ displayName, count })),
      Object.entries(rightAggregates.renderCounts).map(([displayName, count]) => ({ displayName, count })),
      "displayName",
    ).filter((item) => item.delta !== 0),
    commitCountDelta: rightSummary.commitCount - leftSummary.commitCount,
    maxNodeCountDelta: rightSummary.maxNodeCount - leftSummary.maxNodeCount,
    averageNodeCountDelta: rightSummary.averageNodeCount - leftSummary.averageNodeCount,
    durationAvailability: {
      left: Boolean(leftSummary.measuresComponentDuration),
      right: Boolean(rightSummary.measuresComponentDuration),
    },
    topReasonDeltas: diffTopItems(
      Object.entries(leftAggregates.reasonCounts).map(([reason, count]) => ({ reason, count })),
      Object.entries(rightAggregates.reasonCounts).map(([reason, count]) => ({ reason, count })),
      "reason",
    ),
    topChangedPropDeltas: diffTopItems(leftAggregates.topChangedProps, rightAggregates.topChangedProps, "key"),
    topChangedHookDeltas: diffTopItems(
      leftAggregates.topChangedHooks.map((entry) => ({ ...entry, index: String(entry.index) })),
      rightAggregates.topChangedHooks.map((entry) => ({ ...entry, index: String(entry.index) })),
      "index",
    ),
    topChangedContextDeltas: diffTopItems(leftAggregates.topChangedContexts, rightAggregates.topChangedContexts, "name"),
    hotspotDeltas: diffTopItems(leftAggregates.topHotspots, rightAggregates.topHotspots, "displayName"),
  };
}
