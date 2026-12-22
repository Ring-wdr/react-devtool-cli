import process from "node:process";

import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { validateInput } from "./cli.js";
import { COMMANDS } from "./commands.js";
import { normalizeError } from "./errors.js";
import { formatText, stripBoilerplate } from "./format.js";
import { closeSessionWithFallback } from "./session-control.js";
import { VERSION } from "./version.js";

const MAX_RESULT_LENGTH = 60000;

const INSTRUCTIONS = `rdt drives a real browser and reads React's own component tree from it.

Typical loop: session_open, tree_outline, node_search or node_inspect, then session_close.
To investigate renders: profiler_start, one interaction, profiler_stop, profiler_report.
To verify a fix: profiler_export before editing, then page_reload, repeat the same interaction, and profiler_compare.

How to read results:
- Node ids belong to a snapshot. Pass the snapshotId you got with the id. Reloading the page invalidates both.
- source is where an element was created; definedIn is inside the component's own body, which is usually the file to edit.
- profiler_report lists components React really ran. avoidableRenderCount counts renders whose inputs had no new value.
- Durations come from a development build. Compare them with each other, not with production.`;

function buildInputSchema(command) {
  const hidden = new Set(command.mcp.omit ?? []);
  const properties = {};
  const required = [];

  for (const positional of command.positionals ?? []) {
    properties[positional.name] = { type: "string", description: positional.description };
    required.push(positional.name);
  }
  for (const [name, spec] of Object.entries(command.options)) {
    if (hidden.has(name)) {
      continue;
    }
    properties[name] = {
      type: spec.type,
      // CLI flags read naturally in help output but not in a tool schema.
      description: spec.description.replace(/--([a-z]+(?:-[a-z]+)*)/g, (_, flag) => flag.replace(/-([a-z])/g, (__, char) => char.toUpperCase())),
      ...(spec.enum ? { enum: spec.enum } : {}),
      ...(spec.type === "integer" ? { minimum: spec.minimum ?? 0 } : {}),
    };
    if (spec.required) {
      required.push(name);
    }
  }
  return { type: "object", properties, required, additionalProperties: false };
}

function renderResult(command, result) {
  const text = command.mcp.format === "text" ? formatText(result) : JSON.stringify(stripBoilerplate(result));
  if (text.length <= MAX_RESULT_LENGTH) {
    return text;
  }
  return `${text.slice(0, MAX_RESULT_LENGTH)}\n[truncated: ${text.length - MAX_RESULT_LENGTH} more characters. Narrow the request with limit, depth, or root.]`;
}

export function createToolDefinitions(openedSessions = new Set()) {
  return COMMANDS.filter((command) => command.mcp).map((command) => ({
    name: command.mcp.name,
    config: {
      title: command.summary,
      description: [`${command.summary}.`, command.notes].filter(Boolean).join(" "),
      inputSchema: buildInputSchema(command),
      annotations: {
        readOnlyHint: Boolean(command.readOnly),
        // A click can delete data in the app, and closing or reloading discards live state and profiles.
        destructiveHint: !command.readOnly && !command.additive,
        // The browser can be on any site, and results contain whatever that site renders.
        openWorldHint: true,
      },
    },
    async handler(args) {
      try {
        const result = await command.run(validateInput(command, { ...command.mcp.defaults, ...args }));
        if (command.mcp.name === "session_open") {
          openedSessions.add(result.sessionName);
        }
        if (command.mcp.name === "session_close" && result.sessionName) {
          openedSessions.delete(result.sessionName);
        }
        return { content: [{ type: "text", text: renderResult(command, result) }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: normalizeError(error).toJSON() }) }],
          isError: true,
        };
      }
    },
  }));
}

export async function startMcpServer() {
  const openedSessions = new Set();
  const tools = createToolDefinitions(openedSessions);

  serveStdio(() => {
    const server = new McpServer({ name: "react-devtool-cli", version: VERSION }, { instructions: INSTRUCTIONS });
    for (const { name, config, handler } of tools) {
      server.registerTool(name, { ...config, inputSchema: fromJsonSchema(config.inputSchema) }, handler);
    }
    return server;
  }, {
    onerror: (error) => process.stderr.write(`${error.message}\n`),
  });

  // Browsers opened through this server have no other owner, so they go away with it.
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await Promise.allSettled([...openedSessions].map((name) => closeSessionWithFallback(name)));
    process.exit(0);
  };
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
