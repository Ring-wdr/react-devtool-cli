# Workflows

Three loops cover most work with `rdt`: understand a screen, find avoidable renders, and check a fix.

## Install

```bash
npm install -g react-devtool-cli
```

`rdt` needs Node.js 22 or later and a development build of your app. If no browser is installed, `session open` fails with the exact command that installs the matching one.

To give an agent the same commands as MCP tools:

```bash
claude mcp add rdt -- npx -y react-devtool-cli mcp
```

## Understand a screen

```bash
rdt session open --url http://localhost:3000
rdt tree outline --format text
rdt node search SearchBox --format compact
rdt node inspect <nodeId> --snapshot <snapshotId> --format compact
rdt session close
```

1. `tree outline` shows components only and collapses repeated siblings. Expand a part of it with `--root <nodeId>`, `--depth`, or `--expand-siblings`.
2. `node inspect` shows props, state, hooks, context, and owners. `definedIn` points into the component's own body, which is usually the file to edit. `source` is where its parent created it.
3. Keep the `snapshotId` with the node ids you got from it.

If a command fails with `snapshot-expired`, or after a page reload, collect a new outline and look the node up again.

`--session <name>` is optional while exactly one session is running. With several, name them and pass the option.

## Act and wait

```bash
rdt interact click --role button --name "Open cart" --strict
rdt interact wait --component CartDrawer
rdt interact type --target-text "Coupon" --text SAVE10
rdt interact press --key Enter
rdt interact wait --component CartDrawer --state hidden
```

- An action confirms that input was sent. `interact wait` confirms that the app reacted.
- Waiting for a component works even when it renders nothing visible.
- When a wait times out, the error includes the latest page errors.

`rdt page logs` returns console messages and uncaught exceptions. Pass `nextSince` from one call as `--since` to the next to see only new entries.

## Find avoidable renders

```bash
rdt profiler start
rdt interact type --target-text "Search" --text a
rdt profiler stop
rdt profiler report --format compact
```

Read the report in this order:

1. `findings` names the most likely mistakes first. A memoized component whose props are recreated on every render comes before components nobody tried to memoize.
2. `components` lists what React really ran, with `reasons`, `changedProps`, and `selfTime`.
3. `referenceOnlyProps` names props that got a new object or function with the same content.

Then drill down only if you need to: `profiler commits`, `profiler commit <commitId> --limit 30`, `profiler ranked <commitId>`.

## Check a fix

```bash
rdt profiler export --output before.jsonl
# edit the code
rdt page reload
rdt profiler start --profile-id after
rdt interact type --target-text "Search" --text a
rdt profiler stop
rdt profiler compare --left before.jsonl --right after --format compact
```

`renderedComponentCount.delta` says whether fewer components rendered, and `renderCountDeltas` says which ones. Repeat exactly the same interaction, or the comparison means nothing.

Profiles live in the page and disappear on reload, so export the first one before editing.

## Pick the right session mode

| Command | Use it when |
| --- | --- |
| `rdt session open --url <url>` | `rdt` should launch the browser. This is the default. |
| `rdt session connect --ws-endpoint <ws> --url <url>` | A Playwright browser server runs elsewhere. `rdt` opens its own page there. |
| `rdt session connect --ws-endpoint <ws> --target-url <text>` | Another process shared its browser with Playwright's `browser.bind()`. |
| `rdt session attach --cdp-url <url> --target-url <text>` | Only Chromium's debugging port is available. |

The server and `rdt` must use the same Playwright minor version. If they differ, the error names both.

## When something looks wrong

| Symptom | Next step |
| --- | --- |
| `not-react-app` | `rdt page logs --level error` shows startup crashes. Slow apps may need `rdt interact wait --component <Name>` first. |
| Names look like `t` or `Xe` | The page is a production build. Open the development server instead. |
| `source` is `null` | Same cause. `rdt session doctor` explains it under `sourceCapability`. |
| `session-unreachable` | The browser or daemon died. Run `rdt session close`, then open a new one. |
| A name is taken | `rdt session list`, then reuse it or pass `--replace`. |

Every failure is JSON on stderr with a `hint`. Exit codes are 1 for a failed command, 2 for wrong usage, and 3 for a session problem.
