---
layout: home

hero:
  name: react-devtool-cli
  text: Inspect live React apps without opening DevTools UI
  tagline: A CLI and MCP server that lets coding agents read React's component tree, explain renders, and check their own fixes.
  actions:
    - theme: brand
      text: Start with Workflows
      link: /workflows
    - theme: alt
      text: Read the Architecture
      link: /architecture

features:
  - title: Snapshot-aware tree inspection
    details: Start from a component outline small enough for a model's context, then inspect props, state, hooks, and source locations.
  - title: Playwright-managed sessions
    details: Open local browser sessions directly, connect to Playwright endpoints remotely, or attach to Chromium over CDP when compatibility matters more than fidelity.
  - title: Profiles that explain renders
    details: See which components React ran, why, and which renders were avoidable. Compare a profile from before a change with one from after it.
---

## Why this project exists

`react-devtool-cli` gives agents and engineers a structured command surface for investigating React applications from the terminal. It is built for workflows where opening the DevTools UI is either too manual, too hard to automate, or too indirect for repeatable debugging.

Unlike browser extensions or frontend-only DevTools flows, `rdt` owns the browser session through Playwright. That makes it useful for automated investigations, remote environments, and agent-driven debugging loops where commands need deterministic output and explicit trust boundaries.

## What you can do with it

- Open a browser session against a live app with `session open`, `session connect`, or `session attach`
- Read the component tree with `tree outline`, or every node with `tree get`
- Search, inspect, highlight, and source-map React nodes with explicit snapshot context
- Run built-in interactions before profiling, instead of stitching together ad hoc browser scripts
- Record a profile, read it with `profiler report`, and verify a fix with `profiler compare`
- Serve the same commands to MCP clients with `rdt mcp`

## Recommended first run

```bash
npm install -g react-devtool-cli
rdt session open --url http://localhost:3000
rdt tree outline --format text
rdt node inspect <nodeId> --snapshot <snapshotId>
```

That sequence captures the core model of the tool:

1. Open a browser session that `rdt` manages.
2. Collect an outline and keep the returned `snapshotId`.
3. Reuse that snapshot for follow-up inspection so node lookups stay deterministic.

## What makes it different

| Area | `react-devtool-cli` bias |
| --- | --- |
| Runtime host | Playwright-managed browser session |
| Primary interface | Structured CLI output and MCP tools for agents and engineers |
| Tree stability model | Snapshot-scoped node ids |
| Profiler output | Per-component render counts and reasons, with NDJSON export |
| Trust boundary | Explicit `observationLevel`, `limitations`, and `runtimeWarnings` fields |

## Where to go next

- Use [Workflows](/workflows) to get productive quickly.
- Use [Architecture](/architecture) to understand engine choice, snapshot semantics, and profiler interpretation limits.
