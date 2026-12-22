import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseCommand } from "../../src/cli.js";
import { COMMANDS } from "../../src/commands.js";

const parse = (...argv) => parseCommand(argv);
const failure = (...argv) => {
  try {
    parse(...argv);
  } catch (error) {
    return error;
  }
  throw new Error(`Expected a failure for: ${argv.join(" ")}`);
};

describe("option values reach commands exactly as typed", () => {
  const typeText = (...value) => parse("interact", "type", "--selector", "input", ...value).input.text;

  for (const value of ["", "007", "true", "false", "-5", "12345678901234567890", "--not-an-option", "a=b"]) {
    test(`--text ${JSON.stringify(value)}`, () => {
      assert.equal(typeText("--text", value), value);
      assert.equal(typeText(`--text=${value}`), value);
    });
  }

  test("numeric session names stay strings", () => {
    assert.equal(parse("tree", "get", "--session", "001").input.session, "001");
  });
});

describe("option types", () => {
  test("booleans accept a bare flag, =value, and a separate true or false", () => {
    const headless = (...argv) => parse("session", "open", "--url", "http://x", ...argv).input.headless;
    assert.equal(headless(), undefined);
    assert.equal(headless("--headless"), true);
    assert.equal(headless("--headless=false"), false);
    assert.equal(headless("--headless", "false"), false);
    assert.equal(failure("session", "open", "--url", "http://x", "--headless=maybe").code, "invalid-option-value");
  });

  test("integers are validated", () => {
    assert.equal(parse("tree", "stats", "--top", "5").input.top, 5);
    assert.equal(parse("interact", "wait", "--ms", "0").input.ms, 0);
    for (const value of ["0", "-1", "1.5", "abc", ""]) {
      assert.equal(failure("tree", "stats", `--top=${value}`).code, "invalid-option-value", value);
    }
    assert.equal(failure("node", "search", "Row", "--limit", "0").code, "invalid-search-limit");
  });

  test("enums list the accepted values", () => {
    const error = failure("page", "logs", "--level", "fatal");
    assert.match(error.message, /error, warning, all/);
    assert.equal(error.exitCode, 2);
  });
});

describe("mistakes are reported instead of ignored", () => {
  test("unknown options suggest the closest one", () => {
    const error = failure("tree", "stats", "--tpo", "3");
    assert.equal(error.code, "unknown-option");
    assert.match(error.message, /Did you mean --top\?/);
    assert.ok(error.details.validOptions.includes("--session"));
  });

  test("options of other commands are unknown too", () => {
    assert.equal(failure("tree", "get", "--limit", "3").code, "unknown-option");
  });

  test("a value-taking option followed by another option is missing its value", () => {
    const error = failure("interact", "type", "--text", "--strict", "--selector", "input");
    assert.equal(error.code, "missing-option-value");
    assert.match(error.hint, /--text=--strict/);
    assert.equal(failure("tree", "get", "--session").code, "missing-option-value");
  });

  test("unknown commands and resources suggest valid ones", () => {
    assert.match(failure("tree", "outlin").message, /Did you mean "outline"\?/);
    assert.deepEqual(failure("tree").details.validCommands, ["outline", "get", "stats"]);
    assert.match(failure("profilr", "start").message, /Did you mean "profiler"\?/);
  });

  test("extra arguments are rejected", () => {
    assert.equal(failure("node", "inspect", "n1", "n2").code, "unexpected-argument");
  });

  test("required values have stable codes", () => {
    const codes = [
      [["session", "open"], "missing-url"],
      [["session", "connect"], "missing-ws-endpoint"],
      [["session", "attach"], "missing-cdp-url"],
      [["node", "inspect"], "missing-node-id"],
      [["node", "search"], "missing-query"],
      [["source", "reveal"], "missing-node-id"],
      [["interact", "type", "--selector", "a"], "missing-text"],
      [["interact", "press"], "missing-key"],
      [["profiler", "commit"], "missing-commit-id"],
      [["profiler", "compare", "--right", "b"], "missing-left-profile"],
      [["profiler", "compare", "--left", "a"], "missing-right-profile"],
    ];
    for (const [argv, code] of codes) {
      assert.equal(failure(...argv).code, code);
    }
  });

  test("formats are checked before anything runs", () => {
    assert.equal(failure("tree", "get", "--format", "xml").code, "unsupported-format");
    assert.equal(failure("tree", "get", "--format", "text").code, "unsupported-format");
    assert.equal(failure("profiler", "flamegraph", "commit-1", "--format", "yaml").code, "unsupported-format");
    assert.equal(parse("tree", "outline", "--format", "text").format, "text");
  });
});

describe("command lookup", () => {
  test("options may come first", () => {
    const { command, input } = parse("--session", "tree", "--structured", "node", "search", "App");
    assert.deepEqual(command.path, ["node", "search"]);
    assert.deepEqual(input, { session: "tree", structured: true, query: "App" });
  });

  test("doctor is an alias of session doctor", () => {
    assert.deepEqual(parse("doctor", "--session", "app").command.path, ["session", "doctor"]);
  });

  test("multi-word queries and -- are supported", () => {
    assert.equal(parse("node", "search", "Theme", "Provider").input.query, "Theme Provider");
    assert.equal(parse("node", "search", "--", "--weird").input.query, "--weird");
  });

  test("commit ids work as argument and as option", () => {
    assert.equal(parse("profiler", "ranked", "commit-2").input.commitId, "commit-2");
    assert.equal(parse("profiler", "ranked", "--commit", "commit-2").input.commitId, "commit-2");
  });
});

describe("command definitions", () => {
  test("every command documents itself", () => {
    const names = COMMANDS.map((command) => command.path.join(" "));
    assert.equal(new Set(names).size, names.length);
    for (const command of COMMANDS) {
      assert.ok(command.summary, command.path.join(" "));
      for (const entry of [...Object.values(command.options), ...(command.positionals ?? [])]) {
        assert.ok(entry.description, `${command.path.join(" ")} has an undocumented option`);
      }
    }
  });

  test("interaction targeting is validated before a session is contacted", async () => {
    const run = (...argv) => {
      const { command, input } = parse(...argv, "--session", "never-contacted");
      return command.run(input);
    };
    await assert.rejects(run("interact", "click"), { code: "missing-click-target" });
    await assert.rejects(run("interact", "click", "--selector", "a", "--text", "b"), { code: "conflicting-click-target" });
    await assert.rejects(run("interact", "click", "--selector", "a", "--strict", "--nth", "1"), { code: "invalid-click-targeting" });
    await assert.rejects(run("interact", "click", "--selector", "a", "--name", "Save"), { code: "invalid-click-targeting" });
    await assert.rejects(run("interact", "press", "--key", "Enter", "--strict"), { code: "missing-press-target" });
    await assert.rejects(run("interact", "wait"), { code: "missing-ms" });
    await assert.rejects(run("interact", "wait", "--ms", "1", "--text", "x"), { code: "conflicting-wait-condition" });
  });
});
