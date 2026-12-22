# react-devtool-cli

`rdt` lets a coding agent (or a person in a terminal) inspect and profile a live React app. It opens the app in a real browser through Playwright and reads React's own component tree. It answers questions a screenshot or the DOM cannot:

- Which component is this, where is it defined, and what are its props, state, and hooks right now?
- Which components rendered after this click, why, and which of those renders were avoidable?
- Did my change actually reduce renders?

Project site: https://ring-wdr.github.io/react-devtool-cli/

## Quick start

Requires Node.js 22 or later and a development build of your app.

```bash
npm install -g react-devtool-cli
```

```bash
rdt session open --url http://localhost:3000
rdt tree outline --format text
```

```text
# snapshot-y5szyq-6: 323 components, 6788 nodes
App [n3]
  SlowSearchDemo [n24]
    ResultList [n45]
      ResultRow key="1" [n47]
      ... 319 more ResultRow
```

```bash
rdt node inspect n24 --format compact
rdt session close
```

If no browser is installed yet, `session open` fails with the exact command that installs the matching one. To use your own Chrome instead, add `--channel chrome`.

`--session <name>` is optional while exactly one session is running.

## Use it from an MCP client

`rdt mcp` serves the same commands as MCP tools over stdio. For Claude Code:

```bash
claude mcp add rdt -- npx -y react-devtool-cli mcp
```

For clients configured with JSON:

```json
{
  "mcpServers": {
    "rdt": { "command": "npx", "args": ["-y", "react-devtool-cli", "mcp"] }
  }
}
```

The server closes the browsers it opened when the client disconnects. Tools run against a real browser, so clicks and form input have real effects on the app they reach.

## Install the agent skill

If you want an AI coding agent to know how to operate the published `rdt` CLI, install the bundled `react-devtool-cli` skill with the method that matches your toolchain.

### Codex

Copy `skills/react-devtool-cli` into `$CODEX_HOME/skills` (`~/.codex/skills` by default), then restart Codex.

macOS/Linux:

```bash
git clone https://github.com/Ring-wdr/react-devtool-cli.git
mkdir -p ~/.codex/skills
cp -R react-devtool-cli/skills/react-devtool-cli ~/.codex/skills/react-devtool-cli
```

Windows PowerShell:

```powershell
git clone https://github.com/Ring-wdr/react-devtool-cli.git
New-Item -ItemType Directory -Force "$env:USERPROFILE/.codex/skills" | Out-Null
Copy-Item -Recurse -Force ".\\react-devtool-cli\\skills\\react-devtool-cli" "$env:USERPROFILE/.codex/skills/react-devtool-cli"
```

### Claude Code

Claude Code discovers skills from `~/.claude/skills/<skill-name>/SKILL.md` for personal skills and `.claude/skills/<skill-name>/SKILL.md` for project-scoped skills. Copy this repository's bundled skill directory into one of those locations:

```bash
git clone https://github.com/Ring-wdr/react-devtool-cli.git
mkdir -p ~/.claude/skills
cp -R react-devtool-cli/skills/react-devtool-cli ~/.claude/skills/react-devtool-cli
```

For project-only usage, copy it to `.claude/skills/react-devtool-cli` inside your repo instead.

### Gemini CLI

Gemini CLI has built-in skill management. Install directly from this repo:

```bash
gemini skills install https://github.com/Ring-wdr/react-devtool-cli.git --path skills/react-devtool-cli
```

If you already cloned this repository locally, you can also link the whole skills folder and let Gemini discover it:

```bash
gemini skills link /path/to/react-devtool-cli/skills --scope workspace
```

Reload discovered skills with `/skills reload` if the current session is already open.

### skills.sh

If you want one installer path that configures the skill for a supported agent automatically, use `skills.sh`:

```bash
npx skills add https://github.com/Ring-wdr/react-devtool-cli --skill react-devtool-cli
```

This is the easiest cross-tool path when you are using ecosystems such as Claude Code, Gemini CLI, Codex, or Antigravity.

