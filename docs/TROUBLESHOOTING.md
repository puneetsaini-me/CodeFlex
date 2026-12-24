# Troubleshooting

Run **Local AI: Export Diagnostic Logs** and open the **Local AI Assistant** output channel first; most problems are explained there.

## Ollama
| Symptom | Fix |
|---|---|
| "Ollama: not running" / `Cannot reach Ollama` | Start it: `ollama serve` (or launch the app). Check `localAI.ollama.endpoint`. Run **Check Ollama Status**. |
| "model … is not installed" | **Download Ollama Model**, or `ollama pull qwen3:4b-instruct-2507-q4_K_M`. |
| Endpoint blocked "not a local address" | Local Mode only allows loopback. For a LAN box add its hostname to `localAI.allowedLocalHosts`. |
| Long pauses, then empty or half-finished answers | You are probably on `qwen3:4b`, which is a thinking-only build. Use `qwen3:4b-instruct-2507-q4_K_M`. |
| Very slow / out of memory | Lower `localAI.model.contextSize` (4096), keep `localAI.ollama.think` = `off`, close other apps, use a smaller quantisation. |
| The extension never switches to a cloud provider by itself | By design. Local Mode and "no fallback" are strict. |

## Sqry and indexing
| Symptom | Fix |
|---|---|
| "Sqry: missing" | **Install Sqry** (checksum-verified GitHub download) or install manually (docs/INSTALLATION.md) and/or set `localAI.sqry.path`. |
| "older than the minimum supported 19.0.0" | Upgrade sqry. |
| Index state `error` | See the log; run **Reindex Repository** (forces rebuild; recovery via `sqry repair` is automatic first). |
| Symbols missing / stale | Edits are flushed before queries; for external changes run **Index Repository**. |
| Excluded folder still indexed | Sqry ignores `.sqryignore`; add the folder to `localAI.index.exclude` (managed block in `.git/info/exclude`). |
| Search "pattern is too broad" | Sqry needs ≥4 literal characters; the assistant falls back to text search automatically. |
| Workspace not trusted | Trust the workspace; indexing, edits and commands are disabled otherwise. |

## Agent quality with a 4B model
**Small-model tips**
* Ask for one concrete thing; mention symbols or files in backticks (`` `HttpClient` ``) so retrieval is exact.
* Keep plan approval on. Reject and rephrase if the plan misses a file or changes the wrong one.
* A step reported as **not changed** shows why. Rephrasing that part as its own request usually works.
* Answered instead of implementing? Start the message with `/code`.
* In the tool loop (questions, debugging), if tool calls are malformed the extension feeds the exact parse problem back to the model; if it still loops, raise `localAI.agent.maxIterations` modestly or switch the model (e.g. a larger Qwen3/Qwen2.5-Coder) via **Select Model**.
* `localAI.context.maxTokens` ↑ gives more code, but costs context window and speed.
* If you hit the step limit you get a summary of what was done and what remains.

## Safety
* **Revert everything:** *Local AI: Revert All Agent Changes*; **Review Changes** shows diffs.
* Commands that are not read-only/build/test always ask first; blocked patterns (e.g. `rm -rf /`) never run.

## Packaging / development
* `vsce` errors about `repository`: edit the placeholder in `package.json`.
* Integration tests skipped: set `SQRY_BIN`.
* Extension host Node < 20.3: supported (an `AbortSignal.any` polyfill is bundled).
