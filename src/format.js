import util from "node:util";

import { UsageError } from "./errors.js";

export const OUTPUT_FORMATS = ["json", "compact", "text", "yaml", "pretty"];

// Engine bookkeeping and standing caveats repeat on every payload. They matter once, not in every answer.
const BOILERPLATE_KEYS = new Set([
  "availableEngines",
  "devtoolsCapabilities",
  "engine",
  "engineFallback",
  "enginePreference",
  "engineReasons",
  "identityStableAcrossCommits",
  "inspectionSource",
  "limitations",
  "measurementSource",
  "observationLevel",
  "recommendedEngine",
  "safeConclusions",
  "selectedEngine",
  "snapshotModel",
  "snapshotScoped",
  "unsafeConclusions",
]);

export function stripBoilerplate(value) {
  if (Array.isArray(value)) {
    return value.map(stripBoilerplate);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => !BOILERPLATE_KEYS.has(key) && !(key === "runtimeWarnings" && item?.length === 0)),
  );
}

export function formatText(value) {
  if (typeof value?.outline !== "string") {
    throw new UsageError("--format text is only available for `rdt tree outline`.", { code: "unsupported-format" });
  }

  const header = `# ${value.snapshotId}: ${value.componentCount} components, ${value.nodeCount} nodes`;
  const warnings = (value.runtimeWarnings ?? []).map((warning) => `# ${warning}`);
  return `${[header, ...warnings, value.outline].join("\n")}\n`;
}

function escapeYamlString(value) {
  return JSON.stringify(value);
}

function formatYamlScalar(value) {
  if (value === null) {
    return "null";
  }

  if (typeof value === "string") {
    return escapeYamlString(value);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }

  return escapeYamlString(String(value));
}

function toYaml(value, indent = 0) {
  const prefix = " ".repeat(indent);

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${prefix}[]`;
    }

    return value
      .map((item) => {
        if (item !== null && typeof item === "object") {
          return `${prefix}-\n${toYaml(item, indent + 2)}`;
        }

        return `${prefix}- ${formatYamlScalar(item)}`;
      })
      .join("\n");
  }

  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return `${prefix}{}`;
    }

    return entries
      .map(([key, item]) => {
        if (item !== null && typeof item === "object") {
          return `${prefix}${key}:\n${toYaml(item, indent + 2)}`;
        }

        return `${prefix}${key}: ${formatYamlScalar(item)}`;
      })
      .join("\n");
  }

  return `${prefix}${formatYamlScalar(value)}`;
}

export function formatOutput(value, format = "json") {
  switch (format) {
    case "json":
      return `${JSON.stringify(value, null, 2)}\n`;
    case "compact":
      return `${JSON.stringify(stripBoilerplate(value))}\n`;
    case "text":
      return formatText(value);
    case "pretty":
      return `${util.inspect(value, {
        colors: false,
        depth: 8,
        compact: false,
        sorted: true,
      })}\n`;
    case "yaml":
      return `${toYaml(value)}\n`;
    default:
      throw new UsageError(`Unsupported format: ${format}`, { code: "unsupported-format" });
  }
}
