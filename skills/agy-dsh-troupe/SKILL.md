---
name: agy-dsh-troupe
description: Antigravity 主导的多模型协作流水线：Antigravity（当前主对话）担任 Lead/规划/审查，右侧 DSH ACP 面板（agy-dsh-troupe_dsh_acp）担任后端/前端实现，research 只读子代理担任独立审查闸门。当用户说「用 agy-dsh-troupe 跑 X」「agy 团队开发 X」「用你的流水线跑 X」时使用。完全原生运行在 Antigravity，不依赖 CINDY 编排器。
---

# AGY-DSH 协同流水线（Antigravity Native Troupe）

本 Skill 参考 `phantom-troupe` 的「制约与誓约」，但**完全由 Antigravity 原生掌控**，不依赖 CINDY 编排器（`start_team` / `create_worker` 等）。

## 角色与引擎映射

| 阶段 | 角色 | 执行载体 | 模型 / 思考强度 | 工作区 |
|---|---|---|---|---|
| 统筹 & 规划 | `lead` / `plan` | **当前主对话 Antigravity** | 用户当前所选 Antigravity 模型（全程尽量锁定，避免中途切换击穿 Prompt Cache） | 集成分支 `feat/<slice-id>`（主目录） |
| 规划 / Spec 审计 | `rev-spec` | **`research` 只读子代理** | 默认：首轮 `inherit`（可按需切 `Orchestrator`）· 复审 `pro` 或用户指定非混合固定模型 | 只读指向 `feat/<slice-id>`（契约与 `dispatch.md`） |
| 后端实现 | `be` | **`agy-dsh-troupe_dsh_acp`** (`dispatch_dsh_task`) | 读取 `docs/agents/agy-dsh-troupe.json`（未指定时沿用本机 `dsh` 默认模型 · `effort: "max"`） | 独立 `git worktree` `../<repo>-<slice-id>-be` |
| 后端审查（首轮 / 复审） | `rev-be` | 脚本预审 + **`research` 只读子代理** | 默认：首轮 `inherit`（可按需切 `Orchestrator`）· 复审 `pro` 或用户指定非混合固定模型 | 只读指向 `be` worktree |
| 前端实现 | `fe` | **`agy-dsh-troupe_dsh_acp`** (`dispatch_dsh_task`) | 读取 `docs/agents/agy-dsh-troupe.json`（未指定时沿用本机 `dsh` 默认模型 · `effort: "max"`） | 独立 `git worktree` `../<repo>-<slice-id>-fe`（物理隔离 `backend/`） |
| 前端审查（首轮 / 复审） | `rev-fe` | 脚本预审 + **`research` 只读子代理** | 默认：首轮 `inherit`（可按需切 `Orchestrator`）· 复审 `pro` 或用户指定非混合固定模型 | 只读指向 `fe` worktree |
| 红队审计（按重要度可选） | `red-team` | 轻量：并行只读 `research` 子代理<br>深度：**`/swarm`**（共享黑板对抗，须用户同意） | 轻量：`inherit` / `pro`；深度：可按红队视角分配不同模型 | 只读指向 `feat/<slice-id>` |

> **关键原则**：
> - `dsh` 写代码、`agy` 做规划与只读审查，实现与审查分属不同引擎。Lead **禁止手写业务代码**（仅可处理文档/配置与无业务语义的合并准备；联调 Bug 回流 `dsh` 或交用户手改）。
> - `dsh` 侧 `effort` 固定为 `max`，不得因打回或想更快而私自升降档；若 `get_dsh_task` 返回 `configWarnings` 显示模型/effort 降级，视为配置异常须先排查。

---

## 制约与誓约（不可协商）

1. **禁止前后端并行 & 真物理契约隔离**：
   - 必须 `be` 过审并以 `--no-ff` 合入 `feat/<slice-id>` 后，才启动 `fe`（若 `dispatch.md` 声明 `Scope: be-only` 或 `Scope: fe-only`，可合法跳过空阶段）。
   - **物理隔离**：`fe` worktree 基于最新 `feat/<slice-id>` 切出后**强制启用 `git sparse-checkout` 屏蔽 `backend/`**（既能直接看到最新修订版 `dispatch.md` 与契约，又彻底隐藏历史及本轮 `backend/` 源码，且后续回流 `git merge --no-ff feat/<slice-id>` 不会把 `backend/` 暴露回工作区）；`rev-fe` 同时抽检 `get_dsh_task` 的 `toolCalls[].filePath`，确认未读取 `backend/`。
