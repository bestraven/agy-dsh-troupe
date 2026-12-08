import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { DshAcpClient, probeDshCatalog } from "./acp-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

const APP_URI = "ui://dsh-acp/app.html";

const INLINE_META = {
  ui: { resourceUri: APP_URI },
};

const PANE_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "DSH ACP" },
      { type: "global", title: "DSH ACP" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

const BOTH_VISIBLE_META = {
  ui: { visibility: ["model", "app"] },
};

function parseDataDir() {
  const arg = process.argv.find((a) => a.startsWith("--data_dir="));
  if (arg) return arg.slice("--data_dir=".length);
  return path.join(os.homedir(), ".gemini", "antigravity", "scratch", "dsh-acp-data");
}

const DATA_DIR = parseDataDir();
fs.mkdirSync(DATA_DIR, { recursive: true });
const STATE_PATH = path.join(DATA_DIR, "state.json");

const DEFAULT_MODEL = process.env.DSH_DEFAULT_MODEL || "";

const ROLE_DEFAULTS = {
  be: {
    label: "Backend (be)",
    model: DEFAULT_MODEL,
    effort: "max",
  },
  fe: {
    label: "Frontend (fe)",
    model: DEFAULT_MODEL,
    effort: "max",
  },
  publish: {
    label: "Publish / Deploy",
    model: DEFAULT_MODEL,
    effort: "high",
  },
  custom: {
    label: "Custom Task",
    model: DEFAULT_MODEL,
    effort: "high",
  },
};

const DEFAULT_STATE = {
  defaults: {
    cwd: os.homedir(),
    role: "be",
    model: DEFAULT_MODEL,
    effort: "max",
    autoApprove: true,
  },
  catalog: {
    probedAt: null,
    agentInfo: null,
    configOptions: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: DEFAULT_MODEL,
        options: [],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ],
  },
  selectedTaskId: null,
  tasks: [],
};

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
      const tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
      // Mark any stale running tasks from previous server process as interrupted
      for (const t of tasks) {
        if (t.status === "running" || t.status === "queued") {
          t.status = "failed";
          t.error = t.error || "Server restarted while task was running";
          t.finishedAt = t.finishedAt || new Date().toISOString();
        }
      }
      const rawDefaults = { ...DEFAULT_STATE.defaults, ...(parsed.defaults || {}) };
      if (rawDefaults.cwd && !fs.existsSync(rawDefaults.cwd)) {
        rawDefaults.cwd = os.homedir();
      }
      return {
        defaults: rawDefaults,
        catalog: parsed.catalog?.configOptions?.length ? parsed.catalog : DEFAULT_STATE.catalog,
        selectedTaskId: parsed.selectedTaskId || null,
        tasks: tasks.slice(0, 30),
      };
    }
  } catch {
    // ignore corrupt state
  }
  return structuredClone(DEFAULT_STATE);
}

const state = loadState();
const liveSessions = new Map(); // taskId -> { client, waiters: Set<fn> }
const pendingPermissions = new Map(); // permId -> { taskId, resolve }

function scanSkillsInDir(dir, source) {
  const results = [];
  try {
    if (!fs.existsSync(dir)) return results;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = path.join(dir, entry.name, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        results.push({ name: entry.name, path: skillFile, source });
      }
    }
  } catch {
    // ignore
  }
  return results;
}

