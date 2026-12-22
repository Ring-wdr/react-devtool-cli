import { SourceMap } from "node:module";

const MAX_SCRIPT_LENGTH = 20 * 1024 * 1024;

function isHttpUrl(value) {
  return /^https?:\/\//.test(value);
}

// Turns a script URL or source-map entry into the path a developer would open.
export function toProjectPath(value) {
  const bundlerPath = value.match(/^webpack(?:-internal)?:\/\/[^/]*\/(?:\([^)]*\)\/)?(?:\.\/)?(.+)$/);
  if (bundlerPath) {
    return bundlerPath[1].replace(/\?.*$/, "");
  }

  if (isHttpUrl(value)) {
    const pathname = decodeURIComponent(new URL(value).pathname);
    return pathname.startsWith("/@fs/") ? pathname.slice(4) : pathname.replace(/^\/+/, "");
  }

  return value.replace(/^file:\/\//, "").replace(/\?.*$/, "");
}

async function readSourceMap(scriptUrl, script, fetchText) {
  const reference = script.match(/\/\/[#@] ?sourceMappingURL=(\S+)\s*$/)?.[1]
    ?? [...script.matchAll(/^\/\/[#@] ?sourceMappingURL=(\S+)\s*$/gm)].at(-1)?.[1];
  if (!reference) {
    return null;
  }

  const inline = reference.match(/^data:[^,]*?(;base64)?,(.*)$/s);
  if (inline) {
    const text = inline[1] ? Buffer.from(inline[2], "base64").toString("utf8") : decodeURIComponent(inline[2]);
    return JSON.parse(text);
  }

  const mapUrl = new URL(reference, scriptUrl).href;
  const text = isHttpUrl(mapUrl) ? await fetchText(mapUrl) : null;
  return text ? JSON.parse(text) : null;
}

export class SourceResolver {
  constructor(fetchText) {
    this.fetchText = fetchText;
    this.maps = new Map();
  }

  clear() {
    this.maps.clear();
  }

  loadMap(scriptUrl) {
    if (!this.maps.has(scriptUrl)) {
      const loading = (async () => {
        const script = await this.fetchText(scriptUrl);
        if (!script || script.length > MAX_SCRIPT_LENGTH) {
          return null;
        }
        const payload = await readSourceMap(scriptUrl, script, this.fetchText);
        return payload ? { payload, map: new SourceMap(payload) } : null;
      })().catch(() => null);
      this.maps.set(scriptUrl, loading);
    }

    return this.maps.get(scriptUrl);
  }

  async resolve(location) {
    if (!location || location.origin !== "debug-stack") {
      return location ?? null;
    }

    const generated = {
      url: location.fileName,
      lineNumber: location.lineNumber,
      columnNumber: location.columnNumber,
    };
    const base = { functionName: location.functionName, inLibrary: location.inLibrary, generated };

    if (isHttpUrl(location.fileName)) {
      const loaded = await this.loadMap(location.fileName);
      const entry = loaded?.map.findEntry(location.lineNumber - 1, location.columnNumber - 1);
      if (entry?.originalSource) {
        const source = (loaded.payload.sourceRoot ?? "") + entry.originalSource;
        const resolved = /^[a-z-]+:\/\//.test(source) || source.startsWith("/")
          ? source
          : new URL(source, location.fileName).href;
        return {
          fileName: toProjectPath(resolved),
          lineNumber: entry.originalLine + 1,
          columnNumber: entry.originalColumn + 1,
          origin: "source-map",
          ...base,
        };
      }
    }

    // Without a source map the line belongs to the served script, which may differ from the file on disk.
    return {
      fileName: toProjectPath(location.fileName),
      lineNumber: location.lineNumber,
      columnNumber: location.columnNumber,
      origin: "generated",
      ...base,
    };
  }
}
