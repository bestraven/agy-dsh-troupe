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
  constructor({ cwd, onUpdate, onStderr, onExit, onPermissionRequest, autoApprove = true } = {}) {
    this.cwd = cwd || process.cwd();
    this.onUpdate = onUpdate || (() => {});
    this.onStderr = onStderr || (() => {});
    this.onExit = onExit || (() => {});
    this.onPermissionRequest = onPermissionRequest || null;
    this.autoApprove = autoApprove;
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.sessionId = null;
    this.configOptions = [];
    this.closed = false;
  }

  start() {
    if (this.proc) return;
    this.proc = spawn(DSH_BIN, ["acp"], {
      cwd: this.cwd,
      env: buildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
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

    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        p.reject(new Error(`dsh acp exited (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
      this.onExit({ code, signal });
    });

    this.proc.on("error", (err) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        p.reject(err);
      }
      this.pending.clear();
      this.onExit({ code: -1, error: err.message });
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
      this._handleServerRequest(msg);
    }
  }

  async _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const options = msg.params?.options || [];
      if (this.autoApprove && options.length > 0) {
        this.onUpdate({
          sessionId: msg.params?.sessionId,
          update: {
            sessionUpdate: "permission_request",
            toolCall: msg.params?.toolCall,
            options,
            autoApproved: true,
          },
        });
        const preferred =
          options.find((o) => o.kind === "allow_always") ||
          options.find((o) => o.kind === "allow_once") ||
          options[0];
        this._sendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "selected", optionId: preferred.optionId } },
        });
      } else if (this.onPermissionRequest && options.length > 0) {
        const optionId = await this.onPermissionRequest({
          toolCall: msg.params?.toolCall,
          options,
        });
        this._sendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: optionId
            ? { outcome: { outcome: "selected", optionId } }
            : { outcome: { outcome: "cancelled" } },
        });
      } else {
        this._sendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: { outcome: { outcome: "cancelled" } },
        });
      }
      return;
    }

    this._sendRaw({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
    });
  }

  _sendRaw(payload) {
    if (!this.proc || this.closed || !this.proc.stdin.writable) {
      throw new Error("dsh acp stdin is not writable");
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  request(method, params, timeoutMs = 60000) {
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

      this._sendRaw({ jsonrpc: "2.0", id, method, params });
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
    this.closed = true;
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (this.proc && !this.proc.killed) {
          this.proc.kill("SIGTERM");
        }
      }, 300);
    }
  }
}

/**
 * Probe available models and reasoning_effort options from `dsh acp`.
 */
export async function probeDshCatalog(cwd, model) {
  const client = new DshAcpClient({ cwd });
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