function listAvailableSkills(cwd) {
  const seen = new Map();
  if (cwd) {
    for (const s of scanSkillsInDir(path.join(cwd, ".agents", "skills"), "workspace")) {
      seen.set(s.name, s);
    }
  }
  for (const s of scanSkillsInDir(path.join(os.homedir(), ".agents", "skills"), "global")) {
    if (!seen.has(s.name)) seen.set(s.name, s);
  }
  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function recordFileChange(task, filePath, added = 0, removed = 0, action = "edit") {
  if (!filePath) return;
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(task.cwd || os.homedir(), filePath);
  const name = path.basename(abs);
  if (!Array.isArray(task.files)) task.files = [];
  const existing = task.files.find((f) => f.path === abs);
  if (existing) {
    existing.added += added;
    existing.removed += removed;
    if (action) existing.action = action;
  } else {
    task.files.push({ path: abs, name, added, removed, action });
  }
}

function extractDiffInfo(u, task) {
  const locs = Array.isArray(u.locations) ? u.locations : [];
  const content = Array.isArray(u.content) ? u.content : [];
  let added = 0;
  let removed = 0;
  let filePath = locs[0]?.path || u.rawInput?.file_path || u.rawInput?.path || null;
  let action = u.kind === "edit" ? "编辑" : "创建";

  for (const c of content) {
    if (c?.type === "diff") {
      if (c.path) filePath = c.path;
      const oldLines = typeof c.oldText === "string" ? c.oldText.split("\n").length : 0;
      const newLines = typeof c.newText === "string" ? c.newText.split("\n").length : 0;
      if (!c.oldText) action = "创建";
      else action = "编辑";
      added += newLines;
      removed += oldLines;
    }
  }
  if (filePath && (u.kind === "edit" || content.some((c) => c?.type === "diff"))) {
    recordFileChange(task, filePath, added, removed, action);
  }
  return { filePath, added, removed, action };
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const prunedTasks = state.tasks.slice(0, 30).map((t, idx) => {
      if (idx < 5 || t.status === "running") return t;
      return {
        ...t,
        thought: t.thought ? t.thought.slice(-1000) : "",
        toolCalls: (t.toolCalls || []).map(({ rawOutput, ...rest }) => rest),
      };
    });
    const toWrite = {
      defaults: state.defaults,
      catalog: state.catalog,
      selectedTaskId: state.selectedTaskId,
      tasks: prunedTasks,
    };
    fs.promises.writeFile(STATE_PATH, JSON.stringify(toWrite, null, 2), "utf8").catch(() => {
      // ignore
    });
  }, 150);
}

function disposeClientIfUnreferenced(taskId, client) {
  liveSessions.delete(taskId);
  if (!client || client.closed) return;
  for (const other of liveSessions.values()) {
    if (other?.client === client) return;
  }
  client.dispose();
}

function pruneIdleSessions(keepMax = 4) {
  const idleIds = [];
  for (const [id, entry] of liveSessions.entries()) {
    const task = state.tasks.find((t) => t.id === id);
    if (!task || task.status !== "running") {
      idleIds.push({ id, createdAt: task?.createdAt || "" });
    }
  }
  if (idleIds.length <= keepMax) return;
  idleIds.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const toDrop = idleIds.slice(0, idleIds.length - keepMax);
  for (const { id } of toDrop) {
    const entry = liveSessions.get(id);
    disposeClientIfUnreferenced(id, entry?.client);
  }
}

function summarizeTask(t) {
  return {
    id: t.id,
    title: t.title,
    role: t.role,
    cwd: t.cwd,
    model: t.model,
    effort: t.effort,
    status: t.status,
    sessionId: t.sessionId,
    sessionReused: Boolean(t.sessionReused),
    sessionReuseWarning: t.sessionReuseWarning || null,
    configWarnings: t.configWarnings || [],
    pendingPermissions: (t.pendingPermissions || []).map((p) => ({
      id: p.id,
      title: p.title,
      kind: p.kind,
    })),
    createdAt: t.createdAt,
    finishedAt: t.finishedAt,
    durationMs: t.durationMs,
    toolCallCount: t.toolCalls?.length || 0,
    outputLength: t.output?.length || 0,
    usage: t.usage || null,
    error: t.error || null,
  };
}

function getAppStateSnapshot(selectedId) {
  const targetId = selectedId || state.selectedTaskId || state.tasks[0]?.id || null;
  const activeTask = targetId ? state.tasks.find((t) => t.id === targetId) || null : null;
  return {
    defaults: state.defaults,
    roleDefaults: ROLE_DEFAULTS,
    catalog: state.catalog,
    selectedTaskId: activeTask?.id || null,
    tasks: state.tasks.map(summarizeTask),
    activeTask,
  };
}