If you are working on the repository itself rather than using the published CLI, install `skills/react-devtool-cli-repo` with the same tool-specific pattern.

## Commands

`rdt --help` lists every command, `rdt <resource> <command> --help` shows its options, and `rdt commands` prints all of it as JSON.

| Goal | Commands |
| --- | --- |
| Manage a browser | `session open`, `connect`, `attach`, `list`, `status`, `doctor`, `close [--all]` |
| Move around | `page goto`, `page reload`, `page logs` |
| Understand the tree | `tree outline`, `tree stats`, `tree get`, `node search`, `node inspect`, `source reveal` |
| Point at things | `node highlight`, `node pick` |
| Act | `interact click`, `type`, `press`, `wait` |
| Profile | `profiler start`, `stop`, `report`, `compare`, `export` |
| Drill into a commit | `profiler summary`, `commits`, `commit`, `ranked`, `flamegraph` |

### Inspect

Start with `tree outline`. It skips DOM elements and collapses repeated siblings, so it stays small on large apps. `tree get` returns every node and can reach megabytes.

- Every tree command returns a `snapshotId`. Pass it as `--snapshot` with the node ids from that response. Without it, commands use the latest snapshot.
- A node id stays the same while the component stays mounted. A remount or a page reload assigns new ids.
- `rdt` keeps the last 5 snapshots. Asking for an older one fails with `snapshot-expired`: collect a new outline and look the node up again.
- `node inspect` returns two locations. `source` is where the element was created, and `definedIn` is inside the component's own body, which is usually the file to edit. Both are mapped to the original file when the dev server provides source maps. Production builds have neither.

### Interact

```bash
rdt interact click --role button --name "Add to cart"
rdt interact type --target-text "Search" --text shoes
rdt interact wait --component ResultList
```

- Target with `--selector`, `--role` plus `--name`, or visible text (`--text` for click, `--target-text` for a form label).
- When several elements match, the first one is used. `--nth` picks another, and `--strict` fails instead.
- Actions confirm that input was sent, not that the app finished reacting. Follow up with `interact wait --component`, `--selector`, or `--text`; add `--state hidden` to wait for something to disappear.
- Clicks sent while the profiler is recording use DOM dispatch instead of the mouse. Override this with `--delivery playwright`.

### Find and verify avoidable renders

```bash
rdt profiler start
rdt interact click --selector "#count"
rdt profiler stop
rdt profiler report --format compact
rdt profiler export --output before.jsonl
```

`profiler report` lists the components React really ran, why they ran, and their render time. `avoidableRenderCount` counts renders whose props, state, hooks, and context had no new value. `referenceOnlyProps` names props that were recreated with the same content, which is what defeats `memo`.

After changing the code, repeat the same interaction and compare:

```bash
rdt page reload
rdt profiler start --profile-id after
rdt interact click --selector "#count"
rdt profiler stop
rdt profiler compare --left before.jsonl --right after
```

Profiles live in the page, so export the first one before reloading. Read the numbers with these limits in mind:

- Durations come from a development build. Compare them with each other, not with production.
- `parent-render` is assigned by elimination, when nothing of the component's own changed.
- Functions count as equal when their source text matches, even if they close over different values. Check that before wrapping a callback in `useCallback`.
- A recording keeps at most 200 commits.

## Errors and exit codes

Results go to stdout. Failures go to stderr as JSON, and `hint` says what to do next:

```json
{
  "error": {
    "code": "snapshot-expired",
    "message": "Snapshot \"snapshot-y5szyq-1\" is no longer available because newer snapshots replaced it. Collect a fresh snapshot and look the node up again.",
    "hint": "Run `rdt tree outline` or `rdt tree get` again, then repeat the lookup with the new snapshotId.",
    "details": null
  }
}
```

| Exit code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | The command ran and failed |
| 2 | Wrong usage, such as an unknown option or a missing value |
| 3 | Session problem: not found, not running, or already exists |

Set `RDT_DEBUG=1` to also print a stack trace.