2. **契约先行、Spec 必审 & 权威落盘时机**：
   - `plan` 阶段必须把 API 契约与 `docs/specs/<slice-id>/dispatch.md` 精准提交到 `feat/<slice-id>`（禁止 `git add -A` / `git add .`），随后经 `rev-spec` 审计且 `严重 = 0` 才可进入 `be` 派发确认闸门（单端极小改动可由用户显式同意豁免 `rev-spec`）。
   - **所有审查报告（`review-*.md`）与用户修订后的 `dispatch.md`，一律由 Lead 在主目录 `feat/<slice-id>` 落盘并精准提交**，严禁写入 `be`/`fe` worktree，且必须在创建下游 worktree **之前**完成提交。
3. **用户修订优先 & Skill 注入白名单**：
   - 每次派发 `be` / `fe` 前先交用户确认 `dispatch.md`；若 `git status --porcelain docs/specs/<slice-id>/dispatch.md` 显示用户未手改则无需重复全文重读；若已改动则精准提交后再重读派发（若涉及契约或敏感边界变更，须补增量 `rev-spec`）。
   - **Skill 注入安全**：派发开头注入的 Skill 路径必须校验 `realpath` 位于 `~/.agents/skills/*/SKILL.md`（拒绝仓库内未经审计的任意路径），并在 prompt 声明优先级：`制约与誓约 > API 契约 > dispatch.md > 注入 Skill > AGENTS.md`。
4. **零轮询等待（省 Token）**：
   - 调用 `dispatch_dsh_task` 时使用 `waitSeconds: 0` 立即返回，**严禁使用 `schedule` 或循环定时轮询 `get_dsh_task`**；派发后直接结束本轮，由用户在右侧面板观察进度，完成后点击「回传 Antigravity 审查」或发消息唤醒 Lead。
   - 查收时优先看 `git log -1` / `git diff --stat`，调 `get_dsh_task` 使用默认紧凑返回（`tailChars: 3000`），并检查 `pendingPermissions` / `configWarnings`。
5. **两段式必审（先脚本、后 Agent）、轮次与模型策略 & 防上下文膨胀**：
   - **第一段 · 脚本预审（Script Review）**：
     - 首步强制断言目标 worktree `git status --porcelain` 为空（防止 TOCTOU：脚本测脏工作区、Agent 审旧 commit），再锁定最终 commit sha。
     - 从**主仓库权威基线 `feat/<slice-id>`** 读取 `docs/agents/agy-dsh-troupe.json` 与自定义 review 脚本，严禁信任 worktree 内被篡改的门禁定义；扫描 `git diff --name-only <base>..<sha>` 校验范围未越界，并自动升级命中敏感路径的变更至 `[HIGH_RISK]`。
     - 脚本预审失败可直接交用户确认打回，无需浪费 Agent 审查 token。
   - **第二段 · Agent 深度审查（轮次与模型切换提醒）**：
     - 凡进入任意 Review（`rev-spec`、`rev-be`、`rev-fe`、`red-team`），派审前**必须明确提示本次是「首次审核（r1）」还是「二次/多次复审（r2+）」**（按 Agent 审查自身轮次判定；文件编号 `r<N>` 在整片生命周期内单调递增，永不覆写历史报告）。
     - **缓存友好策略**：为避免主对话中途反复切换模型击穿 Antigravity Prompt Cache，默认主对话全程锁定 Lead 模型，通过 `invoke_subagent` 的 `Model` 档位区分（首轮 `inherit`，二次复审 `pro`）；同时在派审前提醒用户当前轮次与模型，若用户希望精确指定某个模型（如首轮切 `Orchestrator`、二次切指定固定模型），可手动切换左下角模型后确认派审。
     - 若用户在 r2+ 复审显式确认沿用混合模型，允许放行并在报告头标注 `[OVERRIDE_MODEL]`。
   - **透明可见且防 2x 上下文膨胀**：
     - 完整审查原文（含脚本输出、所用模型、锁定 commit sha、`严重 / 建议 / 可选` 全量条目）必须落盘至 `docs/specs/<slice-id>/review-<spec|be|fe|redteam>-r<N>.md` 并在 `feat/<slice-id>` 提交。
     - 主对话中**附上报告文件链接 + 可点击子会话链接** `[Role](conversation://<conversationId>)`，输出**结构化裁决摘要**：结论（PASS/FAIL）、锁定 commit sha、脚本预审 1 行结果、**全部 `严重` 条目原文**、`建议/可选` 计数与一句话标题（避免把已在子代理消息里出现过的长原文在主对话再原样抄一遍造成 2x Token 膨胀）。
     - **脚本全绿且 Agent 审查 `严重 = 0`** 才放行（`rev-spec` 为文档审计，`严重 = 0` 即放行）。
