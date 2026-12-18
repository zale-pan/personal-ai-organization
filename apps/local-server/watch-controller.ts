import { randomUUID } from "node:crypto";
import { CollaborationError, sha256Hex } from "../../packages/collaboration/contracts.ts";
import { commit } from "../../packages/collaboration/delegation-store.ts";
import type { DevelopmentLoopController } from "../../packages/collaboration/development-loop.ts";
import { collectWatchTargets, executeWatchAction, resolveWatchScope } from "../../packages/collaboration/watch-actions.ts";
import type { DelegationBackend } from "../../packages/contracts/delegation.ts";
import {
  WATCH_MAX_COST_USD, WATCH_MAX_REQUESTS, type WatchMode, type WatchScope, type WatchState,
} from "../../packages/contracts/watch.ts";
import { decideWatch } from "../../packages/execution/watch-model.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import type { connection } from "./delegation-controller.ts";

type Provider = ReturnType<typeof connection>;
type Stored = {
  state: WatchState;
  owner: number;
  providerId: string;
  receipts: Record<string, string>;
  observed?: string;
  stallNotified?: boolean;
  attempted: string[];
  pending?: "model" | "tool";
};
export type WatchHooks = {
  loop: () => DevelopmentLoopController;
  busy: () => boolean;
  otherWrites: () => boolean;
};
type Runtime = WatchHooks & {
  store: WorkspaceStore;
  connect: (backend: DelegationBackend) => Provider;
  notify: () => void;
  available: () => boolean;
};
const prefix = "__pa_internal__:watch:v1:";
const pollingMs = 2000;
const actionLabel = new Map([
  ["approve", "批准审核通过的方案"], ["freeze", "固定实施范围"], ["dispatch", "派发实施"],
  ["submit", "提交实施结果"], ["verify", "启动独立验收"],
]);
const owners = new Set<string>();
const live = (state: WatchState) => ["watching", "paused", "attention"].includes(state.status);
const now = () => new Date().toISOString();

function load(store: WorkspaceStore, receipt?: string): Stored | undefined {
  const match = receipt ? "AND json_extract(result, '$.receipts.' || ?) IS NOT NULL" : "";
  const row = store.db.prepare("SELECT key, fingerprint, result FROM requests WHERE key GLOB ? " +
    match + " ORDER BY rowid DESC LIMIT 1").get(prefix + "*", ...(receipt ? [receipt] : []));
  if (!row) return;
  if (typeof row.result !== "string" || row.fingerprint !== sha256Hex(row.result)) {
    throw new CollaborationError("conflict", "值守记录校验失败");
  }
  const record = JSON.parse(row.result) as Stored;
  if (row.key !== prefix + record.state.id) throw new CollaborationError("conflict", "值守记录不匹配");
  return record;
}

function persisted(store: WorkspaceStore, record: Stored) {
  store.assertWritable("watch");
  const key = prefix + record.state.id;
  const revision = record.state.revision;
  const raw = JSON.stringify({ ...record, state: { ...record.state, revision: revision + 1 } });
  if (!revision) {
    store.db.prepare("INSERT INTO requests(key, fingerprint, result) VALUES(?,?,?)").run(key, sha256Hex(raw), raw);
  } else {
    const result = store.db.prepare(
      "UPDATE requests SET fingerprint=?,result=? WHERE key=? AND json_extract(result,'$.state.revision')=?",
    ).run(sha256Hex(raw), raw, key, revision);
    if (!result.changes) throw new CollaborationError("stale_revision", "值守记录已变化，请刷新");
  }
  record.state.revision++;
}

