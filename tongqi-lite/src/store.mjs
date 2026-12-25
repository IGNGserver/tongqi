import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ToolError } from "./errors.mjs";

const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 5_000;
const MAX_MESSAGES = 500;

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function initial(stateDir, repoName, now) {
  const iso = new Date(now).toISOString();
  return {
    version: 1,
    repo: repoName,
    createdAt: iso,
    updatedAt: iso,
    messageSeq: 0,
    sessions: [],
    tasks: [],
    contracts: [],
    messages: [],
  };
}

function coerce(state, statePath) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new ToolError("STORE_CORRUPT", `状态文件格式无效：${statePath}`);
  }
  if (state.version !== 1) {
    throw new ToolError("STORE_VERSION", `状态文件 version=${JSON.stringify(state.version)}，本插件只认识 version=1：${statePath}`);
  }
  for (const key of ["sessions", "tasks", "contracts", "messages"]) {
    if (!Array.isArray(state[key])) {
      throw new ToolError("STORE_CORRUPT", `状态文件缺少数组 ${key}：${statePath}（不要手改，先备份）`);
    }
  }
  if (!Number.isInteger(state.messageSeq)) {
    state.messageSeq = state.messages.reduce((max, m) => Math.max(max, Number.isInteger(m.seq) ? m.seq : 0), 0);
  }
  if (state.contracts.length && state.contracts.some((c) => typeof c.key !== "string")) {
    throw new ToolError("STORE_CORRUPT", `状态文件 contracts 无效：${statePath}（不要手改，先备份）`);
  }
  return state;
}

/**
 * A tiny file-backed store with an inter-process lock. All reads inside a
 * mutation are fresh; writes go through a temp file + atomic rename.
 * Critical sections are synchronous and in the sub-millisecond range.
 */
export class Store {
  constructor(root, stateDir, repoName) {
    this.root = root;
    this.stateDir = stateDir;
    this.statePath = path.join(stateDir, "state.json");
    this.lockPath = path.join(stateDir, "state.lock");
    this.repoName = repoName;
    this.lastLockToken = null;
  }

  /** Read-only snapshot; atomic rename guarantees a complete JSON document. */
  read() {
    let text;
    try {
      text = fs.readFileSync(this.statePath, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw new ToolError("STORE_IO", `读状态文件失败 ${this.statePath}: ${error.message}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ToolError(
        "STORE_CORRUPT",
        `状态文件不是合法 JSON：${this.statePath}。先备份该文件，再删除或修复它。${error.message}`,
      );
    }
    return coerce(parsed, this.statePath);
  }

  _acquire() {
    fs.mkdirSync(this.stateDir, { recursive: true });
    const token = crypto.randomUUID();
    const started = Date.now();
    for (;;) {
      let fd = null;
      try {
        fd = fs.openSync(this.lockPath, "wx", 0o600);
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
        this.lastLockToken = token;
        return fd;
      } catch (error) {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
        if (error && error.code === "ENOENT") {
          fs.mkdirSync(this.stateDir, { recursive: true });
          continue;
        }
        if (!error || error.code !== "EEXIST") {
          throw new ToolError("STORE_IO", `无法创建状态锁 ${this.lockPath}: ${error?.message ?? error}`);
        }
        let stale = false;
        try {
          stale = Date.now() - fs.statSync(this.lockPath).mtimeMs > LOCK_STALE_MS;
        } catch {}
        if (stale) {
          try {
            fs.unlinkSync(this.lockPath);
          } catch {}
          continue;
        }
        if (Date.now() - started > LOCK_TIMEOUT_MS) {
          throw new ToolError(
            "STORE_BUSY",
            `状态存储被另一个进程占用超过 ${LOCK_TIMEOUT_MS}ms：${this.lockPath}。若确认无进程在写，删除这个锁文件后重试。`,
          );
        }
        sleepSync(15 + Math.floor(Math.random() * 25));
      }
    }
  }

  _release(fd, token) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      const current = JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
      if (current && current.token === token) fs.unlinkSync(this.lockPath);
    } catch {
      // another process already removed/replaced it; never remove a lock we do not own
    }
    this.lastLockToken = null;
  }

  _readOrCreate(now) {
    const existing = this.read();
    if (existing) return existing;
    return initial(this.stateDir, this.repoName, now);
  }

  /**
   * Atomically mutate state. The callback runs as the only writer for this
   * state dir. State changes are discarded when the callback throws.
   * @param {(state: any, now: number) => any} fn
   */
  update(fn, clock = Date.now) {
    const fd = this._acquire();
    const token = this.lastLockToken;
    try {
      const now = clock();
      const state = this._readOrCreate(now);
      if (!state.repo) state.repo = this.repoName;
      const result = fn(state, now);
      state.updatedAt = new Date(now).toISOString();
      if (state.messages.length > MAX_MESSAGES) {
        state.messages = state.messages.slice(-MAX_MESSAGES);
      }
      const tmp = path.join(this.stateDir, `state.json.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
      try {
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
        fs.renameSync(tmp, this.statePath);
      } catch (error) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
        throw new ToolError("STORE_IO", `写状态文件失败 ${this.statePath}: ${error.message}`);
      }
      return result;
    } finally {
      this._release(fd, token);
    }
  }
}