6. **原会话打回、断链兜底 & 统一熔断**：
   - 打回重做时传 `dispatch_dsh_task(..., sessionTaskId: <原 taskId>, waitSeconds: 0)`；若返回 `sessionReused=false`（如服务重启/Tab 关闭/会话失效），Lead **严禁发送无头增量指令**，必须自动补发完整自包含上下文（Skill 注入头 + `dispatch.md` 对应章节 + 当前分支最新 commit 与审查清单）。
   - **统一熔断**：`rev-spec`、`rev-be`、`rev-fe` 任一节点连续打回 **≥ 2 次**（脚本失败与 Agent 失败合并计入打回次数）必须暂停交用户裁决，提供 4 条合法出路：① 放弃旧 `sessionTaskId` 重开干净会话（`be`/`fe` 适用）；② 用户人工手改接力；③ 用户显式签署 `[WAIVED]` 豁免（记录理由落盘至 `review-*-r<N>.md`，作为 `严重 = 0` 的唯一合法例外）；④ 终止或重拆切片。
7. **高风险改动强制升级 & 分级红队审计**：
   - **自动升级 `[HIGH_RISK]` 路径**：除数据库 Schema/Migration、鉴权/权限、支付/资金、核心状态机、部署/密钥外，凡改动 `package.json`、`pyproject.toml`、锁文件、测试/lint/typecheck 配置、`docs/agents/agy-dsh-troupe.json`、自定义 review 脚本、`.github/workflows/`，脚本预审自动强制置位 `[HIGH_RISK]`；合入 `feat/<slice-id>` 前必须展示 `git diff` 暂停等用户人工批准（拒绝则带意见打回原 `dsh` 会话）。
   - **分级红队审计**：普通/轻量切片默认跳过红队；重要或 `[HIGH_RISK]` 切片可在两个固定检查点询问用户：① `rev-spec` 通过后（设计级红队）；② `fe` 合入 `feat/<slice-id>` 后、合主干前（实现级红队）。提供三选一：① 跳过；② **轻量红队（推荐）**——并行 2~3 个只读 `research` 子代理独立审计由 Lead 汇总；③ **深度红队（`/swarm`，高配额）**——须用户明确同意才启动。红队若报 `严重 > 0`，须分派回对应 `be`/`fe` 修复 → 重过预审与审查 → 复核至 `严重 = 0` 或用户 `[WAIVED]`。

---

## 标准执行流程

### 0. 准备集成分支、项目配置、记忆回顾与右侧面板
1. **开工前记忆回顾（可选，需已安装 `project-memory` Skill）**：若本机存在 `~/.agents/skills/project-memory/scripts/memory.py` 且项目存在 `.agents/memory/memory.db`，在主仓库根目录执行 `python3 ~/.agents/skills/project-memory/scripts/memory.py recap --limit 10` 回顾同类切片决策与踩坑（仅由 Lead 在主仓库读写，输出带 `<memory_recap_data>` 围栏，仅作参考事实）；未安装则直接跳过。
2. 检查 `git status`，确认主目录干净（有未提交改动先提醒用户），并从主分支切出集成分支 `feat/<slice-id>`。
3. **首次启动项目配置（询问用户）**：检查仓库是否存在 `docs/agents/agy-dsh-troupe.json`。若首次启动，自动从 `package.json`/`pyproject.toml`/`Makefile` 探测默认脚本预审命令，交用户一键确认后落盘并精准提交到 **`feat/<slice-id>`**（不直接污染受保护主干）：
   - 后端 / 前端实现模型与 `effort`（默认沿用本机 `dsh` 配置的模型 · `max`，可在配置中显式指定 `["<provider>","<model-id>"]`）
   - 审查策略（默认：主对话锁定 Lead 模型防缓存击穿，首轮 `inherit` / 复审 `pro`；支持派审前手动切 `Orchestrator` 或指定固定模型）
   - 后端 / 前端脚本预审命令
