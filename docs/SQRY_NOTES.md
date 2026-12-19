# Sqry: verified behaviour and limitations

Everything below was checked against **sqry 33.0.1** (the integration tests re-verify it). Nothing is assumed.

| Need | Sqry command used | Notes |
|---|---|---|
| Status | `sqry index --status --json .` | `{exists, file_count, symbol_count, languages, created_at, stale}`; **does not load the snapshot** (corruption undetected) |
| Validate index | `sqry search --json --exact --limit 1 <probe> .` | Loads the graph; fails on a corrupt snapshot |
| Build / rebuild | `sqry index [--force] [--threads N] .` | Index stored at `<root>/.sqry/` (location not configurable) |
| Refresh | `sqry update [--threads N] .` | **Re-parses all files** (no per-file incremental) |
| Repair | `sqry repair .` | |
| Symbols | `sqry search --json [--exact] --limit N <regex>` / `sqry query --json 'kind:K AND name~=/re/'` | `(?i)` works; regex must be anchored or have a ≥4-char literal (cost gate) |
| Callers/callees | `sqry graph direct-callers\|direct-callees --json <symbol>` | Accepts `Class::method`; JS uses `Class.method` for search results — extension tries both |
| Dependents/impact | `sqry impact --json <symbol>` | Ambiguity returns candidates; the engine retries with `--line` |
| Symbol body | `sqry explain --json <file> <symbol>` | code + callers/callees |
| File deps | `sqry graph deps --json ./<file>` + `query kind:import` | ES modules named by path; CommonJS modules all named `<module>` |
| Overview | `sqry overview --format json --top N .` | hubs, subsystems, languages |

## Exclusions
Sqry skips `node_modules .git dist build vendor .venv target .next` on its own; **`coverage` and `out` are not skipped**. It honours `.gitignore` and `.ignore`, but **not** `.sqryignore` (verified). The extension writes a delimited block to `.git/info/exclude` (never committed) or `.ignore` for non-git folders.

## Known limitations (handled)
* No per-file incremental indexing → coalesced/throttled full `update`.
* Index location fixed to `<repo>/.sqry` → the "index location" setting is informational only.
* JS/CJS: no `class` node is emitted (only methods and a line‑0 export node) → `find_definition` falls back to targeted text search and says so (`source: "filesystem"`).
* `search` output has no visibility metadata → candidates are confirmed against the source line (declaration pattern).
* No dedicated "references" command → composed from callers + impact + name matches.
* Patterns shorter than 4 literal characters are rejected by Sqry's cost gate → filesystem fallback.
