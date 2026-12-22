# Runtime Semantics

## Summary

- `rdt` is a custom Playwright-native CLI runtime.
- `react-devtools-core` is a naming and concept reference, not a runtime dependency.

## Engine Selection

`custom` and `devtools` currently run the same collection and profiling code. They differ in the metadata they report, and they keep separate snapshot caches. `auto` selects `devtools` when React registered with the global hook and at least one root exists, and `custom` otherwise.

Do not claim that one engine measures more than the other. If the engines are ever merged or really split, change this section, `docs/architecture.md`, and the `--engine` option together.

## Concept Mapping

| `rdt` concept | Closest DevTools concept | Meaning |
| --- | --- | --- |
| Playwright-managed session | Runtime/backend host process | `rdt` owns browser and session lifecycle directly. |
| `__REACT_DEVTOOLS_GLOBAL_HOOK__` shim | DevTools global hook | Used for renderer and root discovery without adopting the frontend protocol. |
| `collectTree()` snapshot | Inspected tree payload | `rdt` serializes a CLI-friendly tree snapshot. Engine-specific. |
| `snapshotId` | No direct public equivalent | CLI-specific stability layer for follow-up commands. |
| Node id | Inspector element identity | Follows one mounted instance. Look it up in the snapshot it came from. |
| `node inspect` payload | Inspected element details | Snapshot-time serialized element details. |
| `node pick` | Element picker | Interactive browser-based component selection. |
| Profiler summary/export | Profiler commit data | Commit-oriented summaries and NDJSON export. |
| `interact` commands | No direct public equivalent | Playwright-backed deterministic interaction helpers. |
| `session doctor` | No direct public equivalent | CLI-specific readiness and trust-boundary report. |
| `session status` | No direct public equivalent | Current session state including transport, engine, and runtime info. |
| `session close` | No direct public equivalent | Graceful shutdown with force-kill fallback. |

## Interpretation Rules

- Read `observationLevel`, `limitations`, and `runtimeWarnings` literally.
- Treat `ownerStack` as a lightweight owner chain, not a full frame model.
- Treat `hooks` and `context` as simplified serialized views.
- `source` is where an element was created, and `definedIn` is inside the component's body. React 19 locations come from `_debugStack` through source maps, older ones from `_debugSource`. Production builds have neither.
- Which components rendered is observed from React's `PerformedWork` flag. The reasons are derived by comparing a fiber with its previous version, and `parent-render` is assigned by elimination.

## Snapshot Rules

- Persist the `snapshotId` that came with a node id, and pass both.
- Snapshot contents are frozen at collection. The last 5 are kept.
- Snapshot ids are opaque. They are unique across engines and page loads.
- If a requested snapshot expires, recollect the tree before further node lookup.
- Snapshots are engine-specific: a snapshot collected under the custom engine cannot be used with the devtools engine, and vice versa.

## Profiler Rules

- `measurementMode`, `measuresComponentDuration`, and `tracksChangedFibers` are capability flags that limit what can be claimed.
- `nodeCountMeaning` is `live-tree-size-at-commit`.
- `profiler start` accepts `--profile-id` to assign a custom identifier.
- `profiler compare` works with in-memory profile ids or exported `.jsonl` / `.jsonl.gz` files.
- Every commit carries `renderedComponentCount`. `profiler compare` uses its absence to recognize profiles from before 0.3.0 and rejects them with `outdated-profile`.
- `profiler export` writes NDJSON with optional gzip compression (`--compress`).
- `node inspect --commit <commitId>` reads the node as it was in that commit.
- React leaves old durations on fibers it skipped, and also times fibers it only visited. Both are reported as 0.
- A render is avoidable when props, state, hooks, and context had no new value. Functions are compared by source text, which can hide a changed closure.
- A recording keeps at most 200 commits and reports how many it dropped.
- Exported NDJSON includes engine metadata (`engine`, `enginePreference`, `selectedEngine`, `measurementSource`) in the summary record.