function alive(record: Stored) {
  if (record.owner === process.pid) return owners.has(record.state.id);
  if (!Number.isSafeInteger(record.owner) || record.owner <= 0) return false;
  try { process.kill(record.owner, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function note(record: Stored, text: string) {
  record.state.summary = text;
  record.state.events.push({ at: now(), text });
}

function sameProvider(a: Provider, b: Provider) {
  return Object.keys(a).every(key => a[key as keyof Provider] === b[key as keyof Provider]);
}

const providerId = (provider: Provider) => sha256Hex(JSON.stringify([
  provider.backendId, provider.model, provider.baseUrl,
]));

function safeProgress(text: string, limit: number) {
  // Discard the complete event on a possible path, file name, address, or
  // opaque identifier. Never send project roots, prompts or tool payloads.
  if (/[\\/\r\n@]|[\p{L}\d_-]+\.[a-z0-9]{1,12}\b|[\w-]{32,}/iu.test(text)) return "";
  return Array.from(text).slice(0, limit).join("");
}

export class WatchController {
  private readonly runtime: Runtime;
  private record?: Stored;
  private provider?: Provider;
  private timer?: NodeJS.Timeout;
  private deadline?: NodeJS.Timeout;
  private flight?: AbortController;
  private closed = false;

  constructor(runtime: Runtime) {
    this.runtime = runtime;
    this.record = load(runtime.store);
    const existing = this.record;
    if (existing?.state.status === "watching" && !alive(existing)) {
      this.halt("paused", "上次服务中断。请核对用量和任务进度，手动恢复值守。");
    }
    this.expire();
  }

  get busy() { return !!this.flight; }
  get acting() { return !!this.flight && this.record?.pending === "tool"; }

  credentialChanged(backend: DelegationBackend) {
    const state = this.record?.state;
    if (state?.backendId === backend && state.status === "watching" && this.provider) {
      this.halt("attention", "模型配置已变化。请检查设置与任务进度，再决定是否恢复值守。");
    }
  }

  snapshot() {
    if (!this.provider && !this.closed) this.record = load(this.runtime.store);
    this.expire();
    return this.record?.state;
  }

  progress(provider: Provider) {
    const current = this.snapshot();
    if (!current || this.record?.providerId !== providerId(provider)) return;
    const summary = safeProgress(current.summary, 160) || "详情请查看本机值守记录。";
    const events = current.events.slice(-2, -1).map(e => safeProgress(e.text, 100)).filter(Boolean);
    return { status: current.status, summary, events };
  }

  replay(key: string, payload: string) {
    const record = load(this.runtime.store, key);
    if (!record) return;
    if (record.receipts[key] !== payload) throw new CollaborationError("conflict", "同一值守请求不能修改内容");
    return record.state;
  }

  start(goal: string, mode: WatchMode, scope: WatchScope, provider: Provider, key: string, payload: string) {
    this.expire();
    if (this.busy && this.record && !live(this.record.state)) {
      return { reply: "上一项操作正在结束，请稍后再安排值守。", watch: this.record.state };
    }
    const state: WatchState = {
      id: randomUUID(), status: "watching", mode, ...scope, goal, backendId: provider.backendId,
      createdAt: now(), expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
      revision: 0, events: [], summary: "",
    };
    const record: Stored = { state, providerId: providerId(provider), receipts: { [key]: payload },
      owner: process.pid, attempted: [] };
    note(record, mode === "advance" ? "已开始跟进，仅推进授权范围内的步骤，采纳由你确认。" : "已开始观察，遇到需要决定的工作会提醒你。");
    const existing = commit(this.runtime.store, () => {
      const previous = load(this.runtime.store);
      if (previous && live(previous.state)) return previous;
      persisted(this.runtime.store, record);
    });
    if (existing) return { reply: "当前项目已有值守记录。请先查看或停止原值守，再安排新的目标。", watch: existing.state };
    this.record = record;
    this.arm();
    return { reply: state.summary, watch: state };
  }

  control(action: "pause" | "resume" | "stop", id: string, revision: number, requestId: string) {
    const key = sha256Hex(requestId);
    const payload = sha256Hex(JSON.stringify([action, id, revision]));
    const replay = this.replay(key, payload);
    if (replay) return replay;
    this.expire();
    const record = this.record;
    if (!record || record.state.id !== id) throw new CollaborationError("not_found", "没有这项值守");
    const state = record.state;
    if (state.revision !== revision) throw new CollaborationError("stale_revision", "值守状态已变，请刷新确认");
    if (!live(state) || (state.status === "watching" && !this.provider)) {
      throw new CollaborationError("conflict", "这项值守已结束或在其他服务中运行");
    }
    if (action === "resume") {
      if (state.status === "watching" || this.busy) throw new CollaborationError("busy", "请等待当前操作结束");
      const provider = this.runtime.connect(state.backendId);
      if (record.providerId !== providerId(provider)) {
        throw new CollaborationError("conflict", "模型或接口地址已更换，请先停止原值守并重新安排");
      }
      if (this.exhausted(provider)) throw new CollaborationError("conflict", "值守额度已耗尽，请停止后重新安排");
      record.receipts[key] = payload;
      if (state.status === "attention" || record.pending) record.observed = undefined;
      record.pending = undefined;
      record.owner = process.pid;
      state.status = "watching";
      note(record, "已恢复值守，继续使用本次剩余额度。");
      persisted(this.runtime.store, record);
      this.arm();
    } else {
      if (action === "pause" && state.status !== "watching") throw new CollaborationError("conflict", "值守当前未运行");
      record.receipts[key] = payload;
      this.halt(action === "stop" ? "stopped" : "paused", action === "stop"
        ? "已停止值守，已派发的工作请到项目任务查看。" : "已暂停值守，不再发起新操作。");
    }
    return state;
  }

  close() {
    this.closed = true;
    if (this.record?.state.status === "watching" && this.provider) {
      this.halt("paused", "项目关闭或切换，已暂停值守。返回后请手动恢复。");
    }
  }

  private expire() {
    const state = this.record?.state;
    if (state?.status === "watching" && !this.provider) return;
    if (state && live(state) && Date.now() >= Date.parse(state.expiresAt)) {
      this.halt("stopped", "本次值守时间已到。需要继续时，请重新安排。");
    }
  }

  private exhausted(provider: Provider) {
    const usage = this.record!.state.usage;
    return usage.requests >= provider.maxRequests || usage.estimatedCostUsd >= provider.maxCostUsd;
  }

  private arm() {
    const record = this.record!;
    owners.add(record.state.id);
    this.provider = this.runtime.connect(record.state.backendId);
    this.deadline = setTimeout(() => this.expire(), Math.max(0, Date.parse(record.state.expiresAt) - Date.now()));
    this.deadline.unref();
    this.schedule(30);
    this.runtime.notify();
  }

  private halt(status: WatchState["status"], message: string) {
    const record = this.record!;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    owners.delete(record.state.id);
    this.flight?.abort();
    this.provider = undefined;
    record.state.status = status;
    note(record, message);
    persisted(this.runtime.store, record);
    this.runtime.notify();
  }

  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      void this.poll().catch(() => {
        clearTimeout(this.deadline);
        if (this.record) owners.delete(this.record.state.id);
        this.flight?.abort();
        this.provider = undefined;
      });
    }, delay);
    this.timer.unref();
  }

  private async poll() {
    const runtime = this.runtime;
    const record = this.record!;
    const state = record.state;
    if (state.status !== "watching" || this.closed || this.flight) return;
    let delay = pollingMs;
    const provider = this.provider!;
    const deadline = Date.parse(state.expiresAt);
    const abort = new AbortController();
    const guard = () => {
      if (this.record !== record || this.closed || abort.signal.aborted || state.status !== "watching" ||
          !runtime.available() || runtime.busy() || Date.now() >= deadline) throw new Error("interrupted");
      if (!sameProvider(provider, runtime.connect(state.backendId))) throw new Error("credentials");
    };
    const save = () => { persisted(runtime.store, record); runtime.notify(); };
    try {
      this.expire();
      if (state.status !== "watching" || runtime.busy() || !runtime.available()) return;
      guard();
      const loop = runtime.loop();
      const scope = resolveWatchScope(loop, { taskId: state.taskId, taskTitle: state.taskTitle });
      if (!scope) {
        this.halt("attention", "没有找到唯一匹配的任务。请核对任务全名或编号，确认后再恢复。");
        return;
      }
      // A later task reusing the same title must never inherit this grant.
      if (scope.taskId) state.taskId = scope.taskId;
      const targets = () => collectWatchTargets(loop, scope).map(target =>
        state.mode === "advance" ? target : { ...target, actions: [] });
      const current = targets();
      const signature = sha256Hex(JSON.stringify(current));
      if (signature === record.observed) {
        if (!record.stallNotified && state.lastCheckedAt && Date.now() - Date.parse(state.lastCheckedAt) >= 15 * 60_000 &&
            current.some(target => ["queued", "starting", "running", "dispatched", "verifying", "applying"].includes(target.state))) {
          record.stallNotified = true;
          note(record, "任务状态已超过 15 分钟没有变化。请检查运行日志或待处理审批，我会继续观察。");
          save();
        }
        return;
      }
      if (this.exhausted(provider)) {
        this.halt("stopped", "值守调用次数或费用已到上限。需要继续时，请重新安排。");
        return;
      }
      state.lastCheckedAt = now();
      record.observed = signature;
      record.stallNotified = false;
      if (!current.length) {
        if (scope.taskTitle || scope.taskId) {
          this.halt("attention", "没有找到唯一匹配的任务。请核对任务全名或编号，确认后再恢复。");
          return;
        }
        note(record, "暂无匹配的任务。继续本地检查，状态不变时不调用模型。");
        save();
        return;
      }
      this.flight = abort;
      record.pending = "model";
      const decision = await decideWatch({
        ...provider, signal: abort.signal, requestId: state.id,
        maxRequests: Math.min(WATCH_MAX_REQUESTS, provider.maxRequests),
        maxCostUsd: Math.min(WATCH_MAX_COST_USD, provider.maxCostUsd),
        usage: state.usage, saveUsage: usage => { guard(); state.usage = { ...usage }; save(); },
      }, { goal: state.goal, targets: current, history: state.events.slice(-2).map(e => safeProgress(e.text, 160)).filter(Boolean) });
      guard();
      record.pending = undefined;
      if (sha256Hex(JSON.stringify(targets())) !== signature) {
        note(record, "检查期间任务状态已变化，已丢弃过时决定。");
        save();
        return;
      }
      if (decision.action === "ask" || decision.action === "finish") {
        this.halt(decision.action === "ask" ? "attention" : "done", decision.reason);
        return;
      }
      if (decision.action === "wait") {
        note(record, decision.reason);
        save();
        return;
      }
      const target = current.find(t => t.id === decision.targetId);
      const operation = decision.operation;
      if (state.mode !== "advance" || !target || !operation || !actionLabel.has(operation) ||
          !target.actions.includes(operation) || runtime.otherWrites()) {
        this.halt("attention", "无法确认当前操作的授权范围或项目正忙。请检查项目任务后恢复。");
        return;
      }
      const requestId = sha256Hex(JSON.stringify([state.id, target.id, operation]));
      if (record.attempted.includes(requestId)) {
        this.halt("attention", "该步骤已尝试执行。请先核对任务进度，不会自动重复派发。");
        return;
      }
      record.attempted.push(requestId);
      record.pending = "tool";
      note(record, "值守助手决定" + actionLabel.get(operation) + "。" + decision.reason);
      save();
      guard();
      const summary = await executeWatchAction(loop, target, operation, requestId, guard);
      guard();
      record.pending = undefined;
      note(record, summary);
      save();
      delay = 300;
    } catch (error) {
      if (abort.signal.aborted || this.closed || state.status !== "watching") return;
      const message = error instanceof Error ? error.message : "";
      if (Date.now() >= deadline) this.expire();
      else if (/费用上限|请求次数已用完/.test(message)) this.halt("stopped", "剩余额度不足，已停止值守。");
      else this.halt("attention", record.pending === "tool"
        ? "本次操作未能确认。请检查项目任务和审批记录，不会自动重放。"
        : "未能安全完成值守检查。请核对模型配置、用量和项目状态后恢复。");
    } finally {
      if (this.flight === abort) this.flight = undefined;
      if (!this.closed && this.record === record && state.status === "watching") this.schedule(delay);
    }
  }
}
