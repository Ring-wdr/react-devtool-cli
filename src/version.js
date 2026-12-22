import { readFileSync } from "node:fs";

// Resolves from both src/ and dist/, which sit next to package.json.
export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
