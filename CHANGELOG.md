# Changelog

All notable updates to **AGY-DSH Troupe** (`agy-dsh-troupe`) are documented in this file.

## 2026-12-12 — Plugin Runtime Alignment & `/agy-dsh-troupe` Skill Architecture Upgrade

### Plugin Runtime Upgrades (`src/server.mjs` & `src/acp-client.mjs`)

- **Tool Call Audit Completeness (`get_dsh_task`)**: Added `totalToolCallCount`, `toolCallsTruncated` (set when `MAX_TOOL_CALLS = 300` drops older entries), and clipped `rawInput` (up to 1024 chars, preserving audit-critical `command`/`cmd`/`script`/`file_path`/`path`/`cwd` keys on oversized payloads) so `rev-fe` can audit exact shell commands and detect truncation deterministically.
- **Role-Aware `autoApprove` Guardrail (`be` / `fe`)**: Added `shouldAutoApprove` callback in `DshAcpClient` and `evaluateRoleAutoApproveGuard` in `server.mjs`. Even when `autoApprove` is enabled, `be`/`fe` permission requests matching Git write subcommands (`add`/`commit`/`checkout`/`merge`/`rebase`/`reset`/`stash`/`push`/`worktree`/`config` writes, etc.), protected paths (`.agents/`, `.git/`, `~/.gemini/antigravity/troupe`), or paths outside `cwd` are blocked from auto-approval, recorded with `guardBlocked: true` + `guardReason`, and routed to manual user confirmation.
- **Animated Status-Bar Mascot (`src/ui.html`, `src/ui.js`, `assets/mascot/`)**: Replaced the bottom-left status glyph with an animated chibi whale-maid mascot across all 5 states (`running`, `queued`/permission-waiting, `completed`, `failed`/`cancelled`, and `idle`), rendered at `72×72px` using embedded `144×144` Retina transparent animated WebP sprites + per-state CSS motion with persistent DOM nodes so polling never resets animation playback. Added live UI screenshot at `assets/preview.png`.
- **Sleek Composer Redesign & Multi-Select Skills (`src/ui.html`, `src/ui.js`)**: Redesigned the bottom composer card with a softer `18px` rounded container, circular `+` trigger (removed duplicate toolbar role button), borderless `🛡 默认权限 / 完全权限 ⌄` selector (with matching Shield icons and updated popover hints), multi-select Skill support in both `+` settings chips (`#settingsSkillList`) and `/ Skill` checklist (`#skillMenuList` with `✓` states, `清空`, and `完成`), seamless borderless `Model  Effort ⌄` controls, slate-blue circular `↑` send button, and a centered footer row displaying folder `cwd` and context usage ring.

### Highlights (简体中文)

本次更新重构并强化了 `skills/agy-dsh-troupe/SKILL.md` 的核心协作契约与安全边界，确立 **「管理与干活彻底分离」** 原则：

1. **职责硬隔离（`agy` 管管理与 Git，`dsh` 纯编码）**
   - **`dsh-acp` 纯编码工人**：仅在分配的 `worktree` 内编写业务代码、测试及执行本端自测，**严禁执行任何 Git 写操作**（`add` / `commit` / `checkout` / `merge` / `rebase` / `reset` / `stash` / `push` / `update-index` / `git config --worktree`）、跨端全量门禁，或触碰 `.agents/` 与流水线配置。
   - **Antigravity Lead 统一收口 Git 与文件管理**：负责主目录保洁、`worktree` 建/清、环境初始化、静态越界核查、提交信息校验与精准 `git add`/`commit` 锁 SHA、`--no-ff` 合入及最终门禁。

2. **零污染仓库 & 仓外私有落盘（Fail-Closed 基线校验）**
   - 初始化与执行过程**不再向目标仓库写入**配置文件、`dispatch.md`、`review-*.md` 或 `.scratch/`，严禁擅改项目 `.md` 与已跟踪文件。
   - 流水线配置与过程产物统一存放于仓外私有目录 `~/.gemini/antigravity/troupe/<repo-hash>/`（目录 `0700`、文件 `0600`）：`config.json`、`slices/<slice-id>/dispatch.md`、`review-*.md`、`merge-msg.txt`，以及未入 `.gitignore` 时的 `memory.db`。
   - 对 `config.json`、`dispatch.md` 及主仓 `.git/hooks/` / `core.hooksPath` 建立 SHA-256 完整性基线，派发或执行任何命令前强制重算复核。