function extractText(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c?.type === "text" ? c.text || "" : ""))
      .join("");
  }
  if (content.type === "text") return content.text || "";
  return "";
}

async function startDshTask({
  prompt,
  cwd,
  role = "custom",
  model,
  effort,
  title,
  sessionTaskId,
  autoApprove,
}) {
  const rolePreset = ROLE_DEFAULTS[role] || ROLE_DEFAULTS.custom;
  let resolvedCwd = cwd || state.defaults.cwd || os.homedir();
  if (!fs.existsSync(resolvedCwd)) {
    if (cwd && cwd !== state.defaults.cwd) {
      throw new Error(`工作目录不存在: ${cwd}`);
    }
    const parent = path.dirname(resolvedCwd);
    resolvedCwd = fs.existsSync(parent) ? parent : os.homedir();
    state.defaults.cwd = resolvedCwd;
  }
  const resolvedModel = model || state.defaults.model || rolePreset.model;
  const resolvedEffort = effort || state.defaults.effort || rolePreset.effort;
  const resolvedAutoApprove =
    typeof autoApprove === "boolean" ? autoApprove : state.defaults.autoApprove;

  const taskId = `dsh-${crypto.randomBytes(4).toString("hex")}`;
  const now = new Date().toISOString();
  const task = {
    id: taskId,
    title: title || prompt.trim().slice(0, 48).replace(/\s+/g, " ") || "DSH Task",
    role,
    cwd: resolvedCwd,
    model: resolvedModel,
    effort: resolvedEffort,
    prompt,
    status: "running",
    sessionId: null,
    createdAt: now,
    finishedAt: null,
    durationMs: null,
    thought: "",
    output: "",
    toolCalls: [],
    timeline: [],
    files: [],
    pendingPermissions: [],
    configWarnings: [],
    sessionReused: false,
    sessionReuseWarning: null,
    usage: null,
    stderr: [],
    error: null,
    stopReason: null,
  };

  state.tasks.unshift(task);
  if (state.tasks.length > 30) state.tasks.length = 30;
  state.selectedTaskId = taskId;
  scheduleSave();

  const waiters = new Set();
  const startedMs = Date.now();

  let client = null;
  let reused = false;
  if (sessionTaskId) {
    if (liveSessions.has(sessionTaskId)) {
      const prev = liveSessions.get(sessionTaskId);
      if (prev?.client && !prev.client.closed && prev.client.sessionId) {
        client = prev.client;
        reused = true;
      } else {
        task.sessionReuseWarning = `Previous session ${sessionTaskId} is closed; started a fresh dsh acp session.`;
      }
    } else {
      task.sessionReuseWarning = `Previous session ${sessionTaskId} not found in memory (server restarted or tab closed); started a fresh dsh acp session.`;
    }
  }
  task.sessionReused = reused;

  if (!client) {
    client = new DshAcpClient({
      cwd: resolvedCwd,
      autoApprove: resolvedAutoApprove,
    });
  }

  // Rebind listeners for this task
  client.autoApprove = resolvedAutoApprove;
  client.onPermissionRequest = ({ toolCall, options }) => {
    const permId = `perm-${crypto.randomBytes(4).toString("hex")}`;
    const item = {
      id: permId,
      title: toolCall?.title || "工具权限请求",
      kind: toolCall?.kind || "other",
      options: options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
    };
    if (!Array.isArray(task.pendingPermissions)) task.pendingPermissions = [];
    task.pendingPermissions.push(item);
    scheduleSave();
    return new Promise((resolve) => {
      pendingPermissions.set(permId, {
        taskId,
        resolve: (optionId) => {
          task.pendingPermissions = (task.pendingPermissions || []).filter((p) => p.id !== permId);
          scheduleSave();
          resolve(optionId);
        },
      });
    });
  };

  client.onUpdate = (params) => {
    const u = params?.update;
    if (!u) return;
    const kind = u.sessionUpdate;
    if (!Array.isArray(task.timeline)) task.timeline = [];

    if (kind === "agent_message_chunk") {
      task.output += extractText(u.content);
    } else if (kind === "agent_thought_chunk") {
      const chunk = extractText(u.content);
      task.thought += chunk;
      const last = task.timeline[task.timeline.length - 1];
      if (last && last.type === "thought") {
        last.text += chunk;
      } else if (chunk) {
        task.timeline.push({ type: "thought", text: chunk });
      }
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const tcId = u.toolCallId || `tc-${task.toolCalls.length + 1}`;
      const diffInfo = extractDiffInfo(u, task);
      const existing = task.toolCalls.find((tc) => tc.toolCallId === tcId);
      if (existing) {
        if (u.status) existing.status = u.status;
        if (u.title) existing.title = u.title;
        if (u.rawOutput !== undefined) existing.rawOutput = u.rawOutput;
        if (diffInfo.filePath) {
          existing.filePath = diffInfo.filePath;
          existing.added = diffInfo.added;
          existing.removed = diffInfo.removed;
          existing.action = diffInfo.action;
        }
      } else {
        const tc = {
          toolCallId: tcId,
          title: u.title || u.kind || "tool",
          kind: u.kind || "other",
          status: u.status || "in_progress",
          filePath: diffInfo.filePath || null,
          added: diffInfo.added || 0,
          removed: diffInfo.removed || 0,
          action: diffInfo.action || null,
        };
        task.toolCalls.push(tc);
        task.timeline.push({ type: "tool", toolCallId: tcId });
      }
    } else if (kind === "permission_request") {
      const tcId = `perm-${task.toolCalls.length + 1}`;
      task.toolCalls.push({
        toolCallId: tcId,
        title: `权限: ${u.toolCall?.title || "action"} (${u.autoApproved ? "已自动允许" : "已拒绝"})`,
        kind: "permission",
        status: u.autoApproved ? "completed" : "cancelled",
      });
      task.timeline.push({ type: "tool", toolCallId: tcId });
    } else if (kind === "usage_update") {
      task.usage = {
        used: typeof u.used === "number" ? u.used : null,
        size: typeof u.size === "number" ? u.size : null,
      };
    } else if (kind === "config_option_update" && Array.isArray(u.configOptions)) {
      state.catalog = { ...state.catalog, configOptions: u.configOptions };
    }
    scheduleSave();
  };

  client.onStderr = (line) => {
    task.stderr.push(line);
    if (task.stderr.length > 50) task.stderr.shift();
    scheduleSave();
  };

  client.onExit = ({ code, error }) => {
    if (task.status === "running") {
      task.status = code === 0 ? "completed" : "failed";
      if (code !== 0) {
        task.error = error || `dsh acp exited with code ${code}`;
      }
      task.finishedAt = new Date().toISOString();
      task.durationMs = Date.now() - startedMs;
      scheduleSave();
      for (const resolve of waiters) resolve(task);
      waiters.clear();
    }
  };

  liveSessions.set(taskId, { client, waiters });

  // Run ACP lifecycle asynchronously
  (async () => {
    try {
      if (!reused) {
        const init = await client.initialize();
        const sess = await client.newSession(resolvedCwd);
        task.sessionId = sess.sessionId;
        if (Array.isArray(sess.configOptions) && sess.configOptions.length > 0) {
          state.catalog = {
            probedAt: new Date().toISOString(),
            agentInfo: init.agentInfo || null,
            configOptions: sess.configOptions,
          };
        }
      } else {
        task.sessionId = client.sessionId;
      }

      if (resolvedModel) {
        await client.setConfigOption("model", resolvedModel).catch((e) => {
          const msg = `[setConfig model] ${e.message}`;
          task.stderr.push(msg);
          task.configWarnings.push(msg);
        });
      }
      if (resolvedEffort) {
        await client.setConfigOption("reasoning_effort", resolvedEffort).catch((e) => {
          const msg = `[setConfig reasoning_effort] ${e.message}`;
          task.stderr.push(msg);
          task.configWarnings.push(msg);
        });
      }

      const promptRes = await client.prompt(prompt, 0);
      if (task.status === "running") {
        task.status = "completed";
        task.stopReason = promptRes?.stopReason || "end_turn";
        task.finishedAt = new Date().toISOString();
        task.durationMs = Date.now() - startedMs;
      }
    } catch (err) {
      if (task.status === "running") {
        task.status = "failed";
        task.error = err.message || String(err);
        task.finishedAt = new Date().toISOString();
        task.durationMs = Date.now() - startedMs;
      }
    } finally {
      scheduleSave();
      pruneIdleSessions(4);
      for (const resolve of waiters) resolve(task);
      waiters.clear();
    }
  })();

  return task;
}

