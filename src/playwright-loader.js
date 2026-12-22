import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { CliError } from "./errors.js";

const require = createRequire(import.meta.url);

function resolveFrom(packageName, directory) {
  try {
    return require.resolve(packageName, { paths: [directory] });
  } catch {
    return null;
  }
}

function resolveGlobalRoot() {
  const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["root", "-g"], {
    encoding: "utf8",
    windowsHide: true,
    shell: process.platform === "win32",
  });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

function readVersion(resolvedPath) {
  try {
    return require(path.join(path.dirname(resolvedPath), "package.json")).version ?? null;
  } catch {
    return null;
  }
}

function* listCandidates() {
  if (process.env.RDT_PLAYWRIGHT_PATH) {
    yield { source: "env-path", resolvedPath: path.resolve(process.env.RDT_PLAYWRIGHT_PATH) };
  }

  yield { source: "local-playwright", resolvedPath: resolveFrom("playwright", process.cwd()) };
  yield { source: "local-playwright-core", resolvedPath: resolveFrom("playwright-core", process.cwd()) };

  try {
    yield { source: "bundled-dependency", resolvedPath: require.resolve("playwright") };
  } catch {}

  // Asking npm for the global root starts a process, so it comes last.
  const globalRoot = resolveGlobalRoot();
  if (globalRoot) {
    yield { source: "global-playwright", resolvedPath: resolveFrom("playwright", globalRoot) };
    yield { source: "global-playwright-core", resolvedPath: resolveFrom("playwright-core", globalRoot) };
  }
}

export async function loadPlaywright() {
  for (const { source, resolvedPath } of listCandidates()) {
    if (!resolvedPath) {
      continue;
    }

    try {
      const loaded = await import(pathToFileURL(resolvedPath).href);
      const playwright = loaded.chromium ? loaded : loaded.default;
      if (playwright?.chromium) {
        return { playwright, source, resolvedPath, version: readVersion(resolvedPath) };
      }
    } catch (error) {
      if (source === "env-path") {
        throw new CliError(`RDT_PLAYWRIGHT_PATH could not be loaded: ${error.message}`, {
          code: "missing-playwright",
          details: { resolvedPath },
        });
      }
    }
  }

  throw new CliError("Playwright runtime was not found.", { code: "missing-playwright" });
}

export function checkExternalNodePlaywrightImport() {
  const scriptPath = path.join(os.tmpdir(), `rdt-playwright-check-${randomUUID()}.mjs`);
  const scriptContents = `import("playwright").then(() => {
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
}).catch((error) => {
  process.stderr.write(JSON.stringify({
    ok: false,
    code: error?.code || null,
    message: error?.message || String(error),
  }) + "\\n");
  process.exit(1);
});\n`;

  try {
    fs.writeFileSync(scriptPath, scriptContents, { encoding: "utf8", flag: "wx" });
    const result = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      windowsHide: true,
    });

    if (result.status === 0) {
      return { ok: true, status: "ok", mode: "tmp-script" };
    }

    let details = null;
    try {
      details = JSON.parse(result.stderr.trim().split("\n").pop() || "{}");
    } catch {}

    return {
      ok: false,
      status: details?.code === "ERR_MODULE_NOT_FOUND" ? "missing-package" : "resolution-mismatch",
      mode: "tmp-script",
      code: details?.code || null,
      message: details?.message || result.stderr.trim() || result.stdout.trim() || null,
    };
  } finally {
    fs.rmSync(scriptPath, { force: true });
  }
}
