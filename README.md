# Local AI Assistant for Cursor (Sqry + Ollama)

A local-first AI coding assistant extension for Cursor / VS Code.

**Install the extensions to Cursor or Vs Code:** [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=puneetsaini-me.cursor-local-ai-assistant) · [Open VSX](https://open-vsx.org/extension/puneetsaini-me/cursor-local-ai-assistant)

* **Code intelligence:** [Sqry](https://github.com/verivus-oss/sqry) (AST-based code index and graph) — managed entirely by the extension. You never start Sqry or run an indexing command.
* **Default model:** Ollama + `qwen3:4b-instruct-2507-q4_K_M` (Qwen3 4B, non-thinking), running on your machine.
* **Optional cloud providers:** OpenRouter, Google AI Studio (Gemini), Groq, OpenAI, Anthropic Claude — only when you select them *and* turn off Local Mode.
* **Agent:** retrieves the relevant code through Sqry, plans, edits files, runs tests, fixes failures, and summarises — with approvals, change review and revert.

> **Status:** see [What has and has not been verified](#what-has-and-has-not-been-verified). The Sqry integration, indexing lifecycle, tools, context pipeline, agent loop, provider adapters, local-mode enforcement and the production bundle are tested against the real Sqry binary or protocol-accurate mock servers. **Real Qwen3:4B behaviour and a real Cursor host run have not been exercised** (no model/VS Code download possible in the build environment) — steps to do that are below.

## Quick start

```bash
# 1. Prerequisites: Node.js >= 18, git, Ollama (https://ollama.com), internet once for installs
ollama pull qwen3:4b-instruct-2507-q4_K_M   # one-time model download (~2.5 GB)

# 2. Build, test, package
npm install
npm run build
npm test                        # unit tests (no external tools needed)
npm run test:integration        # needs a sqry binary: see docs/INSTALLATION.md (SQRY_BIN=/path/to/sqry)
npm run package                 # -> cursor-local-ai-assistant-0.1.0.vsix

# 3. Install in Cursor
cursor --install-extension cursor-local-ai-assistant-0.1.0.vsix
#   or: Command Palette → "Extensions: Install from VSIX…"
```

Open a repository. The extension will detect Sqry (offering a verified one-click install if it is missing), index the repo in the background, reuse the index next time, and keep it fresh. Open the **Local AI Assistant** icon in the activity bar and ask:

* "Explain the architecture of this repository."
* "Find where authentication is implemented."
* "Implement retry support in the HTTP client."

Disconnect from the internet any time after Sqry, Ollama and the model are installed — nothing else is needed.

## Commands

| Command | What it does |
|---|---|
| Local AI: Open Chat | Opens the sidebar chat |
| Local AI: Index Repository | Builds, or refreshes (`sqry update`), the index of a workspace folder |
| Local AI: Reindex Repository | Forces a full rebuild |
| Local AI: Check Sqry Status | Detects Sqry, shows version/path/index state, offers install |
| Local AI: Check Ollama Status | Running? model installed? offers download / troubleshooting |
| Local AI: Select Model / Select Provider / Connect Cloud Provider | Pick an Ollama model (or download one) / switch provider live / set OpenRouter, Groq, or Google AI Studio base URL, API key, and model ID |
| Local AI: Stop Agent | Cancels generation, tools and pending approvals |
| Local AI: Install Sqry, Download Ollama Model | Explicit, user-approved downloads |
| Local AI: Set / Remove Cloud Provider API Key | Stored in VS Code SecretStorage only |
| Local AI: Review Changes / Revert All Agent Changes | Diff original ↔ changed, or restore everything |
| Local AI: Export Diagnostic Logs, Open Settings | Support helpers |

## Configuration

All settings live under `localAI.*` (Settings UI → "Local AI Assistant"). The important ones:

| Setting | Default | Notes |
|---|---|---|
| `localAI.provider` | `ollama` | `ollama`, `gemini`, `groq`, `openrouter`, `openai`, `anthropic` — switching needs no restart |
| `localAI.localMode` | `true` | Blocks every cloud request and any non-loopback LLM endpoint |
| `localAI.allowedLocalHosts` | `[]` | Extra trusted hosts (e.g. a LAN GPU box) allowed in Local Mode |
| `localAI.ollama.endpoint` / `.model` | `http://localhost:11434` / `qwen3:4b-instruct-2507-q4_K_M` | The short tag `qwen3:4b` is a thinking-only build |
| `localAI.agent.strategy` | `auto` | `auto`, `guided`, `loop` — see below |
| `localAI.ollama.think` | `off` | Qwen3 thinking off = much faster on small machines |
| `localAI.model.contextSize` | `8192` | `num_ctx` sent to Ollama; raise only if you have the RAM |
| `localAI.context.maxTokens` | `3500` | Budget of the retrieved context package per request |
| `localAI.index.exclude` | node_modules, .git, dist, build, coverage, vendor, .venv, target | Managed block in `.git/info/exclude` (or `.ignore`) |
| `localAI.agent.*` | 14 iterations, 30 s tools, 180 s commands, plan approval on | Execution limits |

API keys are **never** settings: use "Set Cloud Provider API Key" (SecretStorage).

## Getting the most out of a 4B model

With a local model, a request to change code runs as a **guided pipeline** instead of a free tool loop. The extension does everything it can deterministically and gives the model one narrow job per call:

1. **Gather** — ranks files (Sqry, names, identifiers, imports) and builds outlines, so the model never has to go looking.
2. **Plan** — one JSON reply, constrained by schema. Paths are checked and steps ordered by dependency; you approve it.
3. **Edit one file per call** — small files are rewritten whole, large ones use SEARCH/REPLACE with whitespace-tolerant matching. Placeholders (`// ...`), dropped functions, duplicate definitions, cut-off and empty replies are rejected with a specific reason and retried. A file that still does not parse is restored.
4. **Verify and repair** — editor diagnostics, build and tests. Only *new* failures are fed back; a fix that makes things worse is undone.

Tips:
* One feature per message, naming the behaviour ("throw `RangeError` if the discount is outside 0–100"). Put names in backticks.
* Prefix `/code` to force an implementation, `/ask` to force a read-only answer.
* Keep tests in the project: they are the model's best feedback.
* Read the plan before approving. A wrong plan is the one thing the harness cannot repair.

**Measure instead of guessing.** `npm run eval -- --runs 3` runs your real model on small feature tasks graded by hidden tests. Compare `--model` tags or `--strategy guided` against `loop`, add your own tasks in `scripts/eval/tasks.ts`, and use `--verbose` to see every prompt and reply.

## How Local Mode works (and what it can't promise)

`LocalModeGuard` is the single choke point for every HTTP request *this extension* makes. With `localMode` on it rejects cloud-provider requests and non-loopback Ollama endpoints before any byte leaves the process, never falls back to a cloud provider when Ollama is down, and refuses to activate a cloud provider. Sqry runs locally as a child process; indexing, search, context building, file edits and tool execution are all local. The only network activity the extension can ever perform in Local Mode is **user-approved** downloads: the Sqry release binary from GitHub (checksum-verified) and the model pull performed by Ollama itself.

It **cannot** control Cursor's own telemetry/network behaviour, other extensions, or what a shell command the agent runs (with your approval) does on the network. Treat those separately.

## What has and has not been verified

| Area | How it was verified |
|---|---|
| Sqry detection, version check, **real install from GitHub with checksum** | Real binary (v33.0.1) + live download run |
| Auto-index on open, index reuse, interrupted-build and corrupted-index recovery, multi-folder, debounced/coalesced updates | Integration tests against real Sqry |
| Symbol/definition/callers/callees/references/explain/deps/overview | Real Sqry on fixture repos (incl. JS and TS) |
| Context pipeline (query understanding → retrieval → ranking → budget) | Unit + real-Sqry integration, your four example prompts |
| 18 agent tools: validation, sandboxing, timeouts, output limits, approvals, edits, patches, revert, real test runs | Unit/integration (real `node --test` runs) |
| Agent loop: plan → approve → edit → test → fix → summary, native and prompt-based tool calling, cancel, limits | Scripted mock LLM with real tools + real Sqry |
| Ollama / OpenAI / Groq / Anthropic / Gemini adapters (streaming, tool calls, errors) | Protocol-accurate **mock servers** — *not* the live services |
| Local Mode enforcement, no cloud fallback, secrets handling, log redaction | Unit tests |
| Extension activation, commands, view provider, webview protocol, manifest ↔ code consistency | VS Code API mock; production bundle smoke-tested in Node |
| Guided pipeline (planning, edits, rejected replies, repair, restore, CRLF) | Scripted small-model replies with real tools, `node --test` runs and real Sqry retrieval (`test/unit/guided.test.ts`) |
| **Real Qwen3:4B quality** (plan quality, edit success rate, speed) | **Not run** — measure with `npm run eval` |
| **Real Cursor/VS Code host** (`npm run test:e2e`), visual UI | **Not run** — harness provided |
| macOS/Windows Sqry install paths | Implemented from Sqry's installer scripts; **not run** |
| Live cloud APIs | **Not run** (no keys) |

To close the gaps on your machine: pull the model, `npm run eval`, `SQRY_BIN=$(which sqry) npm run test:e2e`, then walk through the acceptance workflow in docs/INSTALLATION.md. If Qwen3:4B struggles with tool calls, see *Small-model tips* in docs/TROUBLESHOOTING.md.

## Documentation

* `docs/INSTALLATION.md` — Sqry, Ollama, Qwen3:4B, cloud providers, offline use
* `docs/ARCHITECTURE.md` — design, data flow, security model
* `docs/SQRY_NOTES.md` — verified Sqry behaviour and limitations that shaped the design
* `docs/TROUBLESHOOTING.md`

## Project layout

```
src/extension.ts            composition root, commands
src/providers/              LLMProvider + Ollama/Gemini/Groq/OpenAI/Anthropic adapters, ProviderManager
src/sqry/                   SqryManager (facade), Installer, ProcessManager, Indexer, QueryEngine
src/indexing/               IndexLifecycleManager, FileWatcher, RepositoryManager, StateStore
src/context/                QueryAnalyzer, CodeRetriever, ContextRanker, ContextBuilder, TokenBudgetManager
src/agent/                  AgentExecutor, AgentPlanner, ToolRegistry, ToolExecutor, ToolCallParser, Prompts
src/tools/                  repository / navigation / file / terminal / testing tools + helpers
src/security/               LocalModeGuard, SecretManager, CommandApprovalManager
src/ui/                     ChatProvider (webview), StatusBar, SettingsManager, ChangeReview
media/                      webview assets (markdown renderer, chat UI)
test/{unit,integration,e2e}
```

## Contributing

`main` is protected: work on a `feature/*` or `bug/*` branch and open a pull request; the **CI Gate** check (build + unit + integration tests) must pass before merging. See `docs/CONTRIBUTING.md`.