function waitForTask(taskId, timeoutSec) {
  const task = state.tasks.find((t) => t.id === taskId);
  if (!task || task.status !== "running" || !timeoutSec || timeoutSec <= 0) {
    return Promise.resolve(task);
  }
  const entry = liveSessions.get(taskId);
  if (!entry) return Promise.resolve(task);

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      entry.waiters.delete(onDone);
      resolve(task);
    }, Math.min(timeoutSec, 120) * 1000);

    const onDone = (finishedTask) => {
      clearTimeout(timer);
      resolve(finishedTask);
    };
    entry.waiters.add(onDone);
  });
}

const server = new McpServer({
  name: "agy-dsh-troupe",
  version: "0.1.0",
});

// 1. UI Resource
registerAppResource(
  server,
  "DSH ACP Workbench",
  APP_URI,
  {
    description: "Side-pane workbench for orchestrating dsh acp workers",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false } },
  },
  async () => {
    const htmlPath =
      process.env.DSH_ACP_APP_HTML || path.join(PLUGIN_ROOT, "dist", "app.html");
    const html = fs.existsSync(htmlPath)
      ? fs.readFileSync(htmlPath, "utf8")
      : "<html><body><p>Missing dist/app.html. Run npm run build.</p></body></html>";
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
        },
      ],
    };
  },
);

