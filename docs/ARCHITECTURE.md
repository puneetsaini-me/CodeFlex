# Architecture

```
User ─▶ Webview chat (ui/) ─▶ AgentExecutor ─┬─▶ ContextBuilder ─▶ CodeRetriever ─▶ SqryManager ─▶ sqry CLI (child process)
                                             │        │                └─▶ filesystem search (fallback)
                                             │        └─ QueryAnalyzer · ContextRanker · TokenBudgetManager
                                             ├─▶ ProviderManager ─▶ Ollama | Gemini | Groq | OpenRouter | OpenAI | Anthropic
                                             │        └─ every request passes LocalModeGuard
                                             └─▶ ToolExecutor ─▶ 18 tools (validate → approve → run → bound output)
```

Everything except `src/extension.ts`, `src/config/VsCodeConfig.ts`, `src/indexing/VsCodeFileEventSource.ts` and `src/ui/*` is editor-independent TypeScript, which is why it can be tested with real Sqry and mock LLMs without a VS Code host.

## Sqry integration (`src/sqry`, `src/indexing`)

Sqry is a **command-based CLI** (no daemon). `SqryProcessManager` is therefore the process lifecycle manager: it resolves the binary, applies timeouts and cancellation, bounds output, maps sqry's JSON error envelope to typed errors, and kills children on deactivate.

`IndexLifecycleManager` (one state machine per workspace root, builds serialised across roots for RAM):

1. `checking` → record exclusions in `.git/info/exclude` (or `.ignore`)
2. interrupted-build marker present → forced rebuild
3. `index --status --json`; **then a probe query to prove the snapshot loads** (status alone reports a corrupt snapshot as existing — found by test)
4. missing → `indexing` (background, retries with backoff, then `repair` → forced rebuild); exists → **reuse**; sqry version changed → forced rebuild; stale → update
5. file events → debounce (2.5 s) → throttle (≥5 s apart) → coalesce → one `sqry update`; changes made *during* an update schedule exactly one more
6. `flush()` is called before queries so the agent sees its own edits

**Limitation:** `sqry update` re-parses every file (there is no per-file incremental mode), so "incremental" means *never rebuilding after each edit*, rather than partial re-indexing. Fast for typical repos (tens of ms for small ones); very large repos are bounded by the throttle.

## Context engineering (`src/context`)

Pipeline per request: **QueryAnalyzer** (intent, identifiers, files, domain-concept expansion) → **CodeRetriever** (exact definitions, concept search, callers/callees of the strongest hits, tests, config files; Sqry first, targeted text search fallback) → **ContextRanker** (scoring, overlap merge, per-file cap) → snippets read with line numbers → **token budget** (default 3500) → compact markdown package. The whole repository is never sent. Conversation history keeps only user request + final answer; old tool outputs are compacted first when the window fills.

## Agent (`src/agent`)

`explore → plan (code changes only) → approve → implement → verify → summarise`.

Two strategies run this flow. Providers marked `preferGuided` (Ollama) use the **guided pipeline** (`src/agent/guided`) for code changes: the harness gathers files, validates a schema-constrained plan, asks for one file per call, rejects bad replies with a reason, syntax-checks and restores, then verifies against a baseline and repairs. It needs no tool calling. Questions, debugging without a change request, cloud providers, and `localAI.agent.strategy: loop` use the **tool loop** below; it is also the fallback when no usable plan comes back.

* Read-only questions never get write tools. Change requests start in a **planning phase with read tools only**; the plan is shown and must be approved (`localAI.agent.requirePlanApproval`).
* Tool calling is **native when the model supports it** (Ollama `/api/show` capabilities), otherwise **prompt-based** (`<tool_call>` JSON). A forgiving parser (`ToolCallParser`) also catches calls emitted as text by models that have native support. Every call is schema-validated (with coercion of `"5"` → 5), invalid calls return structured errors the model can correct.
* Guards: duplicate-call short-circuit, failure-streak nudges, max 4 calls per turn, iteration limit with a final tool-free summary turn, cancellation everywhere.
* **Verification is enforced:** if files changed and tests/build were not run afterwards — or the last run failed — the loop pushes the model to verify/fix before it may finish.
* Small-context hardening: if tool schemas would take >30% of the window only a core tool set is offered.

## Tools (`src/tools`)

Repository: `list_files read_file search_files get_repository_structure`. Navigation: `search_symbols find_definition find_references find_callers find_callees get_file_dependencies get_symbol_context`. Development: `create_file edit_file apply_patch delete_file execute_terminal_command run_tests inspect_build_errors`.
Each has a JSON schema, validated arguments, structured JSON result, timeout and output bound. Navigation tools mark `source: sqry | filesystem` so the model (and you) know when a heuristic fallback was used.

## Security model

* **LocalModeGuard** — see README. Providers cannot bypass it (all HTTP goes through `BaseProvider.http`).
* **Secrets** only in SecretStorage; logs redact key patterns; prompt/response bodies are logged only if `localAI.logging.logPrompts` is on.
* **Path sandbox** — every path is resolved inside workspace roots (also via symlinks); `.git/` and `.sqry/` are write-protected.
* **Commands** — `CommandApprovalManager`: dangerous patterns are blocked outright; read-only/build/test commands run directly; everything else needs approval; deletes always need approval. Webview shows approval cards; if the view is closed a modal dialog is used.
* **Workspace trust** — untrusted workspaces: no indexing, no write/exec tools.
* **Change safety** — `ChangeTracker` snapshots originals before the first edit → *Review changes* (diff) and *Revert all*.
* **Webview** — strict CSP with nonce; all model/user text passes through an HTML-escaping renderer (tested against injection).
