import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(rootDir, "dist");
const distBinDir = path.join(distDir, "bin");

await fs.rm(distDir, { recursive: true, force: true });
await fs.mkdir(distBinDir, { recursive: true });

// The MCP SDK is only loaded by `rdt mcp`, so it stays in its own chunk and every other command starts fast.
await build({
  entryPoints: ["cli.js", "server.js"].map((file) => path.join(rootDir, "src", file)),
  outdir: distDir,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcemap: false,
  minify: true,
  legalComments: "none",
  external: ["playwright", "playwright-core"],
  chunkNames: "chunk-[hash]",
});

const binPath = path.join(distBinDir, "rdt.js");
await fs.writeFile(
  binPath,
  `#!/usr/bin/env node

import { main } from "../cli.js";

await main(process.argv.slice(2));
`,
  "utf8",
);
await fs.chmod(binPath, 0o755);