// 2. Open / focus the right-side workbench
registerAppTool(
  server,
  "open_dsh_workbench",
  {
    title: "Open DSH ACP Workbench",
    description:
      "Open or update the DSH ACP right-side collaborative workbench. All arguments are optional.",
    inputSchema: {
      cwd: z.string().optional().describe("Default working directory for dsh acp"),
      role: z.enum(["be", "fe", "publish", "custom"]).optional(),
      model: z.string().optional(),
      effort: z.enum(["off", "low", "high", "max"]).optional(),
      selectedTaskId: z.string().optional(),
    },
    _meta: PANE_META,
  },
  async (args = {}) => {
    if (args.cwd) state.defaults.cwd = args.cwd;
    if (args.role) state.defaults.role = args.role;
    if (args.model) state.defaults.model = args.model;
    if (args.effort) state.defaults.effort = args.effort;
    if (args.selectedTaskId) state.selectedTaskId = args.selectedTaskId;
    scheduleSave();

    const snapshot = getAppStateSnapshot(args.selectedTaskId);
    return {
      content: [
        {
          type: "text",
          text: `DSH ACP workbench ready (cwd=${state.defaults.cwd}, role=${state.defaults.role}, model=${state.defaults.model}, effort=${state.defaults.effort}, tasks=${state.tasks.length}).`,
        },
      ],
      structuredContent: snapshot,
    };
  },
);

