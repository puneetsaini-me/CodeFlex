# Installation and configuration

## 1. Build, test, package

```bash
npm install
npm run build              # bundles src/ → dist/extension.js (esbuild)
npm run compile            # type-check only
npm test                   # unit tests
npm run test:integration   # real-Sqry tests (set SQRY_BIN if sqry is not on a standard path)
npm run package            # → cursor-local-ai-assistant-0.1.0.vsix
```

Integration tests locate sqry via `SQRY_BIN`, `/home/claude/bin/sqry` or `~/.local/bin/sqry`; without a binary they are skipped. Optional extras:

```bash
LAI_LIVE_INSTALL=1 npx vitest run test/unit/installer   # downloads the real Sqry release and verifies the checksum
SQRY_BIN=$(which sqry) npm run test:e2e                 # launches a real VS Code host (downloads VS Code once)
```

## 2. Install the extension in Cursor

```bash
cursor --install-extension cursor-local-ai-assistant-0.1.0.vsix
```
or Command Palette → **Extensions: Install from VSIX…**. Reload the window.

## 3. Sqry

The extension looks for sqry in this order: `localAI.sqry.path`, its own storage (`…/globalStorage/…/bin/sqry`), `PATH`, `~/.local/bin`, `~/.cargo/bin`, `/opt/homebrew/bin`, `/usr/local/bin`. Minimum supported version **19.0.0**; all behaviour was verified on **33.0.1**.

If it is missing you get a prompt. **Install Sqry** downloads the official release asset for your platform from `github.com/verivus-oss/sqry/releases`, verifies it against the release's `SHA256SUMS.txt`, and installs it into the extension's private storage (only the release files are requested; nothing about your code is sent). Manual alternatives:

```bash
curl -fsSL https://raw.githubusercontent.com/verivus-oss/sqry/main/scripts/install.sh | bash   # macOS / Linux
# Windows: download scripts/install.ps1 from the repo and run it
# From source: git clone https://github.com/verivus-oss/sqry && cargo install --path sqry/sqry-cli
```
Set `"localAI.sqry.autoInstall": "never"` if you never want the extension to offer a download.

Indexing is automatic. The index lives in `<repo>/.sqry/` (Sqry fixes this location), is added to `.git/info/exclude` so it is never committed, and is reused across sessions. **Local AI: Check Sqry Status** shows version, path, file/symbol counts and last update.

## 4. Ollama and Qwen3:4B

```bash
# install Ollama from https://ollama.com (or: brew install ollama / the Linux install script)
ollama serve                 # not needed if the Ollama desktop app is running
ollama pull qwen3:4b         # one-time download; or use "Local AI: Download Ollama Model"
ollama run qwen3:4b "hi"     # optional sanity check
```

The extension talks to `http://localhost:11434` by default. **Check Ollama Status** reports running / model installed. Change model with **Select Model** (lists installed models or downloads a new one). After the model is installed the whole workflow works with the network disconnected.

Memory tips for small machines: keep `localAI.model.contextSize` at 8192 (or 4096), keep `localAI.ollama.think` = `off`, and close other heavy apps. Qwen3:4B in Ollama needs roughly 3–4 GB RAM at 8k context.

## 5. Cloud providers (optional)

1. Turn **Local Mode** off (`localAI.localMode: false`) — the extension asks you to confirm when you pick a cloud provider.
2. **Local AI: Select Provider** → choose Gemini / Groq / OpenAI / Anthropic, then paste the API key (stored in SecretStorage; use *Set/Remove Cloud Provider API Key* later).
3. Set the model in settings or via **Select Model**: `localAI.gemini.model`, `localAI.groq.model`, `localAI.openai.model` (+ optional `localAI.openai.baseUrl` for OpenAI-compatible servers), `localAI.anthropic.model`. Model names change often — use whatever your account offers.

Cloud providers receive your prompt and the code snippets the assistant retrieves/reads for that request. Switch back to Ollama + Local Mode for full privacy.

## 6. Acceptance walk-through (run this on your machine)

1. Install the VSIX in Cursor; open a local git repo.
2. Status bar shows the model and "Indexing…" → "N files" (no terminal commands needed).
3. Sidebar chip shows *Ollama: connected*, model `qwen3:4b`.
4. Disconnect the network.
5. Ask "Explain the architecture of this repository." — the context card shows files retrieved via sqry.
6. Ask "Find where authentication is implemented."
7. Ask "Implement a new feature in the existing authentication flow." — review the plan, approve, watch edits and test runs, use **Review changes** / **Revert all**.

If step 7 stalls with a small model, see TROUBLESHOOTING → *Small-model tips*.
