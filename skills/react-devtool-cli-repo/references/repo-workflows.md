# Repo Workflows

## Test suites

| Command | Covers | Needs a browser |
| --- | --- | --- |
| `npm test` | `test/unit`: parsing, formats, errors, sessions, source maps, files, documented commands. `test/runtime`: the runtime script against real React 18 and 19 in jsdom | No |
| `npm run test:e2e` | `test/e2e`: the CLI, daemon, transports, and MCP server with Chromium | Yes |
| `npm run test:integration` | `scripts/run-integration-harness.mjs`: the CLI against `test-app/` on a real Vite dev server | Yes |

Put a new test in the first suite that can catch the bug. Logic in the runtime script belongs in `test/runtime`, because those tests run in milliseconds.

- The runtime and e2e suites share the app in `test/fixtures/app.jsx`. Add a small component there when you need a new case.
- Tests that read source line numbers find them by searching the fixture's text, so editing it is safe.
- Each e2e file has its own `RDT_HOME`. Files run in parallel; tests inside a file run in order.

If Playwright's Chromium is not installed, point the browser suites at another one:

```bash
RDT_EXECUTABLE_PATH=/path/to/chromium npm run test:e2e
```

To test the built package instead of the source:

```bash
npm run build
```

```bash
RDT_TEST_BIN=dist/bin/rdt.js npm run test:e2e
```

## Add a command

1. Add an entry to `COMMANDS` in `src/commands.js`. Parsing, help, `rdt commands`, and validation follow from it.
2. Set `readOnly` if it does not change the page or files, or `additive` if it cannot discard or overwrite anything. MCP clients treat every other command as potentially destructive. Set `mcp` only if an agent needs it in a normal loop, because every tool costs context in each request.
3. Handle the action in `src/session-server.js`, and in the runtime script if it reads React.
4. Test it, then document it in the README and in `skills/react-devtool-cli`. `test/unit/docs.test.js` checks that documented commands parse.

## Try it by hand

```bash
cd test-app
npm run dev -- --host 127.0.0.1 --port 4310
```

```bash
node bin/rdt.js session open --url http://127.0.0.1:4310 --session app
node bin/rdt.js tree outline --format text
node bin/rdt.js profiler start
node bin/rdt.js interact type --target-text "Filter inventory" --text a
node bin/rdt.js profiler stop
node bin/rdt.js profiler report --format compact
node bin/rdt.js session close
```

`test-app` contains an intentional bottleneck: typing in the filter re-renders every `ResultRow`.

## Package checks

```bash
npm run build
npm pack --dry-run
```

The package must contain only `dist/`, `README.md`, `LICENSE`, and `package.json`. Playwright is the only runtime dependency. The MCP SDK is bundled into its own chunk, which loads only for `rdt mcp`.