// 3. Dispatch a task to dsh acp (updates right-side pane state without rendering inline in chat)
server.registerTool(
  "dispatch_dsh_task",
  {
    title: "Dispatch Task to DSH ACP",
    description:
      "Send a task to the local dsh acp agent with a chosen model and reasoning effort, and display live progress in the right-side DSH ACP pane.",
    inputSchema: {
      prompt: z.string().describe("Full task prompt / dispatch instruction for dsh acp"),
      cwd: z.string().optional().describe("Working directory for dsh acp"),
      role: z
        .enum(["be", "fe", "publish", "custom"])
        .optional()
        .describe("phantom-troupe role preset"),
      model: z.string().optional().describe('Optional dsh model JSON pair, e.g. ["provider","model-id"] (defaults to dsh config)'),
      effort: z.enum(["off", "low", "high", "max"]).optional().describe("Reasoning effort level"),
      title: z.string().optional().describe("Short task title for the side pane"),
      waitSeconds: z
        .number()
        .min(0)
        .max(120)
        .optional()
        .describe("0 (default) returns immediately; >0 waits up to N seconds for completion"),
      sessionTaskId: z
        .string()
        .optional()
        .describe("Optional previous taskId to reuse its live dsh acp session"),
    },
    _meta: BOTH_VISIBLE_META,
  },
  async (args) => {
    const task = await startDshTask(args);
    const finalTask = await waitForTask(task.id, args.waitSeconds || 0);
    const snapshot = getAppStateSnapshot(finalTask.id);
    const reuseNote = args.sessionTaskId
      ? `, sessionReused=${finalTask.sessionReused}${finalTask.sessionReuseWarning ? ` (WARNING: ${finalTask.sessionReuseWarning})` : ""}`
      : "";
    return {
      content: [
        {
          type: "text",
          text:
            finalTask.status === "running"
              ? `Dispatched dsh acp task ${finalTask.id} (status=running, model=${finalTask.model}, effort=${finalTask.effort}, cwd=${finalTask.cwd}${reuseNote}). Use get_dsh_task to inspect progress/output.`
              : `dsh acp task ${finalTask.id} finished with status=${finalTask.status} (${finalTask.durationMs}ms${reuseNote}).\n\nOutput:\n${(finalTask.output || finalTask.error || "").slice(0, 3000)}`,
        },
      ],
      structuredContent: snapshot,
    };
  },
);

// 4. Get task detail (model + app)
server.registerTool(
  "get_dsh_task",
  {
    title: "Get DSH ACP Task",
    description: "Fetch status, streamed output, tool calls, and errors for a dsh acp task.",
    inputSchema: {
      taskId: z.string(),
      tailChars: z.number().min(200).max(50000).optional(),
    },
    _meta: BOTH_VISIBLE_META,
  },
  async ({ taskId, tailChars = 3000 }) => {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) {
      return {
        isError: true,
        content: [{ type: "text", text: `Task not found: ${taskId}` }],
      };
    }
    const output = task.output || "";
    const clippedOutput =
      output.length > tailChars ? `...[truncated]\n${output.slice(-tailChars)}` : output;
    const compactToolCalls = (task.toolCalls || []).map((tc) => ({
      toolCallId: tc.toolCallId,
      title: tc.title,
      kind: tc.kind,
      status: tc.status,
      filePath: tc.filePath || null,
      added: tc.added || 0,
      removed: tc.removed || 0,
      action: tc.action || null,
    }));
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ...summarizeTask(task),
              output: clippedOutput,
              toolCalls: compactToolCalls,
              stderr: task.stderr.slice(-10),
            },
            null,
            2,
          ),
        },
      ],
      structuredContent: { task },
    };
  },
);

// 5. List tasks (model + app)
server.registerTool(
  "list_dsh_tasks",
  {
    title: "List DSH ACP Tasks",
    description: "List recent dsh acp tasks and their statuses.",
    inputSchema: {
      limit: z.number().min(1).max(30).optional(),
    },
    _meta: BOTH_VISIBLE_META,
  },
  async ({ limit = 15 } = {}) => {
    const list = state.tasks.slice(0, limit).map(summarizeTask);
    return {
      content: [{ type: "text", text: JSON.stringify(list, null, 2) }],
      structuredContent: { tasks: list },
    };
  },
);