3. **独立集成 Worktree（`-int`）与可控交付模式（`landMode`）**
   - Lead 主对话始终驻留干净的 `main` 分支，通过 `git -C` 操控独立集成 worktree `<worktreeBaseDir>/<repo>-<slice-id>-int`（分支 `feat/<slice-id>`），避免项目 hooks/gate 误拦。
   - 支持 `landMode: "pr"`（合入 `origin/main` 对齐并重验迁移与全量门禁，保留 `-int` 至 PR 合并）与 `landMode: "local"`，并支持 `int.finalGateCommands` 与 `orphanCleanupCommands`（清理派生临时库等）。
   - 新增第 0 步沙箱权限预探与 `slice-id` 路径穿越校验（显式拒绝 `..`）。

4. **`be → fe` 契约同步闸门 & 诚实隔离声明**
   - 新增 `postBeMergeCommands`：在 `be` 合入 `-int` 后、创建视图隔离的 `-fe` worktree 之前自动执行契约导出/SDK 生成并精准提交变更。
   - 明确声明 `git sparse-checkout` 为工作区视图隔离（写越界 100% 确定性拦截），强防读隔离须依赖 OS 目录白名单沙箱；若 `get_dsh_task` 的 `toolCalls` 截断按 Fail-Closed 处理。
   - 完善 `fe` 发现契约缺漏时的回流闭环，规范 `-fe` 工作区 `git stash -u` / `merge` / `stash pop` 流程并二次断言排除目录不存在。

5. **受信任 Skill 双白名单与静态预审加固**
   - Skill 注入区分全局（`~/.agents/skills/*/SKILL.md` `realpath` 校验）与项目级（`allowedProjectSkills` 显式枚举，禁通配符、禁同名遮蔽、逐级 `!is_symlink()` 与 SHA-256 绑定）。
   - 预审前全量静态扫描（`status --porcelain=v1 -z --untracked-files=all`、追踪 mode `120000`/`160000` 与未跟踪 `lstat` 软链检查、`skip-worktree`/`assume-unchanged` 检查、测试跳过检测、`forbiddenWriteGlobs` 小写归一匹配）。
   - 命中 `[HIGH_RISK]` 路径暂停审批后才允许运行预审脚本；`commitCheckCommand` 统一经 stdin 校验多行提交消息与合并消息；按角色配置 `worktreeBootstrapCommands` 并严禁向 `-fe` 复制后端 `.env` 或密钥。

---

### Highlights (English)

Major workflow architecture and security hardening update for `skills/agy-dsh-troupe/SKILL.md`:

- **Strict separation of orchestration vs. coding**: `dsh-acp` acts strictly as a coding/self-test worker with **zero Git write operations**, while Antigravity Lead owns Git history, worktree lifecycle, bootstrap/precheck/final gates, and SHA-locked `--no-ff` merges.
- **Zero-pollution external state (`~/.gemini/antigravity/troupe/<repo-hash>/`)**: Stores `config.json`, `dispatch.md`, `review-*.md`, `merge-msg.txt`, and fallback `memory.db` outside the target repository (`0700`/`0600`), protected by SHA-256 integrity baselines and `.git/hooks/` / `core.hooksPath` verification.
- **Dedicated `-int` integration worktree & `landMode`**: Keeps the primary repo clean on `main`; adds sandbox permission pre-flight, `slice-id` traversal checks, `worktreeBootstrapCommands` per role, `postBeMergeCommands` contract-sync gate, `int.finalGateCommands`, and `orphanCleanupCommands`.
- **Hardened static precheck & trusted skill injection**: Adds dual skill whitelisting (global `realpath` + SHA-256-pinned `allowedProjectSkills`), untracked symlink `lstat` / `skip-worktree` / `forbiddenWriteGlobs` checks, `[HIGH_RISK]` approval pauses before running scripts, stdin `commitCheckCommand` validation, and explicit `git sparse-checkout` isolation boundaries.

## 2026-12-11 — Multi-Turn Session Grouping, Queueing & UI Model Picker

- **FIFO Prompt Queueing & Single-Session UX** (`4142124`, `d7192bf`): Grouped follow-up turns into a single session pill (`sessionGroupId` + `sessionTurns`), separated Stop (`■`) from Send/Queue (`↑`) so follow-up prompts sent while running queue in FIFO order with per-turn unqueue cancellation.
- **Model Picker & Security Hardening** (`805f922`, `18cf1c3`, `51b6222`): Added searchable model picker popover, fail-closed permission defaults (`allow_once`-only), strict UI CSP & Markdown sanitization, and Antigravity-style outline whale icon.
