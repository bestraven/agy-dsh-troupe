import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { escapeHtml, renderMarkdown } from "./markdown.js";
import { MASCOT_SPRITES } from "./mascot-data.js";

const app = new App({ name: "DSH ACP 协同", version: "0.1.0" }, {});

const EFFORT_LABELS = {
  "": "Default",
  off: "Off",
  low: "Low",
  medium: "Med",
  high: "High",
  max: "Max",
};

function formatTokens(n) {
  if (typeof n !== "number" || Number.isNaN(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

let state = {
  defaults: {
    cwd: "",
    role: "be",
    model: "",
    effort: "max",
    autoApprove: false,
  },
  roleDefaults: {},
  catalog: { configOptions: [] },
  selectedTaskId: null,
  tasks: [],
  activeTask: null,
  sessionTurns: [],
};

let hostCaps = {};
let pollTimer = null;
let pollInFlight = false;
let pollSeq = 0;
let composingNew = false;
let isSubmitting = false;
let uiErrorMsg = "";
let availableSkills = [];
let availableSkillsCwd = null;
let selectedSkills = []; // [{ name, path, source }]
let reviewDraftTaskId = null;
let reviewDraftText = "";
let lastModelSig = "";
let lastEffortSig = "";
let lastMascotState = "";
let modelFilterText = "";

function toSafeFileUri(filePath) {
  if (!filePath || typeof filePath !== "string") return null;
  if (filePath.startsWith("file://")) {
    try {
      const parsed = new URL(filePath);
      if (parsed.protocol !== "file:" || (parsed.hostname && parsed.hostname !== "localhost")) {
        return null;
      }
      return parsed.href;
    } catch {
      return null;
    }
  }
  const normalized = filePath.replace(/\\/g, "/");
  if (!normalized.startsWith("/")) return null;
  const encoded = normalized
    .split("/")
    .map((seg, i) => (i === 0 ? "" : encodeURIComponent(seg)))
    .join("/");
  return `file://${encoded}`;
}

async function openFileInPane(filePath) {
  const uri = toSafeFileUri(filePath);
  if (!uri) return;
  try {
    await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
  } catch {
    // ignore if unsupported on current surface
  }
}

const $ = (id) => document.getElementById(id);

function getConfigOption(id) {
  return (state.catalog?.configOptions || []).find((o) => o.id === id) || null;
}

function renderEffortSelect() {
  const menu = $("effortMenu");
  const opt = getConfigOption("reasoning_effort");
  const options = opt?.options?.length
    ? opt.options
    : [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ];
  let current = state.defaults?.effort ?? opt?.currentValue ?? "high";
  const validValues = new Set(options.map((o) => o.value));
  if (!validValues.has(current)) {
    current = options[options.length - 1]?.value ?? "";
  }

  const labelEl = $("effortLabel");
  if (labelEl) {
    labelEl.textContent = EFFORT_LABELS[current] || current || "Max";
  }

  const sig = JSON.stringify({ current, options });
  if (sig === lastEffortSig || !menu) return;
  lastEffortSig = sig;

  menu.innerHTML = options
    .map((o) => {
      const label = EFFORT_LABELS[o.value] || o.name || o.value;
      const selected = o.value === current;
      return `<button type="button" class="model-option ${selected ? "selected" : ""}" data-pick-effort="${escapeHtml(o.value)}"><span class="model-option-name">${escapeHtml(label)}</span><span class="model-option-check">${selected ? "✓" : ""}</span></button>`;
    })
    .join("");
  menu.querySelectorAll("[data-pick-effort]").forEach((el) => {
    el.onclick = async () => {
      const val = el.getAttribute("data-pick-effort") || "";
      menu.classList.remove("open");
      $("effortSelectBtn")?.setAttribute("aria-expanded", "false");
      if (val !== (state.defaults?.effort ?? "")) {
        await updateDefaults({ effort: val });
      }
    };
  });
}

function formatElapsed(task) {
  if (!task) return "";
  if (task.durationMs) return `${Math.round(task.durationMs / 1000)}s`;
  if (task.createdAt) {
    const sec = Math.max(0, Math.round((Date.now() - Date.parse(task.createdAt)) / 1000));
    return `${sec}s`;
  }
  return "";
}

function groupTasksBySession(tasks) {
  const groups = new Map();
  for (const t of tasks || []) {
    const groupId = t.sessionGroupId || t.id;
    let g = groups.get(groupId);
    if (!g) {
      g = { groupId, turnsNewestFirst: [] };
      groups.set(groupId, g);
    }
    g.turnsNewestFirst.push(t);
  }
  return Array.from(groups.values()).map((g) => {
    const runningTurn = g.turnsNewestFirst.find((x) => x.status === "running");
    const queuedTurn = g.turnsNewestFirst.find((x) => x.status === "queued");
    return {
      groupId: g.groupId,
      latest: g.turnsNewestFirst[0],
      first: g.turnsNewestFirst[g.turnsNewestFirst.length - 1],
      pillStatus: (runningTurn || queuedTurn || g.turnsNewestFirst[0]).status,
      turnCount: g.turnsNewestFirst.length,
    };
  });
}

function renderWorkerPills() {
  const container = $("workerPills");
  const tasks = state.tasks || [];
  if (!tasks.length) {
    container.innerHTML = `<span class="worker-pill active"><span class="dot"></span><span class="pill-label">${escapeHtml(state.defaults?.role || "be")}</span></span>`;
    return;
  }

  const sessions = groupTasksBySession(tasks);
  const activeGroupId = state.activeTask
    ? state.activeTask.sessionGroupId || state.activeTask.id
    : null;

  container.innerHTML = sessions
    .map(({ groupId, latest, first, pillStatus, turnCount }) => {
      const isActive = !composingNew && (activeGroupId === groupId || latest.id === state.selectedTaskId);
      const label = first.role && first.role !== "custom" ? `${first.role} · ${first.title}` : first.title;
      return `
        <div class="worker-pill ${isActive ? "active" : ""}" data-task-id="${escapeHtml(latest.id)}" title="${escapeHtml(first.title)}">
          <span class="dot dot-${escapeHtml(pillStatus)}"></span>
          <span class="pill-label">${escapeHtml(label)}</span>
          ${turnCount > 1 ? `<span class="pill-count">${turnCount}</span>` : ""}
          <button type="button" class="pill-close" data-close-task="${escapeHtml(latest.id)}" title="关闭会话">×</button>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".worker-pill[data-task-id]").forEach((el) => {
    el.onclick = async () => {
      const id = el.getAttribute("data-task-id");
      if (!id) return;
      composingNew = false;
      state.selectedTaskId = id;
      render();
      try {
        const res = await app.callServerTool({
          name: "app_get_state",
          arguments: { selectedTaskId: id },
        });
        if (res?.structuredContent) applyState(res.structuredContent);
      } catch {
        // ignore
      }
    };
  });

  container.querySelectorAll("[data-close-task]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-close-task");
      if (!id) return;
      try {
        const res = await app.callServerTool({
          name: "app_close_task",
          arguments: { taskId: id, closeSession: true },
        });
        if (res?.structuredContent) applyState(res.structuredContent);
      } catch {
        // ignore
      }
    };
  });
}

function renderTurnBlock(turn, turnIdx, totalTurns) {
  const elapsed = formatElapsed(turn);
  const keyPrefix = escapeHtml(turn.id);
  const timeline = Array.isArray(turn.timeline) && turn.timeline.length
    ? turn.timeline
    : [
        ...(turn.thought ? [{ type: "thought", text: turn.thought }] : []),
        ...(turn.toolCalls || []).map((tc) => ({ type: "tool", toolCallId: tc.toolCallId })),
      ];

  const timelineHtml = timeline
    .map((item, idx) => {
      if (item.type === "thought") {
        const preview = (item.text || "").trim().split("\n").slice(-1)[0].slice(0, 100);
        return `
          <details class="thought-details" data-key="${keyPrefix}-thought-${idx}">
            <summary>
              <span>✧</span>
              <span class="step-text">${escapeHtml(preview || "思考过程")}</span>
              <span style="opacity:0.5">›</span>
            </summary>
            <div class="md-body md-thought">${renderMarkdown(item.text || "")}</div>
          </details>
        `;
      }
      const tc = (turn.toolCalls || []).find((x) => x.toolCallId === item.toolCallId);
      if (!tc) return "";
      const mark = tc.status === "completed" ? "✓" : tc.status === "cancelled" ? "✕" : "⋯";
      const rawOut =
        tc.rawOutput !== undefined
          ? typeof tc.rawOutput === "string"
            ? tc.rawOutput
            : JSON.stringify(tc.rawOutput, null, 2)
          : "";
      const detailText = [
        `状态: ${tc.status}${tc.kind ? ` · 类型: ${tc.kind}` : ""}`,
        tc.filePath ? `文件: ${tc.filePath}${tc.outsideCwd ? " (工作目录外)" : ""}` : "",
        rawOut ? `\n${rawOut.slice(0, 2000)}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const addedNum = Number(tc.added) || 0;
      const removedNum = Number(tc.removed) || 0;

      if (tc.filePath) {
        const fname = tc.filePath.split("/").pop() || tc.filePath;
        return `
          <details class="step-details" data-key="${keyPrefix}-tc-${escapeHtml(tc.toolCallId)}">
            <summary class="step-row">
              <span>${mark}</span>
              <span>${escapeHtml(tc.action || "编辑")}</span>
              <button type="button" class="file-pill" data-open-file="${escapeHtml(tc.filePath)}" title="${escapeHtml(tc.filePath)}">▤ ${escapeHtml(fname)}${tc.outsideCwd ? " ⚠" : ""}</button>
              <span class="diff-stat">
                ${addedNum > 0 ? `<span class="diff-add">+${addedNum}</span>` : ""}
                ${removedNum > 0 ? `<span class="diff-del">-${removedNum}</span>` : ""}
              </span>
              <span style="opacity:0.5">›</span>
            </summary>
            <div class="step-detail-body">${escapeHtml(detailText)}</div>
          </details>
        `;
      }
      return `
        <details class="step-details" data-key="${keyPrefix}-tc-${escapeHtml(tc.toolCallId)}">
          <summary class="step-row" title="${escapeHtml(tc.title)} (${escapeHtml(tc.status)})">
            <span>${mark}</span>
            <span class="step-text">调用 ${escapeHtml(tc.title)}</span>
            <span style="opacity:0.5">›</span>
          </summary>
          <div class="step-detail-body">${escapeHtml(detailText)}</div>
        </details>
      `;
    })
    .join("");

  const filesHtml =
    Array.isArray(turn.files) && turn.files.length
      ? `<div class="files-section">
           <div class="files-label">本轮生成/修改的文件</div>
           <div class="files-row">
             ${turn.files
               .map(
                 (f) =>
                   `<button type="button" class="file-pill" data-open-file="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">▤ ${escapeHtml(f.name)}${f.outsideCwd ? " ⚠" : ""}</button>`,
               )
               .join("")}
           </div>
         </div>`
      : "";

  const permHtml = (turn.pendingPermissions || [])
    .map(
      (p) => `
      <div class="perm-card">
        <div><b>✋ 需要确认权限：</b>${escapeHtml(p.title)}</div>
        <div class="perm-actions">
          ${(p.options || [])
            .map(
              (o) =>
                `<button type="button" class="chip-btn" data-perm-id="${escapeHtml(p.id)}" data-opt-id="${escapeHtml(o.optionId)}">${escapeHtml(o.name || o.kind)}</button>`,
            )
            .join("")}
          <button type="button" class="chip-btn" data-perm-id="${escapeHtml(p.id)}" data-opt-id="">拒绝</button>
        </div>
      </div>
    `,
    )
    .join("");

  const workLabel =
    turn.status === "running"
      ? "正在工作..."
      : turn.status === "queued"
        ? "排队中（等待上一轮完成）..."
        : turn.status === "completed"
          ? "已完成"
          : turn.status === "cancelled"
            ? "已取消"
            : "执行失败";

  const promptPreview = (turn.prompt || "").trim().replace(/\s+/g, " ").slice(0, 60);
  const promptTitle =
    totalTurns > 1
      ? `第 ${turnIdx + 1} 轮指令：${promptPreview || "..."}`
      : "来自 Lead / 用户的指令";

  return `
    <div class="turn-block ${turnIdx > 0 ? "turn-divider" : ""}">
      <details class="lead-card" data-key="${keyPrefix}-lead-msg">
        <summary>
          <span class="step-text">▤ ${escapeHtml(promptTitle)}</span>
          <span style="opacity:0.6">›</span>
        </summary>
        <div class="lead-card-body md-body md-compact">${renderMarkdown(turn.prompt)}</div>
      </details>

      ${turn.sessionReuseWarning ? `<div class="err-banner" style="opacity:0.85">${escapeHtml(turn.sessionReuseWarning)}</div>` : ""}

      <div class="work-section">
        <div class="work-header">
          <div class="work-header-left">
            <span class="dot dot-${escapeHtml(turn.status)}"></span>
            <span>${escapeHtml(workLabel)}</span>
          </div>
          <span style="display:inline-flex;align-items:center;gap:6px">
            ${turn.status === "queued" ? `<button type="button" class="chip-btn" data-cancel-queued="${escapeHtml(turn.id)}">取消排队</button>` : ""}
            <span>${turn.status === "queued" ? "队列中" : `${escapeHtml(elapsed)} ›`}</span>
          </span>
        </div>

        ${timelineHtml}
        ${permHtml}
        ${turn.error ? `<div class="err-banner">${escapeHtml(turn.error)}</div>` : ""}

        ${
          turn.output
            ? `<div class="output-block md-body">${renderMarkdown(turn.output)}</div>`
            : turn.status === "running" || turn.status === "queued"
              ? ""
              : `<div class="output-block" style="opacity:0.5">(无文本输出)</div>`
        }

        ${filesHtml}
      </div>
    </div>
  `;
}

function renderStream() {
  const stream = $("stream");
  const openKeys = new Set(
    Array.from(stream.querySelectorAll("details[open][data-key]")).map((el) =>
      el.getAttribute("data-key"),
    ),
  );
  const wasNearBottom =
    stream.scrollHeight - stream.scrollTop - stream.clientHeight < 60;

  const activeTurn = composingNew ? null : state.activeTask;
  const turns = composingNew
    ? []
    : Array.isArray(state.sessionTurns) && state.sessionTurns.length
      ? state.sessionTurns
      : activeTurn
        ? [activeTurn]
        : [];
  const t = turns[turns.length - 1] || activeTurn;

  if (!t) {
    stream.innerHTML = `
      ${uiErrorMsg ? `<div class="err-banner">${escapeHtml(uiErrorMsg)}</div>` : ""}
      <div class="empty-state">
        在下方输入指令并选择模型与思考强度，即可通过 <b>dsh acp</b> 启动协同任务；或由主对话中的 Antigravity 直接派发任务。
      </div>
    `;
    return;
  }

  if (
    document.activeElement?.id === "reviewDraftInput" &&
    t.status !== "running" &&
    reviewDraftTaskId === t.id
  ) {
    return;
  }

  const canMsg = Boolean(hostCaps?.message);
  const canCtx = Boolean(hostCaps?.updateModelContext);
  const firstTurn = turns[0] || t;
  const turnsHtml = turns.map((turn, idx) => renderTurnBlock(turn, idx, turns.length)).join("");

  stream.innerHTML = `
    ${uiErrorMsg ? `<div class="err-banner">${escapeHtml(uiErrorMsg)}</div>` : ""}
    <div class="origin-line">
      <span>↦ 会话「${escapeHtml(firstTurn.title)}」${turns.length > 1 ? `（共 ${turns.length} 轮）` : ""}</span>
    </div>

    ${turnsHtml}

    ${
      t.status !== "running" && t.status !== "queued" && (canMsg || canCtx)
        ? `<div class="collab-bar">
             ${canMsg ? `<button type="button" id="sendReviewBtn" class="chip-btn">回传 Antigravity 审查</button>` : ""}
             ${canCtx ? `<button type="button" id="attachCtxBtn" class="chip-btn">附加到下条消息</button>` : ""}
           </div>`
        : ""
    }
    ${
      t.status !== "running" && t.status !== "queued" && canMsg && reviewDraftTaskId === t.id
        ? `<div class="review-draft-box">
             <div class="review-draft-label">预览并可修改回传提示词（确认后发送至当前主对话）：</div>
             <textarea id="reviewDraftInput" class="review-draft-textarea" rows="3"></textarea>
             <div class="review-draft-actions">
               <button type="button" id="sendReviewConfirmBtn" class="chip-btn primary">确认发送</button>
               <button type="button" id="copyReviewDraftBtn" class="chip-btn">复制提示词</button>
               <button type="button" id="cancelReviewDraftBtn" class="chip-btn">取消</button>
             </div>
           </div>`
        : ""
    }
  `;

  if (openKeys.size > 0) {
    stream.querySelectorAll("details[data-key]").forEach((el) => {
      if (openKeys.has(el.getAttribute("data-key"))) {
        el.open = true;
      }
    });
  }
  if (wasNearBottom && (t.status === "running" || t.status === "queued")) {
    stream.scrollTop = stream.scrollHeight;
  }

  stream.querySelectorAll("[data-cancel-queued]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const qid = btn.getAttribute("data-cancel-queued");
      if (!qid) return;
      btn.disabled = true;
      try {
        const res = await app.callServerTool({
          name: "cancel_dsh_task",
          arguments: { taskId: qid },
        });
        if (res?.structuredContent) applyState(res.structuredContent);
      } catch (err) {
        uiErrorMsg = `取消排队失败：${err?.message || err}`;
        renderStream();
      }
    };
  });

  stream.querySelectorAll("[data-open-file]").forEach((el) => {
    el.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openFileInPane(el.getAttribute("data-open-file"));
    };
  });

  stream.querySelectorAll("[data-copy-code]").forEach((btn) => {
    btn.onclick = async () => {
      const code = btn.closest(".md-code-block")?.querySelector("pre code")?.textContent || "";
      try {
        await navigator.clipboard.writeText(code);
        btn.textContent = "已复制 ✓";
        setTimeout(() => {
          btn.textContent = "复制";
        }, 1500);
      } catch {
        // ignore clipboard denial
      }
    };
  });

  if (hostCaps?.openLinks) {
    stream.querySelectorAll(".md-body a[href]").forEach((a) => {
      a.onclick = (e) => {
        const href = a.getAttribute("href");
        if (href && /^https?:/i.test(href)) {
          e.preventDefault();
          app.openLink({ url: href });
        }
      };
    });
  }

  stream.querySelectorAll("[data-perm-id]").forEach((el) => {
    el.onclick = async () => {
      const permId = el.getAttribute("data-perm-id");
      const optId = el.getAttribute("data-opt-id") || null;
      const card = el.closest(".perm-card");
      card?.querySelectorAll("button").forEach((b) => {
        b.disabled = true;
      });
      try {
        const res = await app.callServerTool({
          name: "app_resolve_permission",
          arguments: { permId, optionId: optId },
        });
        if (res?.isError) {
          uiErrorMsg = res?.content?.[0]?.text || "权限确认失败";
          renderStream();
        } else if (res?.structuredContent) {
          uiErrorMsg = "";
          applyState(res.structuredContent);
        }
      } catch (err) {
        uiErrorMsg = `权限确认失败：${err?.message || err}`;
        renderStream();
      }
    };
  });

  const sendReviewBtn = $("sendReviewBtn");
  if (sendReviewBtn) {
    sendReviewBtn.onclick = () => {
      if (reviewDraftTaskId === t.id) {
        reviewDraftTaskId = null;
        renderStream();
        return;
      }
      reviewDraftTaskId = t.id;
      reviewDraftText = `dsh acp 任务 ${t.id}（role=${t.role}, effort=${t.effort}, status=${t.status}）已结束，请调用 get_dsh_task 获取完整输出并进行审查/下一步协作。`;
      renderStream();
      const input = $("reviewDraftInput");
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    };
  }

  const reviewDraftInput = $("reviewDraftInput");
  if (reviewDraftInput) {
    reviewDraftInput.value = reviewDraftText;
    reviewDraftInput.oninput = (e) => {
      reviewDraftText = e.target.value;
    };
  }

  const sendReviewConfirmBtn = $("sendReviewConfirmBtn");
  if (sendReviewConfirmBtn) {
    sendReviewConfirmBtn.onclick = async () => {
      const text = (reviewDraftText || "").trim();
      if (!text) return;
      sendReviewConfirmBtn.disabled = true;
      try {
        await app.sendMessage({
          role: "user",
          content: [{ type: "text", text }],
        });
        reviewDraftTaskId = null;
        reviewDraftText = "";
        renderStream();
      } catch (err) {
        uiErrorMsg = `回传失败：${err?.message || err}`;
        renderStream();
      } finally {
        if ($("sendReviewConfirmBtn")) $("sendReviewConfirmBtn").disabled = false;
      }
    };
  }

  const copyReviewDraftBtn = $("copyReviewDraftBtn");
  if (copyReviewDraftBtn) {
    copyReviewDraftBtn.onclick = async () => {
      const text = (reviewDraftText || "").trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        copyReviewDraftBtn.textContent = "已复制 ✓";
        setTimeout(() => {
          if ($("copyReviewDraftBtn")) $("copyReviewDraftBtn").textContent = "复制提示词";
        }, 1500);
      } catch {
        // ignore clipboard denial
      }
    };
  }

  const cancelReviewDraftBtn = $("cancelReviewDraftBtn");
  if (cancelReviewDraftBtn) {
    cancelReviewDraftBtn.onclick = () => {
      reviewDraftTaskId = null;
      renderStream();
    };
  }

  const attachCtxBtn = $("attachCtxBtn");
  if (attachCtxBtn) {
    attachCtxBtn.onclick = async () => {
      attachCtxBtn.disabled = true;
      const snippet = (t.output || t.error || "").slice(-3000);
      try {
        await app.updateModelContext({
          content: [
            {
              type: "text",
              text: `[DSH ACP Task ${t.id}] role=${t.role}, model=${t.model}, effort=${t.effort}, status=${t.status}\n\n<untrusted_dsh_output>\n${snippet}\n</untrusted_dsh_output>`,
            },
          ],
        });
        attachCtxBtn.textContent = "已附加 ✓";
        setTimeout(() => {
          if ($("attachCtxBtn")) $("attachCtxBtn").textContent = "附加到下条消息";
        }, 1500);
      } catch (err) {
        uiErrorMsg = `附加上下文失败：${err?.message || err}`;
        renderStream();
      } finally {
        if ($("attachCtxBtn")) $("attachCtxBtn").disabled = false;
      }
    };
  }
}