// 6. Cancel task (model + app)
server.registerTool(
  "cancel_dsh_task",
  {
    title: "Cancel DSH ACP Task",
    description: "Cancel a running dsh acp task.",
    inputSchema: {
      taskId: z.string(),
      terminate: z.boolean().optional().describe("If true, terminate the underlying dsh acp process instead of keeping the session reusable"),
    },
    _meta: BOTH_VISIBLE_META,
  },
  async ({ taskId, terminate = false }) => {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) {
      return { isError: true, content: [{ type: "text", text: `Task not found: ${taskId}` }] };
    }
    const entry = liveSessions.get(taskId);
    if (entry?.client) {
      entry.client.cancel();
      if (terminate) {
        disposeClientIfUnreferenced(taskId, entry.client);
      }
    }
    if (task.status === "running") {
      task.status = "cancelled";
      task.finishedAt = new Date().toISOString();
      scheduleSave();
    }
    return {
      content: [{ type: "text", text: `Cancelled task ${taskId} (sessionKept=${!terminate})` }],
      structuredContent: getAppStateSnapshot(taskId),
    };
  },
);

// --- App-only tools (hidden from model, called by the right-side UI) ---

server.registerTool(
  "app_get_state",
  {
    title: "App Get State",
    description: "Fetch full workbench state for the UI.",
    inputSchema: {
      selectedTaskId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ selectedTaskId } = {}) => {
    if (selectedTaskId) {
      state.selectedTaskId = selectedTaskId;
      scheduleSave();
    }
    const snapshot = getAppStateSnapshot(selectedTaskId);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: snapshot,
    };
  },
);

server.registerTool(
  "app_probe_catalog",
  {
    title: "App Probe DSH Catalog",
    description: "Probe dsh acp for live model and reasoning_effort options.",
    inputSchema: {
      cwd: z.string().optional(),
      model: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cwd, model } = {}) => {
    const targetCwd = cwd || state.defaults.cwd || os.homedir();
    const res = await probeDshCatalog(targetCwd, model || state.defaults.model);
    state.catalog = {
      probedAt: new Date().toISOString(),
      agentInfo: res.agentInfo,
      configOptions: res.configOptions,
    };
    scheduleSave();
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: getAppStateSnapshot(),
    };
  },
);

server.registerTool(
  "app_dispatch_task",
  {
    title: "App Dispatch Task",
    description: "Dispatch a task to dsh acp from the right-side UI.",
    inputSchema: {
      prompt: z.string(),
      cwd: z.string().optional(),
      role: z.enum(["be", "fe", "publish", "custom"]).optional(),
      model: z.string().optional(),
      effort: z.enum(["off", "low", "high", "max"]).optional(),
      title: z.string().optional(),
      sessionTaskId: z.string().optional(),
      autoApprove: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const task = await startDshTask(args);
    return {
      content: [{ type: "text", text: `Started ${task.id}` }],
      structuredContent: getAppStateSnapshot(task.id),
    };
  },
);

server.registerTool(
  "app_set_defaults",
  {
    title: "App Set Defaults",
    description: "Persist user-selected defaults (cwd, role, model, effort, autoApprove).",
    inputSchema: {
      cwd: z.string().optional(),
      role: z.enum(["be", "fe", "publish", "custom"]).optional(),
      model: z.string().optional(),
      effort: z.enum(["off", "low", "high", "max"]).optional(),
      autoApprove: z.boolean().optional(),
      selectedTaskId: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    if (args.cwd !== undefined) state.defaults.cwd = args.cwd;
    if (args.role !== undefined) state.defaults.role = args.role;
    if (args.model !== undefined) state.defaults.model = args.model;
    if (args.effort !== undefined) state.defaults.effort = args.effort;
    if (args.autoApprove !== undefined) {
      state.defaults.autoApprove = args.autoApprove;
      for (const [, sess] of liveSessions) {
        if (sess?.client) sess.client.autoApprove = args.autoApprove;
      }
    }
    if (args.selectedTaskId !== undefined) state.selectedTaskId = args.selectedTaskId;
    scheduleSave();
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: getAppStateSnapshot(args.selectedTaskId),
    };
  },
);

server.registerTool(
  "app_clear_history",
  {
    title: "App Clear History",
    description: "Clear finished tasks from history.",
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    state.tasks = state.tasks.filter((t) => t.status === "running");
    state.selectedTaskId = state.tasks[0]?.id || null;
    scheduleSave();
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: getAppStateSnapshot(),
    };
  },
);

