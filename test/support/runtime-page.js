import { JSDOM } from "jsdom";

import { createRuntimeScript } from "../../src/runtime-script.js";
import { buildFixture } from "./fixture.js";

const bundles = new Map();

function getBundle(reactMajor, production) {
  const key = `${reactMajor}:${production}`;
  if (!bundles.has(key)) {
    bundles.set(key, buildFixture(reactMajor, { production }));
  }
  return bundles.get(key);
}

export function createPage(html = '<!doctype html><div id="root"></div>') {
  const dom = new JSDOM(html, { url: "http://localhost/", runScripts: "outside-only", pretendToBeVisual: true });
  dom.window.eval(createRuntimeScript());

  const page = {
    window: dom.window,
    document: dom.window.document,
    // Results cross a JSON boundary in production, so tests read them the same way.
    call(method, ...args) {
      const result = dom.window.__RDT_CLI_RUNTIME__[method](...args);
      return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    },
    async waitFor(check, message = "condition") {
      const deadline = Date.now() + 5000;
      while (!check()) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${message}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    async settle() {
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    async click(selector) {
      page.document.querySelector(selector).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await page.settle();
    },
    async profile(action) {
      page.call("startProfiler", "test-profile", "auto");
      await action();
      return page.call("stopProfiler");
    },
    find(name, snapshotId) {
      const matches = page.call("searchNodes", name, snapshotId, "auto", true).items;
      return matches.find((node) => node.displayName === name) ?? null;
    },
    close() {
      dom.window.close();
    },
  };
  return page;
}

export async function openFixture(reactMajor, { production = false } = {}) {
  const bundle = await getBundle(reactMajor, production);
  const page = createPage();
  page.window.eval(`${bundle}\n//# sourceURL=http://localhost/assets/fixture.js`);
  await page.waitFor(() => page.document.querySelector("#probe")?.dataset.ready, "fixture to render");
  return page;
}
