# Architecture

`react-devtool-cli` is intentionally not a browser extension wrapper. It is a CLI runtime that owns browser automation, React tree capture, and profiler export as one command surface.

## Runtime shape

| Layer | Responsibility |
| --- | --- |
| Command registry (`src/commands.js`) | Define every command once: arguments, validation, help text, and what it runs |
| CLI and MCP server | Turn the registry into a command line (`src/cli.js`) and into MCP tools (`src/mcp.js`) |
| Session daemon (`src/session-server.js`) | Own the browser, the page's logs, source maps, and RPC between commands and the page |
| Runtime script (`src/runtime-script.js`) | Run inside the page: discover roots, collect snapshots, inspect nodes, and record commits |

The CLI, its help, `rdt commands`, and the MCP tool schemas all come from the registry, so they cannot disagree. The daemon listens on a random local port and accepts only requests that carry the session's secret, which is stored in a file readable by its owner.

## Session transports

| Transport | Meaning | Recommended use |
| --- | --- | --- |
| `open` | `rdt` launches the browser directly through Playwright | Default for local work |
| `connect` | `rdt` opens a page on a Playwright browser server, or joins a browser shared with `browser.bind()` | Best remote path |
| `attach` | `rdt` attaches through Chromium CDP | Compatibility fallback when Playwright protocol is unavailable |

## Engine selection

Keep `--engine auto`. The `custom` and `devtools` labels currently run the same collection and profiling code. They differ in the metadata they report and keep separate snapshot caches. `doctor` shows the label in use as `selectedEngine`.

## Snapshot semantics

Snapshot-scoped node identity is a deliberate design choice, not a temporary workaround.

- `tree outline`, `tree get`, and `tree stats` create a snapshot and return its `snapshotId`
- a node id follows one mounted component instance, so it survives updates but not a remount or a page reload
- a snapshot's contents are frozen when it is collected
- commands fail loudly when a requested snapshot has expired from the cache

An agent can therefore look at a node, act on the page, and still ask what the node looked like before.

## Inspect payload model

`node inspect` is closest to an inspected-element payload, but the CLI keeps it intentionally simpler than full DevTools frontend data.

- `ownerStack` is a lightweight owner chain
- `hooks` is a simplified serialized view of hook state, with hook names in development builds
- `context` is a serialized view of current context dependencies
- `source` is where the element was created, and `definedIn` is inside the component's own body
- `dom` is the first host descendant summary used for highlight and DOM-oriented follow-up

## Profiler model

The profiler records React commits. For each one it walks only the part of the tree React worked on and reads the flag React sets when it calls a component. The set of rendered components is therefore observed, not guessed.

- reasons come from comparing a fiber's props, state, hooks, and context with its previous version
- `parent-render` is assigned by elimination, when nothing of the component's own changed
- a render is avoidable when none of its inputs had a new value; functions are compared by source text
- `profiler report` aggregates by component name, and `profiler compare` shows the difference between two profiles
- durations need a development or profiling build
- exported profiles use NDJSON or `jsonl.gz`

## Source locations

React 18 and earlier attach a file and line to each element. React 19 replaced that with a stack trace that points at the code the browser received. The daemon downloads the script, follows its source map, and returns the original file and line. If there is no source map, the result has `origin: "generated"` and refers to the served file.

## Trust boundaries

Most structured responses expose the same three guardrails:

- `observationLevel`: what was directly observed
- `limitations`: what the payload does not prove
- `runtimeWarnings`: environmental or runtime conditions that can mislead follow-up analysis

The project is designed so agents can read those fields literally instead of inferring hidden guarantees.

## Documentation boundary

Public docs should explain the product, workflow, and architecture clearly. Maintainer handoff notes, raw validation logs, and internal investigation artifacts still belong in the repository, but they are not the public narrative for the GitHub Pages site.