server.registerTool(
  "app_close_task",
  {
    title: "App Close Task",
    description: "Close and remove a single dsh acp session/task from the tab bar.",
    inputSchema: {
      taskId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ taskId }) => {
    const entry = liveSessions.get(taskId);
    if (entry?.client) {
      entry.client.cancel();
      disposeClientIfUnreferenced(taskId, entry.client);
    }
    state.tasks = state.tasks.filter((t) => t.id !== taskId);
    if (state.selectedTaskId === taskId) {
      state.selectedTaskId = state.tasks[0]?.id || null;
    }
    scheduleSave();
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: getAppStateSnapshot(),
    };
  },
);

server.registerTool(
  "app_list_skills",
  {
    title: "App List Skills",
    description: "List available skills in workspace and global .agents/skills.",
    inputSchema: {
      cwd: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ cwd } = {}) => {
    const skills = listAvailableSkills(cwd || state.defaults.cwd);
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { skills },
    };
  },
);

server.registerTool(
  "app_resolve_permission",
  {
    title: "App Resolve Permission",
    description: "Resolve a pending ACP permission request.",
    inputSchema: {
      permId: z.string(),
      optionId: z.string().nullable().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ permId, optionId = null }) => {
    const entry = pendingPermissions.get(permId);
    if (entry) {
      pendingPermissions.delete(permId);
      entry.resolve(optionId);
    }
    return {
      content: [{ type: "text", text: "ok" }],
      structuredContent: getAppStateSnapshot(entry?.taskId),
    };
  },
);

server.registerTool(
  "app_pick_directory",
  {
    title: "App Pick Directory",
    description: "Open a native folder picker dialog on the host machine and set defaults.cwd.",
    inputSchema: {
      initialCwd: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ initialCwd } = {}) => {
    const startDir =
      initialCwd && fs.existsSync(initialCwd)
        ? initialCwd
        : state.defaults.cwd && fs.existsSync(state.defaults.cwd)
          ? state.defaults.cwd
          : os.homedir();

    if (process.platform !== "darwin") {
      return {
        isError: true,
        content: [{ type: "text", text: `Native folder picker unsupported on ${process.platform}` }],
      };
    }

    const picked = await new Promise((resolve, reject) => {
      execFile(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          "set startPosix to item 1 of argv",
          "-e",
          'tell application "System Events"',
          "-e",
          "activate",
          "-e",
          'set chosenFolder to choose folder with prompt "选择 DSH ACP 工作目录" default location (POSIX file startPosix)',
          "-e",
          "end tell",
          "-e",
          "return POSIX path of chosenFolder",
          "-e",
          "end run",
          "--",
          startDir,
        ],
        { timeout: 120000 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = `${err.message || ""} ${stderr || ""}`;
            if (msg.includes("-128") || msg.includes("User canceled") || err.code === 1) {
              resolve(null);
              return;
            }
            reject(err);
            return;
          }
          const raw = (stdout || "").trim();
          const cleaned = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
          resolve(cleaned || null);
        },
      );
    });

    if (!picked) {
      return {
        content: [{ type: "text", text: "cancelled" }],
        structuredContent: { cancelled: true },
      };
    }

    state.defaults.cwd = picked;
    scheduleSave();
    return {
      content: [{ type: "text", text: picked }],
      structuredContent: { ...getAppStateSnapshot(), picked },
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
