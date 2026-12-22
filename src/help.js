import { toKebabCase } from "./args.js";
import { COMMANDS } from "./commands.js";
import { OUTPUT_FORMATS } from "./format.js";
import { VERSION } from "./version.js";

function describeOption(name, spec) {
  const placeholder = spec.type === "boolean" ? "" : ` <${spec.enum ? spec.enum.join("|") : spec.type === "integer" ? "n" : "value"}>`;
  return `--${toKebabCase(name)}${placeholder}`;
}

function describePositionals(command) {
  return (command.positionals ?? []).map((entry) => (entry.required ? `<${entry.name}>` : `[${entry.name}]`));
}

function table(rows) {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, description]) => `  ${label.padEnd(width)}  ${description}`).join("\n");
}

export function formatCommandHelp(command) {
  const usage = ["rdt", ...command.path, ...describePositionals(command), "[options]"].join(" ");
  const arguments_ = (command.positionals ?? []).map((entry) => [`<${entry.name}>`, entry.description]);
  const options = Object.entries(command.options)
    .sort(([, left], [, right]) => Number(Boolean(right.required)) - Number(Boolean(left.required)))
    .map(([name, spec]) => [describeOption(name, spec), `${spec.required ? "Required. " : ""}${spec.description}`]);
  options.push([`--format <${(command.formats ?? OUTPUT_FORMATS).join("|")}>`, "Output format. Defaults to json."]);

  return [
    command.summary + ".",
    command.notes,
    `\nUsage: ${usage}`,
    arguments_.length ? `\nArguments:\n${table(arguments_)}` : null,
    `\nOptions:\n${table(options)}`,
  ].filter(Boolean).join("\n") + "\n";
}

export function formatHelp(resource) {
  const commands = COMMANDS.filter((command) => !resource || command.path[0] === resource);
  const rows = commands.map((command) => [[...command.path, ...describePositionals(command)].join(" "), command.summary]);
  if (resource) {
    return `Commands:\n${table(rows)}\n\nRun \`rdt ${resource} <command> --help\` for options.\n`;
  }

  return `react-devtool-cli ${VERSION}

Inspect and profile live React apps from the command line.

Typical loop:
  rdt session open --url http://localhost:3000
  rdt tree outline --format text
  rdt node inspect <nodeId> --snapshot <snapshotId>
  rdt profiler start
  rdt interact click --role button --name Save
  rdt profiler stop
  rdt profiler report
  rdt session close

Commands:
${table([
    ...rows,
    ["mcp", "Serve these commands to an MCP client over stdio"],
    ["commands", "Print every command and option as JSON"],
  ])}

Run \`rdt <resource> <command> --help\` for options.

Output:
  Results go to stdout as JSON. Use --format compact for a single line without repeated metadata.
  Failures go to stderr as {"error": {code, message, hint, details}}.
  Exit codes: 0 success, 1 failure, 2 wrong usage, 3 session problem.
`;
}

export function describeCommands() {
  return {
    version: VERSION,
    formats: OUTPUT_FORMATS,
    exitCodes: { success: 0, failure: 1, usage: 2, session: 3 },
    commands: COMMANDS.map((command) => ({
      command: command.path.join(" "),
      aliases: (command.aliases ?? []).map((alias) => alias.join(" ")),
      summary: command.summary,
      notes: command.notes ?? null,
      readOnly: Boolean(command.readOnly),
      arguments: (command.positionals ?? []).map(({ name, required, description }) => ({ name, required, description })),
      options: Object.entries(command.options).map(([name, spec]) => ({
        name: `--${toKebabCase(name)}`,
        type: spec.type,
        required: Boolean(spec.required),
        ...(spec.enum ? { enum: spec.enum } : {}),
        description: spec.description,
      })),
      mcpTool: command.mcp?.name ?? null,
    })),
  };
}