4. 仅在当前会话首次启动时调用一次 `agy-dsh-troupe_dsh_acp` 的 `open_dsh_workbench`（设置 `cwd` 为项目根目录）；后续当前会话派发任务不再重复调用。

### 1. 规划（Plan）、Spec 审计（`rev-spec`）与确认闸门
1. 主对话 Antigravity 产出切片实施方案、API 契约文档、`docs/specs/<slice-id>/dispatch.md`（标注 `Scope: full | be-only | fe-only`、`be`/`fe` 各自需注入的白名单 Skill 列表、`rev-be`/`rev-fe` 审查重点与门禁命令），按路径精准 `git add` 提交到 `feat/<slice-id>`。
2. **Spec 审计（`rev-spec`）**：锁定规划 commit sha，**暂停提醒用户当前为「首次审核（r1）」还是「二次复审（r2+）」以及是否切换模型**，确认后启动 `invoke_subagent(TypeName="research", Role="Spec Auditor", ...)` 核查需求边界、契约完整性、前后端隔离、可测性与 `[HIGH_RISK]` 标记。报告落盘 `docs/specs/<slice-id>/review-spec-r<N>.md` 并提交到 `feat/<slice-id>`；`严重 > 0` 修订后复审（连续 ≥ 2 次触发熔断）。
3. **确认闸门**：将通过 `rev-spec` 的 `dispatch.md`、契约路径与 `review-spec-r<N>.md` 交用户确认（若为重要/`[HIGH_RISK]` 切片，可同步询问是否做设计级红队审计）；收到确认后进入 `be`（若 `Scope: fe-only` 则直接跳至第 3 步）。

### 2. 后端实现（`be`）与审查（`rev-be`）
1. 基于 `feat/<slice-id>` 创建后端 worktree：`git worktree add ../<repo>-<slice-id>-be -b feat/<slice-id>-be`（整片收尾前不得提前删除，以备契约回流）。
2. 调用 `dispatch_dsh_task`（`role: "be"`、`effort: "max"`、`waitSeconds: 0`、`cwd` 指向后端 worktree、模型读项目配置）：
   - `prompt` 开头默认注入经 `realpath` 白名单校验的 Skill 指令块：
     ```text
     [请先阅读并遵循以下 Skill]
     - /<skill-name>: /Users/.../.agents/skills/<skill-name>/SKILL.md
     ```
     声明优先级后拼接 `be` 指令原文 + 运行时 worktree/分支信息（要求完成自测并精准提交）。
3. 派发后**立即结束本轮等待（禁止轮询）**；用户回传后查收。
4. **两段式 `rev-be`**：
   - 先断言 `git status --porcelain` 为空、锁定 commit sha，从 `feat/<slice-id>` 权威配置跑通脚本预审与范围/高风险路径扫描；失败则直接交用户确认打回。
   - 脚本全绿后，**提醒用户当前审核轮次（r1 首次 / r2+ 复审）与模型选择**（或按用户已授权的免停策略直接派审），启动 `Backend Reviewer` 只读审查。
5. 审查报告落盘 `docs/specs/<slice-id>/review-be-r<N>.md` 并提交到 `feat/<slice-id>`，主对话输出结构化摘要 + 链接。若 `严重 > 0` 打回原 `sessionTaskId`（若 `sessionReused=false` 自动补发全量上下文；连续 ≥ 2 次熔断）；若通过：
   - **若含 `[HIGH_RISK]`（含自动升级）**：先展示 `git diff feat/<slice-id>...feat/<slice-id>-be` 暂停等用户批准；
   - 批准后统一以 **`git merge --no-ff feat/<slice-id>-be`** 合入 `feat/<slice-id>`（禁止 squash）。

