import process from "node:process";

import { coerceOption, findClosest, toKebabCase, tokenize } from "./args.js";
import { COMMANDS } from "./commands.js";
import { ensureUsage, normalizeError, UsageError } from "./errors.js";
import { formatOutput, OUTPUT_FORMATS } from "./format.js";
import { describeCommands, formatCommandHelp, formatHelp } from "./help.js";
import { VERSION } from "./version.js";

const GLOBAL_OPTIONS = {
  format: { type: "string", enum: OUTPUT_FORMATS, invalidCode: "unsupported-format" },
  help: { type: "boolean" },
  version: { type: "boolean" },
};

// Options may come before the command, so finding the command needs to know which flags take a value.
const ALL_OPTIONS = Object.assign({}, ...COMMANDS.map((command) => command.options), GLOBAL_OPTIONS);

function write(stream, text) {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

function findCommandWords(argv) {
  const words = [];
  for (let index = 0; index < argv.length && words.length < 2; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      words.push(token);
      continue;
    }
    const name = token.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (Object.hasOwn(ALL_OPTIONS, name) && ALL_OPTIONS[name].type !== "boolean") {
      index += 1;
    }
  }
  return words;
}

export function findCommand(words) {
  for (const command of COMMANDS) {
    for (const path of [command.path, ...(command.aliases ?? [])]) {
      if (path.every((word, index) => words[index] === word)) {
        return { command, path };
      }
    }
  }

  const [resource, name] = words;
  const siblings = COMMANDS.filter((command) => command.path[0] === resource).map((command) => command.path[1]);
  if (siblings.length) {
    const suggestion = name && findClosest(name, siblings);
    throw new UsageError(
      `${name ? `Unknown command: rdt ${resource} ${name}.` : `Missing command after "rdt ${resource}".`}${suggestion ? ` Did you mean "${suggestion}"?` : ""}`,
      { code: "unsupported-command", details: { validCommands: siblings } },
    );
  }

  const resources = [...new Set(COMMANDS.map((command) => command.path[0])), "doctor", "mcp", "commands"];
  const suggestion = findClosest(resource, resources);
  throw new UsageError(`Unknown resource: ${resource}.${suggestion ? ` Did you mean "${suggestion}"?` : ""}`, {
    code: "unsupported-resource",
    details: { validResources: resources },
  });
}

// Shared by the CLI and the MCP server: checks required values and formats against the command definition.
export function validateInput(command, rawInput) {
  const input = {};
  for (const [name, spec] of Object.entries(command.options)) {
    if (rawInput[name] !== undefined) {
      input[name] = coerceOption(name, spec, rawInput[name]);
    } else {
      ensureUsage(!spec.required, `Missing required option --${toKebabCase(name)} for \`rdt ${command.path.join(" ")}\`.`, {
        code: spec.missingCode ?? `missing-${toKebabCase(name)}`,
      });
    }
  }

  for (const positional of command.positionals ?? []) {
    const value = rawInput[positional.name];
    ensureUsage(value !== undefined && value !== "", `Missing <${positional.name}> for \`rdt ${command.path.join(" ")}\`.`, {
      code: positional.missingCode,
    });
    input[positional.name] = String(value);
  }
  return input;
}

export function parseCommand(argv) {
  const { command, path } = findCommand(findCommandWords(argv));
  const positionals = command.positionals ?? [];
  const optionSpecs = { ...command.options, ...GLOBAL_OPTIONS };
  for (const positional of positionals) {
    if (positional.option) {
      optionSpecs[positional.option] = { type: "string" };
    }
  }

  const { words, rawOptions } = tokenize(argv, optionSpecs);
  const values = words.slice(path.length);
  if (rawOptions.help) {
    return { command, help: true };
  }

  const rawInput = { ...rawOptions };
  for (const positional of positionals) {
    if (positional.variadic) {
      rawInput[positional.name] = values.splice(0).join(" ") || undefined;
    } else {
      rawInput[positional.name] = values.shift() ?? rawOptions[positional.option];
    }
  }
  ensureUsage(values.length === 0, `Unexpected argument: ${values[0]}`, {
    code: "unexpected-argument",
    details: { arguments: values },
  });

  const format = coerceOption("format", GLOBAL_OPTIONS.format, rawOptions.format ?? "json");
  ensureUsage(!command.formats || command.formats.includes(format), `--format ${format} is not available for \`rdt ${command.path.join(" ")}\`.`, {
    code: "unsupported-format",
    details: { validFormats: command.formats },
  });
  ensureUsage(format !== "text" || command.path.join(" ") === "tree outline", "--format text is only available for `rdt tree outline`.", {
    code: "unsupported-format",
  });

  return { command, input: validateInput(command, rawInput), format };
}

export async function runCli(argv) {
  const words = findCommandWords(argv);
  if (words.length === 0) {
    await write(process.stdout, argv.includes("--version") ? `${VERSION}\n` : formatHelp());
    return;
  }

  if (words[0] === "mcp") {
    const { startMcpServer } = await import("./mcp.js");
    await startMcpServer();
    return;
  }

  if (words[0] === "commands") {
    await write(process.stdout, formatOutput(describeCommands(), "json"));
    return;
  }

  const wantsHelp = argv.includes("--help");
  if (words[0] === "help" || (wantsHelp && words.length === 1 && words[0] !== "doctor")) {
    const resource = words[0] === "help" ? words[1] : words[0];
    await write(process.stdout, formatHelp(COMMANDS.some((command) => command.path[0] === resource) ? resource : undefined));
    return;
  }

  const { command, help, input, format } = parseCommand(argv);
  if (help) {
    await write(process.stdout, formatCommandHelp(command));
    return;
  }

  await write(process.stdout, formatOutput(await command.run(input), format));
}

export async function main(argv) {
  try {
    await runCli(argv);
  } catch (error) {
    const normalized = normalizeError(error);
    if (process.env.RDT_DEBUG) {
      process.stderr.write(`${normalized.stack}\n`);
    }
    process.stderr.write(`${JSON.stringify({ error: normalized.toJSON() }, null, 2)}\n`);
    process.exitCode = normalized.exitCode;
  }
}
