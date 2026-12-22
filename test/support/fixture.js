import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const FIXTURE_PATH = fileURLToPath(new URL("../fixtures/app.jsx", import.meta.url));

// Bundles the fixture app against a specific React major so runtime tests cover each supported fiber layout.
export async function buildFixture(reactMajor = 19, options = {}) {
  const alias = reactMajor === 18 ? { react: "react-18", "react-dom": "react-dom-18" } : {};
  const result = await build({
    entryPoints: [FIXTURE_PATH],
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    jsxDev: options.production !== true,
    alias,
    define: { "process.env.NODE_ENV": JSON.stringify(options.production ? "production" : "development") },
    sourcemap: options.sourcemap ?? false,
    outdir: "/assets",
    // esbuild renames function expressions that shadow their variable; real dev servers do not.
    keepNames: true,
    logLevel: "silent",
  });
  return result.outputFiles.find((file) => file.path.endsWith(".js")).text;
}
