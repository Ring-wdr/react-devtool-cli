---
name: react-devtool-cli
description: Inspect and profile a live React app with the `rdt` CLI or its MCP tools. Use when debugging React UI in a real browser, finding which component renders something and where it is defined, reading live props, state, or hooks, explaining why components re-render, finding avoidable renders, or verifying that a change reduced them. Also use for installing `react-devtool-cli`, setting up `rdt mcp`, or recovering from rdt errors.
---

# React Devtool CLI

`rdt` opens a React app in a real browser and reads React's own component tree. Use it when reading the source is not enough: to see live state, to learn why something rendered, or to prove that a fix worked.

To change the `rdt` source code itself, use the `react-devtool-cli-repo` skill instead.

## Before you start

- You need Node.js 22 or later, and the app's **development** server running. Production builds have no component names, source locations, or durations.
- Use `rdt`, or `npx react-devtool-cli` if it is not installed. If `rdt` MCP tools are available, use them: `rdt tree outline` is `tree_outline`, and so on.
- Close every session you open.

## Look at a screen

```bash
rdt session open --url http://localhost:3000
rdt tree outline --format text
rdt node inspect <nodeId> --snapshot <snapshotId> --format compact
rdt session close
```

- Start with `tree outline`. Do not start with `tree get`: it returns every DOM node and can be megabytes.
- `definedIn` is in the component's own body, so edit there. `source` is where its parent created it.
- To find a component by name, use `rdt node search <name> --format compact`.
- Pass `--format compact` whenever you read the JSON yourself.

## Reproduce something

```bash
rdt interact click --role button --name "Save" --strict
rdt interact wait --component Toast
rdt page logs --level error
```

An action confirms only that input was sent. Always follow it with `interact wait`, an inspection, or a log check before you claim that it worked.

## Explain and fix renders

```bash
rdt profiler start
rdt interact click --selector "#target"
rdt profiler stop
rdt profiler report --format compact
rdt profiler export --output before.jsonl
```

Record one interaction at a time. Edit the code, then prove the result with the same interaction:

```bash
rdt page reload
rdt profiler start --profile-id after
rdt interact click --selector "#target"
rdt profiler stop
rdt profiler compare --left before.jsonl --right after --format compact
```

- `avoidableRenderCount` counts renders whose inputs had no new value. Many avoidable renders with little `selfTime` may not be worth fixing.
- `referenceOnlyProps` on a memoized component means `memo` is being defeated. Stabilize those props where the parent creates them.
- Functions count as equal when their source text matches. Check whether a callback closes over changing values before you memoize it.
- Report `renderedComponentCount.delta` as evidence. Treat durations as relative, because this is a development build.

## When a command fails

Failures are JSON on stderr. Do what `hint` says before you try anything else.

| Exit code | Meaning | What to do |
| --- | --- | --- |
| 1 | The command ran and failed | Read `code` and `hint` |
| 2 | Wrong usage | Fix the command; `details` lists valid options |
| 3 | Session problem | `rdt session list`, then reuse, close, or reopen |

After a page reload or `snapshot-expired`, collect a new outline. Old node ids do not carry over.

Read [references/cli-workflows.md](references/cli-workflows.md) for remote browsers, session options, every profiler view, and what the results do not prove.
