import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

function resolveDshBin() {
  if (process.env.DSH_BIN) return process.env.DSH_BIN;
  const homeLocal = path.join(os.homedir(), ".local", "bin", "dsh");
  const candidates = [homeLocal, "/opt/homebrew/bin/dsh", "/usr/local/bin/dsh"];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "dsh";
}

const DSH_BIN = resolveDshBin();

function buildEnv() {
  const basePath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const sep = path.delimiter;
  const existing = new Set(basePath.split(sep).filter(Boolean));
  const extras = [
    path.dirname(process.execPath),
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter((dir) => dir && !existing.has(dir));
  return {
    ...process.env,
    PATH: extras.length > 0 ? `${extras.join(sep)}${sep}${basePath}` : basePath,
  };
}

/**
 * Lightweight ACP (Agent Client Protocol) stdio client for `dsh acp`.
 */
export class DshAcpClient {
  constructor({
    cwd,
    onUpdate,
    onStderr,
    onExit,
    onPermissionRequest,
    shouldAutoApprove,
    autoApprove = false,
  } = {}) {
    this.cwd = cwd || process.cwd();
    this.onUpdate = onUpdate || (() => {});
    this.onStderr = onStderr || (() => {});
    this.onExit = onExit || (() => {});
    this.onPermissionRequest = onPermissionRequest || null;
    this.shouldAutoApprove = typeof shouldAutoApprove === "function" ? shouldAutoApprove : null;
    this.autoApprove = Boolean(autoApprove);
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.rl = null;
    this.sessionId = null;
    this.configOptions = [];
    this.closed = false;
    this.busy = false;
    this.activeTaskId = null;
    this._exitNotified = false;
    this._killTimer = null;
    this._forceKillTimer = null;
  }

  _clearKillTimers() {
    if (this._killTimer) {
      clearTimeout(this._killTimer);
      this._killTimer = null;
    }
    if (this._forceKillTimer) {
      clearTimeout(this._forceKillTimer);
      this._forceKillTimer = null;
    }
  }

  _rejectAllPending(err) {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }

  _emitExitOnce(info) {
    if (this._exitNotified) return;
    this._exitNotified = true;
    this.closed = true;
    this.busy = false;
    this._clearKillTimers();
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    const err = new Error(
      info?.error
        ? `dsh acp error: ${info.error}`
        : `dsh acp exited (code=${info?.code}, signal=${info?.signal})`,
    );
    this._rejectAllPending(err);
    this.onExit(info);
  }

  start() {
    if (this.proc) return;
    this.proc = spawn(DSH_BIN, ["acp"], {
      cwd: this.cwd,
      env: buildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdin.on("error", (err) => {
      if (!this.closed) {
        this.onStderr(`[stdin-error] ${err.message}`);
      }
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        this.onStderr(`[stdout-nonjson] ${trimmed}`);
        return;
      }
      this._handleMessage(msg);
    });

    this.proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.onStderr(text);
    });

    // Listen to 'close' rather than 'exit' so stdout/stderr pipes finish flushing first.
    this.proc.on("close", (code, signal) => {
      this._emitExitOnce({ code, signal });
    });

    this.proc.on("error", (err) => {
      this._emitExitOnce({ code: -1, error: err.message });
    });
  }

  _handleMessage(msg) {
    // Response to our request
    if (msg.id != null && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || "ACP error");
          err.code = msg.error.code;
          err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // Server-initiated notification
    if (msg.method === "session/update") {
      if (msg.params?.update?.sessionUpdate === "config_option_update") {
        this.configOptions = msg.params.update.configOptions || this.configOptions;
      }
      this.onUpdate(msg.params);
      return;
    }

    // Server-initiated request (e.g. session/request_permission)
    if (msg.id != null && msg.method) {
      this._handleServerRequest(msg).catch((err) => {
        this.onStderr(`[acp-req-error] ${err.message}`);
      });
    }
  }

  async _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
      // Only auto-approve allow_once; never escalate to allow_always or arbitrary options[0]
      let allowOnce = this.autoApprove
        ? options.find((o) => o.kind === "allow_once")
        : null;
      let guardReason = null;

      if (allowOnce && typeof this.shouldAutoApprove === "function") {
        try {
          const verdict = this.shouldAutoApprove({
            toolCall: msg.params?.toolCall,
            options,
          });
          if (verdict === false) {
            allowOnce = null;
            guardReason = "blocked by role guardrail";
          } else if (verdict && typeof verdict === "object" && verdict.allowed === false) {
            allowOnce = null;
            guardReason = verdict.reason || "blocked by role guardrail";
          }
        } catch (err) {
          allowOnce = null;
          guardReason = `guardrail error: ${err?.message || err}`;
        }
      }

      if (allowOnce) {
        this.onUpdate({
          sessionId: msg.params?.sessionId,
          update: {
            sessionUpdate: "permission_request",
            toolCall: msg.params?.toolCall,
            options,
            autoApproved: true,
          },
        });
        this._trySendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "selected", optionId: allowOnce.optionId } },
        });
      } else if (this.onPermissionRequest && options.length > 0) {
        if (guardReason) {
          this.onUpdate({
            sessionId: msg.params?.sessionId,
            update: {
              sessionUpdate: "permission_request",
              toolCall: msg.params?.toolCall,
              options,
              autoApproved: false,
              guardBlocked: true,
              guardReason,
            },
          });
        }
        const optionId = await this.onPermissionRequest({
          toolCall: msg.params?.toolCall,
          options,
          guardReason,
        });
        if (this.closed) return;
        const validOption =
          optionId && options.some((o) => o.optionId === optionId) ? optionId : null;
        this._trySendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: validOption
            ? { outcome: { outcome: "selected", optionId: validOption } }
            : { outcome: { outcome: "cancelled" } },
        });
      } else {
        this._trySendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "cancelled" } },
        });
      }
      return;
    }

    this._trySendRaw({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
    });
  }

  _sendRaw(payload) {
    if (!this.proc || this.closed || !this.proc.stdin || !this.proc.stdin.writable) {
      throw new Error("dsh acp stdin is not writable");
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  _trySendRaw(payload) {
    try {
      this._sendRaw(payload);
      return true;
    } catch (err) {
      if (!this.closed) {
        this.onStderr(`[send-error] ${err.message}`);
      }
      return false;
    }
  }

  request(method, params, timeoutMs = 60000) {
    if (this.closed) {
      return Promise.reject(new Error("dsh acp client is closed"));
    }
    this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;

      this.pending.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });

      try {
        this._sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    this._sendRaw({ jsonrpc: "2.0", method, params });
  }

  async initialize() {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "agy-dsh-troupe", version: "0.1.0" },
    });
  }

  async newSession(cwd) {
    const res = await this.request("session/new", {
      cwd: cwd || this.cwd,
      mcpServers: [],
    });
    this.sessionId = res.sessionId;
    this.configOptions = res.configOptions || [];
    return res;
  }

  async setConfigOption(configId, value) {
    if (!this.sessionId) throw new Error("No active sessionId");
    const res = await this.request("session/set_config_option", {
      sessionId: this.sessionId,
      configId,
      value,
    });
    if (res?.configOptions) {
      this.configOptions = res.configOptions;
    }
    return res;
  }

  async prompt(text, timeoutMs = 0) {
    if (!this.sessionId) throw new Error("No active sessionId");
    return this.request(
      "session/prompt",
      {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      },
      timeoutMs,
    );
  }

  cancel() {
    if (this.sessionId && !this.closed) {
      try {
        this.notify("session/cancel", { sessionId: this.sessionId });
      } catch {
        // ignore
      }
    }
  }

  dispose() {
    if (this.closed && !this.proc) return;
    this.closed = true;
    this.busy = false;
    this._rejectAllPending(new Error("dsh acp client disposed"));
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    const proc = this.proc;
    if (proc) {
      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }
      const isAlive = () => proc.exitCode === null && proc.signalCode === null;
      if (isAlive() && !this._killTimer) {
        this._killTimer = setTimeout(() => {
          this._killTimer = null;
          if (isAlive()) {
            try {
              proc.kill("SIGTERM");
            } catch {
              // ignore
            }
            this._forceKillTimer = setTimeout(() => {
              this._forceKillTimer = null;
              if (isAlive()) {
                try {
                  proc.kill("SIGKILL");
                } catch {
                  // ignore
                }
              }
            }, 2000);
            this._forceKillTimer.unref?.();
          }
        }, 300);
        this._killTimer.unref?.();
      }
    }
  }
}

/**
 * Probe available models and reasoning_effort options from `dsh acp`.
 */
export async function probeDshCatalog(cwd, model) {
  const client = new DshAcpClient({ cwd, autoApprove: false });
  try {
    const init = await client.initialize();
    const session = await client.newSession(cwd);
    let configOptions = session.configOptions || [];
    if (model) {
      try {
        const updated = await client.setConfigOption("model", model);
        if (updated?.configOptions?.length) {
          configOptions = updated.configOptions;
        }
      } catch {
        // ignore if model probe fails; return base configOptions
      }
    }
    return {
      agentInfo: init.agentInfo,
      configOptions,
    };
  } finally {
    client.dispose();
  }
}
