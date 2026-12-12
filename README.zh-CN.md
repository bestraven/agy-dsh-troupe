# AGY-DSH Troupe

[English](README.md) | 简体中文

**AGY-DSH Troupe** 是一个面向 Google Antigravity 的原生多模型协作插件，将以下两套能力打包为单一开箱即用的插件：

1. **DSH ACP 侧边栏工作台（MCP App）**：提供 `agy-dsh-troupe_dsh_acp` MCP 服务与侧边栏交互面板，支持在独立 `git worktree` 中向 `dsh acp` 派发后端 / 前端实现任务、实时观察输出、查看 Token/工具调用并一键回传 Antigravity 审查。
2. **`/agy-dsh-troupe` 工程流水线 Skill**：内置完整的「Antigravity Lead 规划 + 契约先行 + `dsh` 隔离实现 + 脚本预审 & 只读 Subagent 双闸门审查 + 物理隔离前端 worktree + 熔断与红队机制」规范。

## 架构概览

```text
Antigravity (Lead / 规划 / 审查统筹)
 ├── research 只读子代理 ──► Spec 审计 / 代码深度审查 / 轻量红队
 └── agy-dsh-troupe_dsh_acp (MCP Server + Side-Pane UI)
      └── dsh acp ──► 独立 git worktree (be / fe 物理隔离 backend/)
```

- **职责分离**：Antigravity 主对话负责规划、契约、门禁与审查，不手写业务代码；`dsh acp` 负责在隔离的 `git worktree` 中实现与自测。
- **零轮询省 Token**：`dispatch_dsh_task` 使用 `waitSeconds: 0` 立即返回，在右侧面板观察进度，完成后点击回传唤醒主对话。
- **物理契约隔离**：前端 worktree 使用 `git sparse-checkout` 物理屏蔽 `backend/`，确保前端严格面向 API 契约开发。

## 侧边栏面板预览

<p align="center">
  <img src="assets/preview.png" alt="DSH ACP 侧边栏工作台预览" width="460" />
</p>

## 前置条件

- **Google Antigravity** 客户端
- **Node.js >= 20**
- **`dsh` CLI** 已安装且可执行 `dsh acp`（默认自动探测 `DSH_BIN` 环境变量、`~/.local/bin/dsh`、`/opt/homebrew/bin/dsh`、`/usr/local/bin/dsh` 或 `PATH` 中的 `dsh`）
- **Git**（支持 `git worktree` 与 `git sparse-checkout`）

## 安装

```bash
git clone https://github.com/bestraven/agy-dsh-troupe.git
cd agy-dsh-troupe
npm install
npm run build
npm run install-plugin
```

安装脚本会自动完成以下操作：
1. 将插件清单、构建产物、`skills/agy-dsh-troupe/SKILL.md` 与资源复制到 `~/.gemini/config/plugins/agy-dsh-troupe/`。
2. 将当前使用的 `node` 绝对路径写入安装目录的 `mcp_config.json`（避免 GUI 客户端下 nvm/fnm/volta 找不到 `node`；如需保留 `"command": "node"`，可传 `--portable-node`）。
3. 在安装目录中安装运行期依赖（`npm ci --omit=dev`）。

卸载：

```bash
node scripts/install.mjs --uninstall
```

> **提示**：如果你本地此前单独安装过旧版 `dsh-acp-pane` 插件或 `~/.agents/skills/agy-dsh-troupe`，启用本插件后建议停用或移除旧版，以免重复注册工具或 Skill。

## 使用方法

在 Antigravity 对话中直接触发：

- `/agy-dsh-troupe`：按标准流水线执行「规划 → Spec 审计 → 后端实现与审查 → 前端物理隔离实现与审查 → 收尾交付」。
- 或直接说：「打开 DSH ACP 侧边栏工作台」。

### 环境变量（可选）

| 变量 | 说明 |
| :--- | :--- |
| `DSH_BIN` | 手动指定 `dsh` 可执行文件路径 |
| `DSH_DEFAULT_MODEL` | 默认 `dsh` 模型 JSON 对，例如 `["provider","model-id"]`（未设置时沿用本机 `dsh` 默认配置） |
| `DSH_PROMPT_IDLE_MS` | 活跃任务无响应的空闲超时时间（毫秒，默认 `900000` 即 15 分钟；设为 `0` 可关闭） |

### 项目级配置（可选）

首次在目标仓库运行 `/agy-dsh-troupe` 时，Lead 会保持项目仓库零污染，引导将项目私有配置写入仓外目录 `~/.gemini/antigravity/troupe/<repo-hash>/config.json`（`0700`/`0600` 权限与 SHA-256 基线校验），用于配置后端/前端默认模型、`effort`、分角色 `worktreeBootstrapCommands`、`postBeMergeCommands` 契约同步、本端 `precheckCommands`、全量 `finalGateCommands` 与合入模式 `landMode`（`"pr"` / `"local"`）。

### 可选扩展：`project-memory`

若你本机安装了 `~/.agents/skills/project-memory/scripts/memory.py`，流水线会在开工前自动回顾历史决策，并在收尾时记录本轮契约、裁决与踩坑（若 `.agents/memory/memory.db` 已被项目 `.gitignore` 忽略则使用仓内库，否则统一存放在仓外 `~/.gemini/antigravity/troupe/<repo-hash>/memory.db`）；未安装时会自动跳过，不影响正常使用。

## 更新日志

详细版本与流水线变更说明请见 [CHANGELOG.md](CHANGELOG.md)。

## 目录结构

```text
agy-dsh-troupe/
├── plugin.json                   # Antigravity 插件清单
├── mcp_config.json               # MCP 服务配置
├── package.json
├── assets/logo.svg               # 插件图标
├── scripts/
│   ├── build.mjs                 # 构建 dist/app.html 与 dist/server.mjs
│   └── install.mjs               # 一键安装到 ~/.gemini/config/plugins/
├── src/
│   ├── acp-client.mjs            # dsh acp stdio 客户端
│   ├── server.mjs                # MCP Server 与任务/状态管理
│   ├── ui.html                   # 侧边栏面板模板
│   ├── ui.js                     # 侧边栏前端交互逻辑
│   └── markdown.js               # Markdown 渲染辅助
└── skills/
    └── agy-dsh-troupe/
        └── SKILL.md              # 协同流水线 Skill 定义
```

## License

MIT