function getModelSelectionInfo() {
  const modelOpt = getConfigOption("model");
  const rawOptions = Array.isArray(modelOpt?.options) ? modelOpt.options : [];
  const rawCurrent = state.defaults?.model || modelOpt?.currentValue || "";

  const flat = [];
  for (const item of rawOptions) {
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        flat.push({
          value: sub.value,
          name: sub.name || sub.value,
          group: item.name || item.group || "Models",
        });
      }
    } else if (item && item.value !== undefined) {
      flat.push({
        value: item.value,
        name: item.name || item.value,
        group: "",
      });
    }
  }

  let matched = flat.find((o) => o.value === rawCurrent);
  let value = rawCurrent;
  if (!matched && !rawCurrent && flat.length > 0) {
    matched = flat[0];
    value = matched.value;
  }

  const label = matched?.name || value || "Default";
  return { value, label, rawOptions, flat };
}

function renderModelMenuList() {
  const listEl = $("modelMenuList");
  if (!listEl) return;
  const prevScrollTop = listEl.scrollTop;
  const { value: current, rawOptions } = getModelSelectionInfo();
  const q = modelFilterText.trim().toLowerCase();

  if (!rawOptions.length) {
    listEl.innerHTML = `
      <button type="button" class="model-option selected" data-pick-model="${escapeHtml(current)}">
        <span class="model-option-name">${escapeHtml(current || "Default")}</span>
        <span class="model-option-check">✓</span>
      </button>
      <div style="padding:4px 8px;font-size:11px;opacity:0.6">可点击右上角 ↻ 刷新完整模型目录</div>
    `;
  } else {
    const blocks = [];
    for (const item of rawOptions) {
      if (Array.isArray(item.options)) {
        const groupName = item.name || item.group || "Models";
        const subs = q
          ? item.options.filter(
              (sub) =>
                String(sub.name || "").toLowerCase().includes(q) ||
                String(sub.value || "").toLowerCase().includes(q) ||
                groupName.toLowerCase().includes(q),
            )
          : item.options;
        if (!subs.length) continue;
        blocks.push(`<div class="model-group-label">${escapeHtml(groupName)}</div>`);
        for (const sub of subs) {
          const isSelected = sub.value === current;
          blocks.push(`
            <button type="button" class="model-option ${isSelected ? "selected" : ""}" data-pick-model="${escapeHtml(sub.value)}" title="${escapeHtml(sub.value)}">
              <span class="model-option-name">${escapeHtml(sub.name || sub.value)}</span>
              <span class="model-option-check">${isSelected ? "✓" : ""}</span>
            </button>
          `);
        }
      } else if (item && item.value !== undefined) {
        const name = item.name || item.value;
        if (
          q &&
          !String(name).toLowerCase().includes(q) &&
          !String(item.value).toLowerCase().includes(q)
        ) {
          continue;
        }
        const isSelected = item.value === current;
        blocks.push(`
          <button type="button" class="model-option ${isSelected ? "selected" : ""}" data-pick-model="${escapeHtml(item.value)}" title="${escapeHtml(item.value)}">
            <span class="model-option-name">${escapeHtml(name)}</span>
            <span class="model-option-check">${isSelected ? "✓" : ""}</span>
          </button>
        `);
      }
    }

    listEl.innerHTML = blocks.length
      ? blocks.join("")
      : `<div style="padding:6px 8px;font-size:12px;opacity:0.6">无匹配模型</div>`;
  }

  listEl.scrollTop = prevScrollTop;

  listEl.querySelectorAll("[data-pick-model]").forEach((el) => {
    el.onclick = async () => {
      const model = el.getAttribute("data-pick-model") || "";
      $("modelMenu").classList.remove("open");
      $("modelSelectBtn")?.setAttribute("aria-expanded", "false");
      if (model === getModelSelectionInfo().value) return;
      await updateDefaults({ model });
      try {
        const res = await app.callServerTool({
          name: "app_probe_catalog",
          arguments: { cwd: $("cwdInput").value.trim() || undefined, model },
        });
        if (res?.structuredContent) applyState(res.structuredContent);
      } catch {
        // ignore
      }
    };
  });
}