### 3. 前端实现（`fe`）与审查（`rev-fe`）
1. **前端派发前确认闸门**：向用户汇报 `rev-be` 结论并确认/修订 `dispatch.md` 的 `fe` 指令；若用户修订了 `dispatch.md`，必须先精准提交到 `feat/<slice-id>`。
2. **创建物理隔离的前端 worktree**：基于最新 `feat/<slice-id>` 创建 `git worktree add --no-checkout ../<repo>-<slice-id>-fe -b feat/<slice-id>-fe`，并在该 worktree 内启用 `git sparse-checkout init --no-cone && git sparse-checkout set '/*' '!/backend/' && git checkout`，确保 `backend/` 源码彻底不出现在前端磁盘视图中（同时保留最新 `docs/specs/` 契约与 `dispatch.md`）。
3. 调用 `dispatch_dsh_task`（`role: "fe"`、`effort: "max"`、`waitSeconds: 0`、`cwd` 指向前端 worktree），开头注入白名单 Skill 指令块 + `fe` 指令原文（强调契约隔离）+ 运行时信息；**立即结束本轮等待用户回传**。
4. **两段式 `rev-fe`**：断言工作区干净、锁定 commit sha，跑完前端脚本预审 + 范围/高风险扫描 + 抽检 `get_dsh_task` `toolCalls[].filePath` 未读 `backend/`；通过后**提醒审核轮次（r1 首次 / r2+ 复审）与模型选择**，启动 `Frontend Reviewer` 审查；报告落盘 `docs/specs/<slice-id>/review-fe-r<N>.md` 并提交到 `feat/<slice-id>`。
5. **通过合入**：若含 `[HIGH_RISK]` 先暂停过目 `git diff`；批准后统一以 **`git merge --no-ff feat/<slice-id>-fe`** 合入 `feat/<slice-id>`。
6. **契约缺漏回流闭环**：若 `fe` 发现契约缺漏，严禁 `fe` 猜改：
   - Lead 与用户确认后在 `feat/<slice-id>` 提交修订契约（重大变更补增量 `rev-spec`）；
   - Lead 在 `be` worktree 执行 `git merge --no-ff feat/<slice-id>` 后唤醒原 `be` 会话补齐实现（若 `sessionReused=false` 补发全量上下文）→ 重过 `rev-be`（`r<N+1>`）→ `--no-ff` 合入 `feat/<slice-id>`；
   - 同步 `fe` worktree 前先检查 `git status`（有未提交改动先 stash 或提交 WIP），再 `git merge --no-ff feat/<slice-id>`（若有业务代码冲突交 `fe` 或用户解决，严禁 Lead 静默覆盖）。

### 4. 收尾交付
1. **实现级红队 & 联调预览闸门**：`fe` 合入 `feat/<slice-id>` 后，若为重要/`[HIGH_RISK]` 切片且未做实现级红队，询问用户三选一（跳过 / 轻量并行 `research` / 深度 `/swarm`）；若涉及完整页面交互或关键链路，可启动前后端供用户联调验收。
2. **安全清理 worktree 与过程分支**：确认 `feat/<slice-id>-be` / `feat/<slice-id>-fe` 已合入 `feat/<slice-id>` 且无未提交改动后，执行 `git worktree remove` + `git branch -d`（严禁无检查 `--force` / `-D`）。
3. **项目记忆落库（可选，需已安装 `project-memory` Skill）**：若本机存在 `~/.agents/skills/project-memory/scripts/memory.py`，在主仓库根目录使用 `python3 ~/.agents/skills/project-memory/scripts/memory.py`（首次 `init`）记录本轮决策、契约版次、审查裁决、门禁结果与踩坑到 `<项目>/.agents/memory/memory.db`；未安装则直接跳过。
4. 汇总变更文件、门禁输出与审查结论，由用户决定是否合并主干；若还有下一切片，提醒用户执行 **`/compact`** 或新开会话配合 `memory.py recap` 衔接，防止跨切片上下文膨胀。

---

## 大型项目人工介入协议（Human-in-the-Loop）

1. **大需求拆片**：复杂需求拆为独立垂直切片（每片独立 `feat/<slice-id>`），每片完工暂停验收并落库记忆后再启下一片。
2. **执行中纠偏**：运行偏离时调 `cancel_dsh_task` 中断（默认保留会话不杀进程；需彻底销毁时传 `terminate: true`）。先检 `git status`/`git diff` 汇报残留改动，由用户选择：① 保留并复用 `sessionTaskId` 继续；② stash/清理偏离改动后按修订版 `dispatch.md` 新开会话重派。
3. **人工手改无缝接力**：用户可在主目录或 `be`/`fe` worktree 手改代码并告知「手改完成，继续」。Lead 必须先检 `git status`/`git diff`：
   - **若有未提交改动，必须先经用户确认精准提交（如 `chore(manual): ...`）形成明确 commit sha**，再进入脚本预审、Agent 审查或合入（杜绝「审旧测新」幽灵放行与合并脏阻塞）；
   - 严禁覆盖或回滚用户修改；若后续打回 `dsh` 修复，必须在 prompt 中注入 `git diff <手改前sha>..<手改后sha>` 摘要与「禁止回滚用户手改」强约束。
