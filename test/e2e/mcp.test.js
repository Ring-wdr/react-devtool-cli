import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { BIN_PATH, createCli, isAlive, startFixtureServer, waitUntil } from "../support/cli.js";

const CLIENTS = {
  "a client that initializes the old way": {},
  "a 2026-07-28 client": { versionNegotiation: { mode: { pin: "2026-07-28" } } },
};

describe("rdt mcp", () => {
  let cli;
  let server;
  before(async () => {
    [cli, server] = await Promise.all([createCli(), startFixtureServer()]);
  });
  after(async () => {
    await cli.cleanup();
    await server.close();
  });

  for (const [name, options] of Object.entries(CLIENTS)) {
    test(`drives a debugging loop for ${name}`, async () => {
      const client = new Client({ name: "rdt-test", version: "1.0.0" }, options);
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [BIN_PATH, "mcp"],
        cwd: cli.directory,
        env: cli.env,
      }));
      const call = async (tool, args = {}) => {
        const result = await client.callTool({ name: tool, arguments: args });
        return { isError: Boolean(result.isError), text: result.content[0].text };
      };
      const read = async (tool, args) => {
        const { isError, text } = await call(tool, args);
        assert.equal(isError, false, text);
        return JSON.parse(text);
      };

      let pid;
      try {
        assert.match(client.getInstructions(), /tree_outline/);
        const { tools } = await client.listTools();
        const byName = new Map(tools.map((tool) => [tool.name, tool]));
        assert.ok(byName.has("profiler_report") && byName.has("session_open"));
        assert.equal(byName.get("tree_outline").annotations.readOnlyHint, true);
        assert.deepEqual(byName.get("session_open").inputSchema.required, ["url"]);
        assert.ok(JSON.stringify(tools).length < 25000, "tool definitions cost context on every request");

        const early = await call("tree_outline");
        assert.equal(early.isError, true);
        assert.equal(JSON.parse(early.text).error.code, "missing-session");

        await read("session_open", { url: server.url, session: "mcp" });
        [{ pid }] = (await read("session_list")).sessions;

        const outline = await call("tree_outline");
        assert.match(outline.text, /ActionRow \[n\d+\]/);

        const found = await read("node_search", { query: "Legacy" });
        const node = await read("node_inspect", { nodeId: found.items[0].id, snapshot: found.snapshotId });
        assert.deepEqual(node.state, { clicks: 0 });

        await read("profiler_start");
        await read("interact_click", { selector: "#count" });
        await read("profiler_stop");
        const report = await read("profiler_report");
        assert.ok(report.components.some((entry) => entry.displayName === "ActionRow" && entry.avoidableRenderCount === 1));

        const invalid = await call("node_inspect", { nodeId: "n99999" });
        assert.equal(invalid.isError, true);
        assert.equal(JSON.parse(invalid.text).error.code, "node-not-found");
        assert.equal(isAlive(pid), true);
      } finally {
        await client.close();
      }
      await waitUntil(() => !isAlive(pid), "the browser session to end with the client");
    });
  }
});
