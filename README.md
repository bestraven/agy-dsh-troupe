# AGY-DSH Troupe

English | [简体中文](README.zh-CN.md)

**AGY-DSH Troupe** is an Antigravity-native multi-model engineering plugin that bundles two tightly integrated capabilities into a single, ready-to-use package:

1. **DSH ACP Side-Pane Workbench (MCP App)**: Provides the `agy-dsh-troupe_dsh_acp` MCP server and an interactive side-pane UI for dispatching backend/frontend implementation tasks to `dsh acp` in isolated `git worktree`s, streaming live output, inspecting tool calls & token usage, and handing completed work back to Antigravity for review.
2. **`/agy-dsh-troupe` Engineering Workflow Skill**: Encodes a disciplined multi-model pipeline — Antigravity Lead planning, contract-first specs, isolated `dsh` implementation, two-stage script + read-only subagent review gates, physically isolated frontend worktrees, circuit breakers, and optional red-team audits.

## Architecture

```text
Antigravity (Lead / Planning / Review Orchestration)
 ├── research read-only subagents ──► Spec Audit / Code Review / Lightweight Red-Team
 └── agy-dsh-troupe_dsh_acp (MCP Server + Side-Pane UI)
      └── dsh acp ──► Isolated git worktrees (be / fe with backend/ hidden)
```

- **Strict separation of duties**: The main Antigravity conversation owns planning, API contracts, verification gates, and reviews without hand-writing business code; `dsh acp` executes implementation and self-tests inside isolated `git worktree`s.
- **Zero-polling token efficiency**: `dispatch_dsh_task` returns immediately (`waitSeconds: 0`). Watch progress in the side pane and click to hand back for review when done — no polling loops burning tokens.
- **Physical contract isolation**: Frontend worktrees use `git sparse-checkout` to physically hide `backend/`, ensuring frontend work is built strictly against the API contract.

## Side-Pane Preview

<p align="center">
  <img src="assets/preview.png" alt="DSH ACP Side-Pane Workbench Preview" width="460" />
</p>

## Prerequisites

- **Google Antigravity** desktop/IDE client
- **Node.js >= 20**
- **`dsh` CLI** installed and able to run `dsh acp` (auto-detected via `DSH_BIN`, `~/.local/bin/dsh`, `/opt/homebrew/bin/dsh`, `/usr/local/bin/dsh`, or `PATH`)
- **Git** (with `git worktree` and `git sparse-checkout` support)

## Installation

```bash
git clone https://github.com/bestraven/agy-dsh-troupe.git
cd agy-dsh-troupe
npm install
npm run build
npm run install-plugin
```

The installer script (`scripts/install.mjs`) automatically:
1. Copies the plugin manifest, built `dist/` artifacts, `skills/agy-dsh-troupe/SKILL.md`, and assets into `~/.gemini/config/plugins/agy-dsh-troupe/`.
2. Pins the absolute path of your current `node` binary in the installed `mcp_config.json` (preventing `ENOENT` issues under nvm/fnm/volta in GUI apps; pass `--portable-node` to keep `"command": "node"`).
3. Installs production runtime dependencies (`npm ci --omit=dev`) inside the installed plugin directory.

Uninstall:

```bash
node scripts/install.mjs --uninstall
```

> **Note**: If you previously installed the legacy standalone `dsh-acp-pane` plugin or `~/.agents/skills/agy-dsh-troupe`, disable or remove the older copies after enabling this plugin to avoid duplicate tool or skill registrations.

## Usage

Invoke directly in an Antigravity conversation:

- `/agy-dsh-troupe` — Run the full vertical-slice workflow (`Plan → Spec Audit → Backend & Review → Physically Isolated Frontend & Review → Delivery`).
- Or ask: `"Open the DSH ACP side-pane workbench"`.

### Environment Variables (Optional)

| Variable | Description |
| :--- | :--- |
| `DSH_BIN` | Explicit path to the `dsh` executable |
| `DSH_DEFAULT_MODEL` | Default `dsh` model JSON pair, e.g. `["provider","model-id"]` (defaults to your local `dsh` config when unset) |
| `DSH_PROMPT_IDLE_MS` | Idle watchdog timeout in ms for an active prompt with no output/updates (defaults to `900000` = 15 min; `0` disables) |

### Per-Repository Configuration (Optional)

On first run in a repository, `/agy-dsh-troupe` keeps your repository clean and guides you to store a private external configuration at `~/.gemini/antigravity/troupe/<repo-hash>/config.json` (`0700`/`0600` permissions, SHA-256 baseline verified) for backend/frontend models, reasoning `effort`, per-role `worktreeBootstrapCommands`, `postBeMergeCommands` contract sync, `precheckCommands`, `finalGateCommands`, and `landMode` (`"pr"` or `"local"`).

### Optional Companion: `project-memory`

If `~/.agents/skills/project-memory/scripts/memory.py` is installed on your machine, the workflow automatically recaps past slice decisions before starting and records new decisions, contract revisions, and review verdicts on wrap-up — using `<repo>/.agents/memory/memory.db` when `.gitignore`d, or `~/.gemini/antigravity/troupe/<repo-hash>/memory.db` otherwise so the target repository stays untracked-clean. If not installed, this step is skipped automatically.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for detailed release and workflow updates.

## Project Structure

```text
agy-dsh-troupe/
├── plugin.json                   # Antigravity plugin manifest
├── mcp_config.json               # MCP server configuration
├── package.json
├── assets/logo.svg               # Plugin icon
├── scripts/
│   ├── build.mjs                 # Bundles dist/app.html and dist/server.mjs
│   └── install.mjs               # Installs plugin to ~/.gemini/config/plugins/
├── src/
│   ├── acp-client.mjs            # dsh acp stdio client
│   ├── server.mjs                # MCP server & task/state manager
│   ├── ui.html                   # Side-pane HTML template
│   ├── ui.js                     # Side-pane interactive UI logic
│   └── markdown.js               # Markdown rendering helper
└── skills/
    └── agy-dsh-troupe/
        └── SKILL.md              # Multi-model workflow skill definition
```

## License

MIT
