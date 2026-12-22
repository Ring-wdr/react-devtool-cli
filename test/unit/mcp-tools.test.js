import assert from "node:assert/strict";
import { test } from "node:test";

import { COMMANDS } from "../../src/commands.js";
import { createToolDefinitions } from "../../src/mcp.js";

// Clients use these hints to decide whether to ask a person first, so understating them is the dangerous mistake.
test("only tools that cannot lose anything are marked as non-destructive", () => {
  const safe = createToolDefinitions()
    .filter(({ config }) => !config.annotations.readOnlyHint && !config.annotations.destructiveHint)
    .map(({ name }) => name);
  assert.deepEqual(safe, ["profiler_stop"]);
});

test("read-only tools are never destructive, and every tool can reach outside content", () => {
  for (const { name, config } of createToolDefinitions()) {
    const { readOnlyHint, destructiveHint, openWorldHint } = config.annotations;
    assert.ok(!(readOnlyHint && destructiveHint), name);
    assert.equal(openWorldHint, true, name);
  }
  assert.ok(COMMANDS.every((command) => !(command.readOnly && command.additive)));
});