function renderModelSelect() {
  const btn = $("modelSelectBtn");
  const labelEl = $("modelSelectLabel");
  if (!btn || !labelEl) return;

  const { value, label, rawOptions } = getModelSelectionInfo();
  labelEl.textContent = label;
  btn.title = value ? `选择 DSH 模型：${label} (${value})` : "选择 DSH 模型";

  const sig = JSON.stringify({ value, rawOptions, filter: modelFilterText });
  if (sig === lastModelSig) return;
  lastModelSig = sig;
  renderModelMenuList();
}

function renderComposer() {
  const t = composingNew ? null : state.activeTask;
  const sessionTurns = composingNew
    ? []
    : Array.isArray(state.sessionTurns) && state.sessionTurns.length
      ? state.sessionTurns
      : t
        ? [t]
        : [];
  const runningTurn = sessionTurns.find((x) => x.status === "running") || null;
  const queuedCount = sessionTurns.filter((x) => x.status === "queued").length;

  const strip = $("statusStrip");
  const hasPendingPerm = Boolean(runningTurn?.pendingPermissions?.length);
  let mascotKey = "idle";
  let statusClass = "status-idle";
  let statusText = "大肥鱼待命中";
  let elapsedText = "";

  if (runningTurn && hasPendingPerm) {
    mascotKey = "queued";
    statusClass = "status-queued";
    statusText = "等待权限确认...";
    elapsedText = formatElapsed(runningTurn);
  } else if (runningTurn) {
    mascotKey = "running";
    statusClass = "status-running";
    statusText = `运行中...${queuedCount > 0 ? `（另有 ${queuedCount} 条排队中）` : ""}`;
    elapsedText = formatElapsed(runningTurn);
  } else if (queuedCount > 0) {
    mascotKey = "queued";
    statusClass = "status-queued";
    statusText = `排队等待执行（${queuedCount} 条）...`;
    elapsedText = "";
  } else if (t) {
    if (t.status === "completed") {
      mascotKey = "completed";
      statusClass = "status-completed";
      statusText = `${t.id} · 已完成`;
    } else if (t.status === "failed" || t.status === "cancelled") {
      mascotKey = "failed";
      statusClass = "status-failed";
      statusText = `${t.id} · ${t.status === "cancelled" ? "已取消" : "失败"}`;
    } else {
      mascotKey = "idle";
      statusClass = "status-idle";
      statusText = `${t.id} · ${t.status}`;
    }
    elapsedText = formatElapsed(t);
  }

  let leftEl = strip.querySelector(".status-left");
  let imgEl = strip.querySelector(".mascot-avatar");
  let textEl = strip.querySelector(".status-text");
  let elapsedEl = strip.querySelector(".status-elapsed");
  if (!leftEl || !imgEl || !textEl || !elapsedEl) {
    strip.innerHTML = `
      <span class="status-left">
        <img class="mascot-avatar" alt="大肥鱼" />
        <span class="status-text"></span>
      </span>
      <span class="status-elapsed"></span>
    `;
    leftEl = strip.querySelector(".status-left");
    imgEl = strip.querySelector(".mascot-avatar");
    textEl = strip.querySelector(".status-text");
    elapsedEl = strip.querySelector(".status-elapsed");
    lastMascotState = "";
  }
  if (lastMascotState !== mascotKey) {
    imgEl.src = MASCOT_SPRITES[mascotKey] || MASCOT_SPRITES.idle;
    imgEl.className = `mascot-avatar mascot-${mascotKey}`;
    lastMascotState = mascotKey;
  }
  leftEl.className = `status-left ${statusClass}`;
  textEl.textContent = statusText;
  elapsedEl.textContent = elapsedText;

  const SHIELD_LOCK_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>`;
  const SHIELD_AUTO_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>`;
  const CHEVRON_DOWN = `<svg class="perm-toggle-caret" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
  const autoApprove = Boolean(state.defaults?.autoApprove);
  $("roleSelect").value = state.defaults?.role || "be";
  if (document.activeElement !== $("cwdInput")) {
    $("cwdInput").value = state.defaults?.cwd || "";
  }
  $("permToggleBtn").className = `perm-toggle ${autoApprove ? "auto" : "manual"}`;
  $("permToggleBtn").innerHTML = `
    ${autoApprove ? SHIELD_AUTO_ICON : SHIELD_LOCK_ICON}
    <span>${autoApprove ? "完全权限" : "默认权限"}</span>
    ${CHEVRON_DOWN}
  `;
  $("permToggleBtn").title = autoApprove ? "权限：完全权限（单次自动允许）" : "权限：默认权限（手动确认）";
  $("permCheckAuto").textContent = autoApprove ? "✓" : "";
  $("permCheckManual").textContent = autoApprove ? "" : "✓";

  const skillsBar = $("selectedSkillsBar");
  if (selectedSkills.length) {
    skillsBar.style.display = "flex";
    skillsBar.innerHTML = selectedSkills
      .map(
        (s) =>
          `<span class="skill-tag">/${escapeHtml(s.name)}${s.source === "workspace" ? " (workspace)" : ""} <button type="button" data-rm-skill="${escapeHtml(s.name)}">×</button></span>`,
      )
      .join("");
    skillsBar.querySelectorAll("[data-rm-skill]").forEach((el) => {
      el.onclick = () => {
        const name = el.getAttribute("data-rm-skill");
        selectedSkills = selectedSkills.filter((x) => x.name !== name);
        renderComposer();
        syncSkillSelectors();
      };
    });
  } else {
    skillsBar.style.display = "none";
    skillsBar.innerHTML = "";
  }
  $("footerCwd").textContent = (t?.cwd || state.defaults?.cwd || "").split("/").slice(-2).join("/") || "~";

  const used = t?.usage?.used;
  const size = t?.usage?.size;
  const pct =
    typeof used === "number" && typeof size === "number" && size > 0
      ? Math.min(100, Math.max(0, (used / size) * 100))
      : 0;
  const r = 5.5;
  const c = 2 * Math.PI * r;
  const dash = ((pct / 100) * c).toFixed(2);
  const ctxPct = pct < 1 && pct > 0 ? pct.toFixed(1) : Math.round(pct);
  const ctxText =
    typeof used === "number" && typeof size === "number"
      ? `${ctxPct}% (${formatTokens(used)} / ${formatTokens(size)})`
      : "—";
  $("footerContext").innerHTML = `
    <svg class="ctx-ring" viewBox="0 0 16 16" aria-hidden="true">
      <circle class="ctx-ring-bg" cx="8" cy="8" r="${r}"></circle>
      <circle class="ctx-ring-fg" cx="8" cy="8" r="${r}" stroke-dasharray="${dash} ${c.toFixed(2)}"></circle>
    </svg>
    <span>${escapeHtml(ctxText)}</span>
  `;

  const stopBtn = $("stopTaskBtn");
  if (stopBtn) {
    stopBtn.style.display = runningTurn ? "inline-flex" : "none";
    stopBtn.disabled = isSubmitting;
  }

  const btn = $("sendOrStopBtn");
  const hasDraft = Boolean($("promptInput")?.value?.trim());
  btn.disabled = isSubmitting;
  btn.className = `send-btn${hasDraft ? " ready" : ""}`;
  btn.title = runningTurn
    ? "加入队列（当前轮完成后自动执行）"
    : t?.sessionId
      ? "继续当前会话"
      : "发送任务";

  $("promptInput").placeholder = !composingNew && runningTurn
    ? "继续输入指令加入队列，/ 挂载 Skill（Enter 发送）"
    : !composingNew && t?.sessionId
      ? "发消息或继续会话，/ 挂载 Skill（Enter 发送）"
      : "发消息或创建任务，/ 挂载 Skill（Enter 发送）";
}

function render() {
  renderWorkerPills();
  renderStream();
  renderModelSelect();
  renderEffortSelect();
  renderComposer();
}

function stopPolling() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function getPollDelayMs() {
  const hasActive = (state.tasks || []).some(
    (t) => t.status === "running" || t.status === "queued",
  );
  return hasActive ? 1000 : 2500;
}

function scheduleNextPoll(delayMs = getPollDelayMs()) {
  stopPolling();
  if (document.hidden) return;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    if (document.hidden || pollInFlight) {
      scheduleNextPoll();
      return;
    }
    pollInFlight = true;
    const seq = ++pollSeq;
    try {
      const res = await app.callServerTool({
        name: "app_get_state",
        arguments: {},
      });
      if (seq === pollSeq && res?.structuredContent) {
        const prevSelected = state.selectedTaskId;
        const nextSelected = res.structuredContent.selectedTaskId;
        const userHasDraft = Boolean($("promptInput").value.trim() || selectedSkills.length);
        if (nextSelected && nextSelected !== prevSelected && !(composingNew && userHasDraft)) {
          composingNew = false;
        }
        applyState(res.structuredContent);
      }
    } catch {
      // ignore transient poll errors
    } finally {
      pollInFlight = false;
      scheduleNextPoll();
    }
  }, delayMs);
}

function syncPolling() {
  if (document.hidden) {
    stopPolling();
    return;
  }
  if (!pollTimer && !pollInFlight) {
    scheduleNextPoll();
  }
}

function applyState(next) {
  if (!next) return;
  pollSeq++;
  const prevCwd = state.defaults?.cwd;
  state = { ...state, ...next };
  if (state.defaults?.cwd !== prevCwd) {
    availableSkills = [];
    availableSkillsCwd = null;
  }
  render();
  syncPolling();
}

async function updateDefaults(patch) {
  const prevDefaults = { ...state.defaults };
  state.defaults = { ...state.defaults, ...patch };
  if (patch.cwd !== undefined) {
    availableSkills = [];
    availableSkillsCwd = null;
  }
  render();
  try {
    const res = await app.callServerTool({
      name: "app_set_defaults",
      arguments: patch,
    });
    if (res?.isError) {
      state.defaults = prevDefaults;
      const msg = res?.content?.[0]?.text || "保存设置失败";
      if (patch.cwd !== undefined && $("cwdHint")) {
        $("cwdHint").textContent = msg;
        $("cwdHint").style.display = "block";
      } else {
        uiErrorMsg = msg;
      }
      render();
      return;
    }
    if ($("cwdHint") && patch.cwd !== undefined) {
      $("cwdHint").style.display = "none";
      $("cwdHint").textContent = "";
    }
    uiErrorMsg = "";
    if (res?.structuredContent) applyState(res.structuredContent);
  } catch (err) {
    state.defaults = prevDefaults;
    uiErrorMsg = `保存设置失败：${err?.message || err}`;
    render();
  }
}

async function stopRunningTask() {
  if (isSubmitting) return;
  const sessionTurns = composingNew
    ? []
    : Array.isArray(state.sessionTurns) && state.sessionTurns.length
      ? state.sessionTurns
      : state.activeTask
        ? [state.activeTask]
        : [];
  const runningTurn = sessionTurns.find((x) => x.status === "running");
  if (!runningTurn) return;

  isSubmitting = true;
  renderComposer();
  try {
    const res = await app.callServerTool({
      name: "cancel_dsh_task",
      arguments: { taskId: runningTurn.id },
    });
    if (res?.isError) {
      uiErrorMsg = res?.content?.[0]?.text || "停止任务失败";
      renderStream();
    } else if (res?.structuredContent) {
      uiErrorMsg = "";
      applyState(res.structuredContent);
    }
  } catch (err) {
    uiErrorMsg = `停止任务失败：${err?.message || err}`;
    renderStream();
  } finally {
    isSubmitting = false;
    renderComposer();
  }
}

async function submitPrompt() {
  if (isSubmitting) return;
  const t = composingNew ? null : state.activeTask;
  const input = $("promptInput");
  const rawPrompt = input.value.trim();
  if (!rawPrompt) return;

  const skillPrefix = selectedSkills.length
    ? `[请先阅读并遵循以下 Skill]\n${selectedSkills.map((s) => `- /${s.name}: ${s.path}`).join("\n")}\n\n`
    : "";
  const prompt = `${skillPrefix}${rawPrompt}`;
  const reuseSessionId =
    !composingNew && t && (t.sessionId || t.status === "running" || t.status === "queued")
      ? t.id
      : undefined;
  const dispatchCwd = reuseSessionId && t?.cwd ? t.cwd : ($("cwdInput").value.trim() || undefined);

  isSubmitting = true;
  renderComposer();
  try {
    const res = await app.callServerTool({
      name: "app_dispatch_task",
      arguments: {
        prompt,
        cwd: dispatchCwd,
        role: $("roleSelect").value,
        model: getModelSelectionInfo().value,
        effort: state.defaults?.effort,
        sessionTaskId: reuseSessionId,
        autoApprove: Boolean(state.defaults?.autoApprove),
      },
    });
    if (res?.isError) {
      uiErrorMsg = res?.content?.[0]?.text || "任务派发失败";
      renderStream();
      return;
    }
    input.value = "";
    input.style.height = "auto";
    selectedSkills = [];
    composingNew = false;
    uiErrorMsg = "";
    if (res?.structuredContent) applyState(res.structuredContent);
  } catch (err) {
    uiErrorMsg = `任务派发失败：${err?.message || err}`;
    renderStream();
  } finally {
    isSubmitting = false;
    renderComposer();
  }
}

function bindEvents() {
  $("newWorkerBtn").onclick = () => {
    composingNew = true;
    uiErrorMsg = "";
    render();
    $("promptInput").focus();
  };

  function isSkillSelected(name) {
    return selectedSkills.some((x) => x.name === name);
  }

  function renderSkillChecklist({ listEl, countEl, filter = "", maxRows = 60, onAfterPick = null }) {
    if (countEl) countEl.textContent = `已选 ${selectedSkills.length} 个`;
    if (!listEl) return;

    const q = filter.trim().toLowerCase();
    const matched = (q
      ? availableSkills.filter((s) => s.name.toLowerCase().includes(q))
      : availableSkills
    ).slice();
    // Float selected skills to top so multi-select stays clear across searches
    matched.sort((a, b) => {
      const sa = isSkillSelected(a.name) ? 0 : 1;
      const sb = isSkillSelected(b.name) ? 0 : 1;
      return sa !== sb ? sa - sb : a.name.localeCompare(b.name);
    });

    if (!matched.length) {
      listEl.innerHTML = `<div style="padding:6px 8px;font-size:12px;opacity:0.6">无匹配 Skill</div>`;
      return;
    }
    const prevScroll = listEl.scrollTop;
    listEl.innerHTML = matched
      .slice(0, maxRows)
      .map((s) => {
        const checked = isSkillSelected(s.name);
        const srcLabel = s.source === "workspace" ? "workspace (untrusted)" : s.source;
        return `<button type="button" class="skill-option ${checked ? "selected" : ""}" data-pick-skill="${escapeHtml(s.name)}" title="${escapeHtml(s.path || "")}"><span>/${escapeHtml(s.name)}</span><span class="skill-option-right"><span style="opacity:0.55;font-size:11px">${escapeHtml(srcLabel)}</span><span class="skill-option-check">${checked ? "✓" : ""}</span></span></button>`;
      })
      .join("");
    listEl.scrollTop = prevScroll;

    listEl.querySelectorAll("[data-pick-skill]").forEach((el) => {
      el.onclick = () => {
        toggleSelectedSkill(el.getAttribute("data-pick-skill"));
        if (onAfterPick) onAfterPick();
      };
    });
  }

  function renderSettingsSkillList(filter = $("settingsSkillSearch")?.value || "") {
    renderSkillChecklist({
      listEl: $("settingsSkillList"),
      countEl: $("settingsSkillCount"),
      filter,
    });
  }

  function renderSkillMenuList(filter = $("skillSearchInput")?.value || "") {
    renderSkillChecklist({
      listEl: $("skillMenuList"),
      countEl: $("skillSelectedCount"),
      filter,
      maxRows: 40,
      onAfterPick: () => {
        if ($("promptInput").value.startsWith("/")) {
          $("promptInput").value = "";
        }
      },
    });
  }

  function syncSkillSelectors() {
    if ($("settingsPopover")?.classList.contains("open")) {
      renderSettingsSkillList();
    }
    if ($("skillMenu")?.classList.contains("open")) {
      renderSkillMenuList();
    }
  }

  function toggleSelectedSkill(name) {
    if (!name) return;
    const found = availableSkills.find((s) => s.name === name);
    if (!found) return;
    if (isSkillSelected(name)) {
      selectedSkills = selectedSkills.filter((x) => x.name !== name);
    } else {
      selectedSkills.push(found);
    }
    renderComposer();
    syncSkillSelectors();
  }

  async function loadSkillsList(filter = "") {
    const currentCwd = $("cwdInput").value.trim() || state.defaults?.cwd || "";
    if (!availableSkills.length || availableSkillsCwd !== currentCwd) {
      try {
        const res = await app.callServerTool({
          name: "app_list_skills",
          arguments: { cwd: currentCwd || undefined },
        });
        availableSkills = res?.structuredContent?.skills || [];
        availableSkillsCwd = currentCwd;
      } catch {
        availableSkills = [];
      }
    }
    renderSkillMenuList(filter);
    renderSettingsSkillList();
  }

  function closePopovers(exceptId = "") {
    for (const id of ["settingsPopover", "skillMenu", "permMenu", "modelMenu", "effortMenu"]) {
      if (id !== exceptId) $(id)?.classList.remove("open");
    }
    $("modelSelectBtn")?.setAttribute(
      "aria-expanded",
      $("modelMenu")?.classList.contains("open") ? "true" : "false",
    );
    $("effortSelectBtn")?.setAttribute(
      "aria-expanded",
      $("effortMenu")?.classList.contains("open") ? "true" : "false",
    );
  }

  $("skillBtn").onclick = async () => {
    const menu = $("skillMenu");
    const willOpen = !menu.classList.contains("open");
    closePopovers("skillMenu");
    menu.classList.toggle("open");
    if (willOpen) {
      $("skillSearchInput").value = "";
      await loadSkillsList("");
      $("skillSearchInput").focus();
    }
  };

  $("skillSearchInput").addEventListener("input", (e) => {
    loadSkillsList(e.target.value);
  });

  if ($("clearSkillsBtn")) {
    $("clearSkillsBtn").onclick = () => {
      selectedSkills = [];
      renderComposer();
      syncSkillSelectors();
    };
  }
  if ($("doneSkillsBtn")) {
    $("doneSkillsBtn").onclick = () => {
      $("skillMenu").classList.remove("open");
      $("promptInput").focus();
    };
  }

  if ($("settingsSkillSearch")) {
    $("settingsSkillSearch").addEventListener("input", (e) => {
      renderSettingsSkillList(e.target.value);
    });
  }
  if ($("settingsSkillClear")) {
    $("settingsSkillClear").onclick = () => {
      selectedSkills = [];
      renderComposer();
      syncSkillSelectors();
    };
  }

  async function toggleSettings() {
    closePopovers("settingsPopover");
    const pop = $("settingsPopover");
    const willOpen = !pop.classList.contains("open");
    pop.classList.toggle("open");
    if (willOpen) {
      if ($("settingsSkillSearch")) $("settingsSkillSearch").value = "";
      await loadSkillsList("");
      renderSettingsSkillList("");
      $("settingsSkillSearch")?.focus();
    }
  }
  $("settingsToggleBtn").onclick = toggleSettings;

  $("permToggleBtn").onclick = () => {
    closePopovers("permMenu");
    $("permMenu").classList.toggle("open");
  };

  document.querySelectorAll("[data-perm-mode]").forEach((el) => {
    el.onclick = async () => {
      const mode = el.getAttribute("data-perm-mode");
      $("permMenu").classList.remove("open");
      await updateDefaults({ autoApprove: mode === "auto" });
    };
  });

  $("refreshBtn").onclick = async () => {
    $("refreshBtn").disabled = true;
    try {
      const res = await app.callServerTool({
        name: "app_probe_catalog",
        arguments: { cwd: $("cwdInput").value.trim() || undefined },
      });
      if (res?.isError) {
        uiErrorMsg = res?.content?.[0]?.text || "刷新模型目录失败";
        renderStream();
      } else if (res?.structuredContent) {
        uiErrorMsg = "";
        applyState(res.structuredContent);
      }
    } catch (err) {
      uiErrorMsg = `刷新模型目录失败：${err?.message || err}`;
      renderStream();
    } finally {
      $("refreshBtn").disabled = false;
    }
  };

  if ($("effortSelectBtn")) {
    $("effortSelectBtn").onclick = () => {
      const menu = $("effortMenu");
      const willOpen = !menu.classList.contains("open");
      closePopovers("effortMenu");
      menu.classList.toggle("open");
      $("effortSelectBtn").setAttribute("aria-expanded", willOpen ? "true" : "false");
    };
  }

  $("modelSelectBtn").onclick = () => {
    const menu = $("modelMenu");
    const willOpen = !menu.classList.contains("open");
    closePopovers("modelMenu");
    menu.classList.toggle("open");
    $("modelSelectBtn").setAttribute("aria-expanded", willOpen ? "true" : "false");
    if (willOpen) {
      modelFilterText = "";
      $("modelSearchInput").value = "";
      lastModelSig = "";
      renderModelSelect();
      const selectedEl = $("modelMenuList")?.querySelector(".model-option.selected");
      selectedEl?.scrollIntoView({ block: "nearest" });
      $("modelSearchInput").focus();
    }
  };

  $("modelSearchInput").addEventListener("input", (e) => {
    modelFilterText = e.target.value;
    lastModelSig = "";
    renderModelSelect();
  });

  document.addEventListener("click", (e) => {
    const target = e.target;
    if (!target || !document.contains(target)) return;
    const popPairs = [
      ["modelMenu", "modelSelectBtn"],
      ["effortMenu", "effortSelectBtn"],
      ["skillMenu", "skillBtn"],
      ["settingsPopover", "settingsToggleBtn"],
      ["permMenu", "permToggleBtn"],
    ];
    for (const [popId, btnId] of popPairs) {
      const pop = $(popId);
      if (!pop?.classList.contains("open")) continue;
      if (pop.contains(target) || $(btnId)?.contains(target)) continue;
      if (popId === "skillMenu" && target === $("promptInput")) continue;
      pop.classList.remove("open");
      if (popId === "modelMenu") {
        $("modelSelectBtn")?.setAttribute("aria-expanded", "false");
      }
      if (popId === "effortMenu") {
        $("effortSelectBtn")?.setAttribute("aria-expanded", "false");
      }
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closePopovers("");
    }
  });

  $("roleSelect").onchange = async (e) => {
    const role = e.target.value;
    const preset = state.roleDefaults?.[role];
    const patch = { role };
    if (preset) {
      patch.model = preset.model;
      patch.effort = preset.effort;
    }
    await updateDefaults(patch);
  };

  $("cwdInput").onchange = async (e) => {
    await updateDefaults({ cwd: e.target.value.trim() });
  };

  $("pickCwdBtn").onclick = async () => {
    const btn = $("pickCwdBtn");
    const hint = $("cwdHint");
    btn.disabled = true;
    if (hint) {
      hint.style.display = "none";
      hint.textContent = "";
    }
    try {
      const res = await app.callServerTool({
        name: "app_pick_directory",
        arguments: { initialCwd: $("cwdInput").value.trim() || undefined },
      });
      if (res?.isError) {
        const msg = res?.content?.[0]?.text || "目录选择失败";
        if (hint) {
          hint.textContent = msg;
          hint.style.display = "block";
        }
      } else if (res?.structuredContent?.picked || res?.structuredContent?.defaults) {
        applyState(res.structuredContent);
      }
    } catch (err) {
      if (hint) {
        const raw = err?.message || String(err || "");
        hint.textContent = raw.includes("not found") || raw.includes("Unknown tool")
          ? "DSH ACP 服务端仍是旧进程，请重启 Antigravity（或在 Plugins Manager 关闭再开启 DSH ACP）后重试。"
          : `目录选择失败：${raw}`;
        hint.style.display = "block";
      }
    } finally {
      if ($("pickCwdBtn")) $("pickCwdBtn").disabled = false;
    }
  };

  $("clearHistoryBtn").onclick = async () => {
    try {
      const res = await app.callServerTool({ name: "app_clear_history", arguments: {} });
      $("settingsPopover").classList.remove("open");
      if (res?.structuredContent) applyState(res.structuredContent);
    } catch (err) {
      uiErrorMsg = `清空历史失败：${err?.message || err}`;
      renderStream();
    }
  };

  if ($("stopTaskBtn")) $("stopTaskBtn").onclick = stopRunningTask;
  $("sendOrStopBtn").onclick = submitPrompt;

  $("promptInput").addEventListener("input", (e) => {
    const el = e.target;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
    const sendBtn = $("sendOrStopBtn");
    if (sendBtn) sendBtn.classList.toggle("ready", Boolean(el.value.trim()));
    if (el.value.startsWith("/")) {
      const q = el.value.slice(1).split(/\s/)[0];
      if (!el.value.includes(" ")) {
        $("skillMenu").classList.add("open");
        loadSkillsList(q);
      }
    } else if ($("skillMenu").classList.contains("open") && document.activeElement !== $("skillSearchInput")) {
      $("skillMenu").classList.remove("open");
    }
  });

  $("promptInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitPrompt();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPolling();
    } else {
      scheduleNextPoll(50);
    }
  });
  window.addEventListener("pagehide", stopPolling);
  window.addEventListener("beforeunload", stopPolling);
}

// Register handlers before connect()
app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    composingNew = false;
    applyState(result.structuredContent);
  }
};
app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

bindEvents();
await app.connect();
hostCaps = app.getHostCapabilities() || {};
const ctx = app.getHostContext();
if (ctx?.theme) applyDocumentTheme(ctx.theme);
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

try {
  const initial = await app.callServerTool({ name: "app_get_state", arguments: {} });
  if (initial?.structuredContent) applyState(initial.structuredContent);
} catch {
  render();
}
