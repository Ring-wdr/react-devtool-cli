import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isProcessAlive } from "../../src/session-control.js";
import { buildFixture } from "./fixture.js";

export { isProcessAlive as isAlive };

const rootDir = fileURLToPath(new URL("../..", import.meta.url));

// CI points RDT_TEST_BIN at the built package so the tests cover what gets published.
export const BIN_PATH = path.resolve(rootDir, process.env.RDT_TEST_BIN ?? "bin/rdt.js");

// Each test file gets its own session directory, so files can run in parallel without seeing each other.
export async function createCli() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rdt-e2e-"));
  const env = { ...process.env, RDT_HOME: path.join(directory, "home") };
  // Otherwise a globally exposed Playwright could replace the version this package pins.
  delete env.NODE_PATH;

  async function run(...argv) {
    const { code, stdout, stderr } = await new Promise((resolve) => {
      execFile(process.execPath, [BIN_PATH, ...argv], { cwd: directory, env, timeout: 60000, maxBuffer: 1 << 27 }, (error, out, err) => {
        resolve({ code: error ? error.code ?? "killed" : 0, stdout: out, stderr: err });
      });
    });
    return { code, stdout, stderr };
  }

  return {
    directory,
    env,
    run,
    async ok(...argv) {
      const result = await run(...argv);
      if (result.code !== 0) {
        throw new Error(`rdt ${argv.join(" ")} exited with ${result.code}\n${result.stderr}`);
      }
      return result.stdout.trimStart().match(/^[[{"]|^null/) ? JSON.parse(result.stdout) : result.stdout;
    },
    async fails(...argv) {
      const result = await run(...argv);
      if (result.code === 0) {
        throw new Error(`rdt ${argv.join(" ")} should have failed\n${result.stdout}`);
      }
      return { ...JSON.parse(result.stderr).error, exitCode: result.code, stdout: result.stdout };
    },
    async cleanup() {
      await run("session", "close", "--all");
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export async function startFixtureServer() {
  const scripts = {
    "/react19.js": await buildFixture(19, { sourcemap: "inline" }),
    "/react18.js": await buildFixture(18),
    "/broken.js": 'throw new Error("boot failure");',
  };
  const pageFor = (script) => `<!doctype html><title>Fixture</title><div id="root"></div>${script ? `<script src="${script}"></script>` : "plain"}`;
  const pages = { "/": "/react19.js", "/react18": "/react18.js", "/broken": "/broken.js", "/plain": null };

  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    if (pathname in scripts) {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end(scripts[pathname]);
    } else if (pathname in pages) {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(pageFor(pages[pathname]));
    } else {
      response.writeHead(204);
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function waitUntil(check, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
