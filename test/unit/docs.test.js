import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { parseCommand } from "../../src/cli.js";

const rootDir = new URL("../../", import.meta.url);
const files = ["README.md", "AGENTS.md", "docs/index.md", "docs/workflows.md"];
for await (const file of fs.glob("skills/**/*.md", { cwd: fileURLToPath(rootDir) })) {
  files.push(file);
}

function splitShellWords(line) {
  return [...line.replace(/\s+#.*$/, "").matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)].map(([word]) => word.replace(/["']/g, ""));
}

// Agents copy these commands literally, so each one has to be accepted by the real parser.
describe("documented commands", () => {
  for (const file of files) {
    test(file, async () => {
      const text = (await fs.readFile(new URL(file.replaceAll("\\", "/"), rootDir), "utf8")).replaceAll("\r\n", "\n");
      const commands = [...text.matchAll(/```bash\n([\s\S]*?)```/g)]
        .flatMap(([, block]) => block.split("\n"))
        .map((line) => line.trim().match(/^(?:rdt|node bin\/rdt\.js) (.+)$/)?.[1])
        .filter((command) => command && !/^(?:mcp|commands|--help|--version)\b/.test(command));

      for (const command of commands) {
        assert.doesNotThrow(() => parseCommand(splitShellWords(command)), `rdt ${command}`);
      }
    });
  }
});
