# CLI Reference

`rdt <resource> <command> --help` is the authority on options, and `rdt commands` prints all of them as JSON. This page covers what help output does not explain.

## MCP setup

```bash
claude mcp add rdt -- npx -y react-devtool-cli mcp
```

Other clients run the command `npx -y react-devtool-cli mcp` over stdio. The server closes the browsers it opened when the client disconnects. It leaves sessions opened from the command line alone.

The MCP server offers the commands an agent needs for a normal loop. `connect`, `attach`, `tree get`, `node pick`, `node highlight`, and the extra profiler views are only on the command line.

## Sessions

```bash
rdt session open --url http://localhost:3000 --session shop
rdt session list
rdt session status --session shop
rdt session close --session shop
rdt session close --all
```

- `--session` is optional while exactly one session is running.
- Opening a name that is already running fails with `session-exists`. Reuse the session, or pass `--replace`.
- Session files live in `.react-devtool-cli` under the current directory. Run commands from the same directory, or set `RDT_HOME`.

Options worth knowing for `session open`:

| Option | Use |
| --- | --- |
| `--headless=false` | Show the browser, for example so that a person can use `node pick` |
| `--channel chrome` | Use installed Chrome instead of Playwright's Chromium |
| `--storage-state <file>` | Start signed in, from a saved Playwright storage state |
| `--device "iPhone 15"` | Emulate a device |
| `--timeout <ms>` | Limit for navigation, and the default for interactions |

### Browsers that rdt did not start

```bash
rdt session connect --ws-endpoint ws://127.0.0.1:3000/ --url http://localhost:3000
rdt session connect --ws-endpoint ws://127.0.0.1:3000/ --target-url localhost:3000
rdt session attach --cdp-url http://127.0.0.1:9222 --target-url localhost:3000
```

- Playwright browser servers isolate their clients, so `connect` needs `--url` to open its own page. `--target-url` works only for browsers shared with `browser.bind()`.
- An existing page is reloaded once so that `rdt` can observe React from the start. Unsaved state in that page is lost.
- Closing the session leaves the browser and the page open.

## Tree and nodes

```bash
rdt tree outline --root <nodeId> --depth 2 --format text
rdt tree outline --expand-siblings --max-nodes 400 --format text
rdt node search Row --snapshot <snapshotId> --structured --limit 5
rdt source reveal <nodeId> --structured
```

- `rdt` keeps the last 5 snapshots. Their contents are frozen, so an older snapshot shows how a node looked before an action.
- A node id follows one mounted instance. A remount or a page reload assigns a new id.
- `origin: "generated"` on a location means there was no source map, and the line refers to the served file.

## Interactions

```bash
rdt interact click --text "Add to cart" --nth 0
rdt interact type --target-text "Email" --text user@example.com
rdt interact press --key Enter --selector "input[name=q]"
rdt interact wait --text "Order placed" --timeout-ms 15000
rdt interact wait --selector .spinner --state hidden
```

- `--text` is what to type for `interact type`, and the visible text to find for `click` and `wait`.
- If a value starts with `--` and matches an option name, write it as `--text=--value`.
- While the profiler records, clicks use DOM dispatch. Pass `--delivery playwright` if the app depends on pointer events.

## Profiler views

| Command | Use |
| --- | --- |
| `profiler report` | What rendered, why, and what was avoidable, across the whole profile |
| `profiler commits` | One line per commit. Start with `primaryUpdateCommitId` |
| `profiler commit <commitId> --limit 30` | Every changed node in one commit |
| `profiler ranked <commitId>` | Slowest nodes in one commit |
| `profiler flamegraph <commitId>` | Nested render tree. Large; prefer `ranked` |
| `profiler compare` | Difference between two profile ids or exported files |

`rdt node inspect <nodeId> --commit <commitId>` shows a node as it was in that commit.

## What the results do not prove

- `observedReasons` come from comparing a component with its previous version. `inferredReasons` such as `parent-render` are assigned by elimination.
- `nodeCount` is the size of the tree, not the number of renders.
- `renderCount` counts a component instance once per commit, so StrictMode's second call in development does not double it.
- `limitations` and `runtimeWarnings` in each response are specific to it. Read them before drawing conclusions.