## Output formats

- `json` is the default.
- `compact` is JSON on one line without the metadata that repeats in every response. Prefer it when a model reads the output.
- `text` is available for `tree outline`.
- `yaml` and `pretty` are for people. `profiler flamegraph` and `profiler export` do not support `yaml`.
- `profiler export` writes NDJSON (`.jsonl`), or gzip with `--compress`.

Payloads carry `observationLevel`, `limitations`, and `runtimeWarnings`. Read them literally: they say what a result does not prove.

## Browsers and transports

| Command | Use it when |
| --- | --- |
| `session open --url <url>` | `rdt` should launch the browser. This is the default. |
| `session connect --ws-endpoint <ws> --url <url>` | A Playwright browser server runs elsewhere. `rdt` opens its own page there. |
| `session connect --ws-endpoint <ws> --target-url <text>` | Another process shared its browser with Playwright's `browser.bind()`, and you want one of its pages. |
| `session attach --cdp-url <url> --target-url <text>` | Only Chromium's debugging port is available. |

- `session open` accepts `--browser`, `--channel`, `--device`, `--storage-state`, `--user-data-dir`, `--executable-path`, and `--headless=false`.
- `connect` and `attach` reload an existing page once so that `rdt` can observe React from the start.
- Closing a connected or attached session leaves the browser and its pages open.
- `rdt session doctor` reports what `rdt` can observe on the current page, including the detected React version and whether durations and source locations are available.

`rdt` uses the first Playwright it finds: `RDT_PLAYWRIGHT_PATH`, then `playwright` or `playwright-core` in the current project, then its own dependency, then a global install.

| Variable | Purpose |
| --- | --- |
| `RDT_HOME` | Directory for session files. Defaults to `.react-devtool-cli` in the current directory. |
| `RDT_EXECUTABLE_PATH` | Browser binary for `session open`. |
| `RDT_PLAYWRIGHT_PATH` | Playwright entry file to load. |
| `RDT_DEBUG` | Print stack traces for errors. |

## Upgrading from 0.2.1

These changes can affect scripts:

- Errors are JSON on stderr, with exit codes 1, 2, and 3.
- Unknown options and invalid values fail. They used to be ignored.
- Option values are passed on as typed. `--text 007` types `007`, and `--text ""` clears the field.
- Inspecting a missing node, stopping a profiler that is not running, and an unanswered `node pick` are errors. They used to return `null` or an empty result.
- `profiler compare` rejects damaged or unrelated files with `invalid-profile-file`. An unrelated JSON file used to compare as a profile without commits.
- `profiler compare` rejects profiles recorded by earlier versions with `outdated-profile`, because they do not say which components rendered. Record your baselines again.
- `session open` refuses a name that is already running. Pass `--replace` to take it over.
- Snapshot ids look like `snapshot-<load>-<n>`. Treat them as opaque.
- Profiler reasons cover components React really ran. Skipped components are no longer reported as changed.
- Interactions time out after 10 seconds unless `--timeout-ms` or the session's `--timeout` says otherwise.
- `RDT_PLAYWRIGHT_PATH` takes priority over a Playwright install in the project.

## Public Repository Expectations

- This project is maintained by a single maintainer.
- Issues, PRs, and releases are handled on a best-effort basis with no response SLA.
- Reproducible bug reports and narrowly scoped feature proposals are much more likely to be actioned than open-ended support requests.
- Before opening a PR or issue, read [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md).
- Maintainer operating principles for the public repo are documented in [docs/public-repo-strategy.md](./docs/public-repo-strategy.md).

## Skills in this repository

- CLI user skill: [skills/react-devtool-cli/SKILL.md](./skills/react-devtool-cli/SKILL.md)
- Repository maintenance skill: [skills/react-devtool-cli-repo/SKILL.md](./skills/react-devtool-cli-repo/SKILL.md)

The npm package contains the built files from `dist/` and this README. Skills, docs, and test fixtures are only in the repository.

## License

MIT. See [LICENSE](./LICENSE).
