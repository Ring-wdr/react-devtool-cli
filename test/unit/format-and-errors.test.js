import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { CliError, normalizeError, UsageError } from "../../src/errors.js";
import { formatOutput } from "../../src/format.js";
import { describeCommands, formatHelp } from "../../src/help.js";
import { COMMANDS } from "../../src/commands.js";

describe("formatOutput", () => {
  test("json round-trips", () => {
    const value = { ok: true, items: ["a", null] };
    assert.deepEqual(JSON.parse(formatOutput(value, "json")), value);
  });

  test("compact is one line and drops repeated metadata at the top level only", () => {
    const output = formatOutput({
      selectedEngine: "devtools",
      limitations: ["x"],
      runtimeWarnings: [],
      props: { limitations: "user data" },
    }, "compact");
    assert.equal(output, '{"props":{"limitations":"user data"}}\n');
    assert.equal(formatOutput([{ engine: "custom", id: "n1" }], "compact"), '[{"id":"n1"}]\n');
    assert.match(formatOutput({ runtimeWarnings: ["careful"] }, "compact"), /careful/);
  });

  test("text prints the outline with its snapshot id and warnings", () => {
    const output = formatOutput({
      snapshotId: "s1",
      componentCount: 1,
      nodeCount: 2,
      runtimeWarnings: ["cut"],
      outline: "App [n1]",
    }, "text");
    assert.equal(output, "# s1: 1 components, 2 nodes\n# cut\nApp [n1]\n");
  });

  test("yaml and pretty stay available", () => {
    assert.equal(formatOutput({ ok: true, items: ["a"], none: {} }, "yaml"), 'ok: true\nitems:\n  - "a"\nnone:\n  {}\n');
    assert.match(formatOutput({ ok: true }, "pretty"), /ok: true/);
    assert.throws(() => formatOutput({}, "xml"), { code: "unsupported-format" });
  });
});

describe("errors", () => {
  test("carry a recovery hint and distinct exit codes", () => {
    const error = new CliError("gone", { code: "snapshot-expired", details: { snapshotId: "s1" } });
    assert.deepEqual(Object.keys(error.toJSON()), ["code", "message", "hint", "details"]);
    assert.match(error.toJSON().hint, /tree outline/);
    assert.equal(error.exitCode, 1);
    assert.equal(new UsageError("bad").exitCode, 2);
    assert.equal(new CliError("lost", { code: "session-not-found" }).exitCode, 3);
  });

  test("foreign errors keep their code and stack", () => {
    const original = Object.assign(new Error("boom"), { code: "EACCES" });
    const normalized = normalizeError(original);
    assert.equal(normalized.code, "EACCES");
    assert.equal(normalized.stack, original.stack);
    assert.equal(normalizeError("text").code, "unexpected-error");
  });
});

describe("help", () => {
  test("lists every command and stays in step with the manifest", () => {
    const help = formatHelp();
    const manifest = describeCommands();
    assert.equal(manifest.commands.length, COMMANDS.length);
    for (const { command } of manifest.commands) {
      assert.ok(help.includes(`  ${command}`), command);
    }
    assert.doesNotThrow(() => JSON.stringify(manifest));
  });
});
