import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { transform } from "esbuild";

import { SourceResolver, toProjectPath } from "../../src/source-map.js";

const SOURCE = `const label: string = "x";


export function View() {
  return <main>{label}</main>;
}
`;

async function compile(sourcemap) {
  const result = await transform(SOURCE, { loader: "tsx", jsx: "automatic", sourcemap, sourcefile: "View.tsx" });
  const lines = result.code.split("\n");
  const line = lines.findIndex((text) => text.includes('jsx("main"'));
  return {
    ...result,
    location: {
      origin: "debug-stack",
      fileName: "http://localhost:5173/src/View.tsx?t=1",
      functionName: "View",
      inLibrary: false,
      lineNumber: line + 1,
      columnNumber: lines[line].indexOf("jsx(") + 1,
    },
  };
}

describe("SourceResolver", () => {
  test("maps a served script back to the original line through an inline map", async () => {
    const { code, location } = await compile("inline");
    let requests = 0;
    const resolver = new SourceResolver(async () => {
      requests += 1;
      return code;
    });
    const resolved = await resolver.resolve(location);
    assert.equal(resolved.fileName, "src/View.tsx");
    assert.equal(resolved.lineNumber, 5);
    assert.equal(resolved.origin, "source-map");
    assert.equal(resolved.functionName, "View");
    assert.equal(resolved.generated.url, location.fileName);

    await resolver.resolve(location);
    assert.equal(requests, 1, "maps are cached");
    resolver.clear();
    await resolver.resolve(location);
    assert.equal(requests, 2, "a navigation invalidates them");
  });

  test("follows an external map file", async () => {
    const { code, map, location } = await compile("external");
    const files = {
      "http://localhost:5173/src/View.tsx?t=1": `${code}\n//# sourceMappingURL=View.tsx.map\n`,
      "http://localhost:5173/src/View.tsx.map": map,
    };
    const resolved = await new SourceResolver(async (url) => files[url] ?? null).resolve(location);
    assert.equal(resolved.lineNumber, 5);
  });

  test("falls back to the served position when no usable map exists", async () => {
    const { location } = await compile("inline");
    const responses = [async () => null, async () => "plain()", async () => { throw new Error("offline"); }, async () => "//# sourceMappingURL=data:application/json;base64,bm90IGpzb24="];
    for (const fetchText of responses) {
      const resolved = await new SourceResolver(fetchText).resolve(location);
      assert.equal(resolved.origin, "generated");
      assert.equal(resolved.fileName, "src/View.tsx");
      assert.equal(resolved.lineNumber, location.lineNumber);
    }
  });

  test("leaves locations from _debugSource and missing locations alone", async () => {
    const resolver = new SourceResolver(async () => assert.fail("must not fetch"));
    const legacy = { fileName: "/app/View.tsx", lineNumber: 5, origin: "debug-source" };
    assert.equal(await resolver.resolve(legacy), legacy);
    assert.equal(await resolver.resolve(null), null);
  });
});

test("toProjectPath understands dev server and bundler URLs", () => {
  const cases = {
    "http://localhost:5173/src/App.tsx?t=17": "src/App.tsx",
    "http://localhost:5173/@fs/home/me/lib/Button.tsx": "/home/me/lib/Button.tsx",
    "http://localhost:5173/src/My%20File.tsx": "src/My File.tsx",
    "webpack-internal:///(app-pages-browser)/./src/app/page.tsx": "src/app/page.tsx",
    "webpack://my-app/./src/App.jsx?abcd": "src/App.jsx",
    "file:///home/me/App.tsx": "/home/me/App.tsx",
  };
  for (const [url, expected] of Object.entries(cases)) {
    assert.equal(toProjectPath(url), expected);
  }
});
