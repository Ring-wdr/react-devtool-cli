---
name: react-devtool-cli-repo
description: Maintain and validate the `react-devtool-cli` repository. Use when working inside this repo to add or change commands or MCP tools, edit the injected runtime script, profiler, or session daemon, run or write tests, debug test failures, or check package contents. For operating an installed CLI, use `react-devtool-cli` instead.
---

# React Devtool CLI Repo

## Find your way

Confirm the repo root: `package.json` is named `react-devtool-cli`, and `bin/rdt.js` exists. Run `node bin/rdt.js`, not a globally installed `rdt`, so that you test this checkout.

| To change | Edit |
| --- | --- |
| A command, option, help text, or MCP tool | `src/commands.js`, the only definition of each command |
| Argument parsing | `src/args.js`, `src/cli.js` |
| Error advice | `HINTS` in `src/errors.js` |
| Tree, inspection, or profiler logic | `src/runtime-script.js`, which runs inside the page |
| Browser, logs, waiting, or navigation | `src/session-server.js` |
| Opening, closing, or finding sessions | `src/session-control.js`, `src/session-store.js` |
| Source locations | `src/source-map.js` and `getStackLocation` in the runtime script |
| Profile files and comparison | `src/profiler-artifacts.js` |

## Rules that are easy to break

- `runtimeBootstrap` in `src/runtime-script.js` is sent to the page as text. It cannot use imports or anything declared outside the function.
- The runtime reads React internals that differ between majors. Run the runtime tests, which cover React 18 and 19, after every change to it.
- Never return `null` for a failure. Throw a `CliError` with a stable `code`, and add a hint if the caller can recover.
- Results go to stdout and errors to stderr. Nothing else may be printed.
- Changing a payload field, error code, or default is a breaking change. Record it in the README's upgrade section.

## Verify

```bash
npm test
npm run test:e2e
npm run test:integration
```

Run `npm test` after each change; it takes a few seconds and needs no browser. Run the browser suites before you finish. See [references/repo-workflows.md](references/repo-workflows.md) for what each suite covers, how to point the tests at a browser, and packaging checks.

Read [references/runtime-semantics.md](references/runtime-semantics.md) before you rename a payload field or change what the profiler claims.
