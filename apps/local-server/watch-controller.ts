import { randomUUID } from "node:crypto";
import { CollaborationError, sha256Hex } from "../../packages/collaboration/contracts.ts";
import { commit } from "../../packages/collaboration/delegation-store.ts";
import type { DevelopmentLoopController } from "../../packages/collaboration/development-loop.ts";
import { executeWatchAction, inspectPlanWatch, pendingReviewDigest, resolveWatchScope, watchBoard } from "../../packages/collaboration/watch-actions.ts";
import type { AssistantBackend, DelegationBackend } from "../../packages/contracts/delegation.ts";
import {
  WATCH_MAX_REQUESTS, type WatchMode, type WatchPendingItem, type WatchPlanRef, type WatchScope, type WatchState, type WatchUsage,
} from "../../packages/contracts/watch.ts";
import { decideWatch } from "../../packages/execution/watch-model.ts";
import { ModelRequestFailure } from "../../packages/execution/delegation-model/provider.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import type { assistantConnection } from "./delegation-controller.ts";

type Provider = ReturnType<typeof assistantConnection>;
type Stored = {
  state: WatchState;
  owner: number;
  providerId: string;
  receipts: Record<string, string>;
  observed?: string;
  stallNotified?: boolean;
  attempted: string[];
  pending?: "model" | "tool";
  retry?: { at: number; count: number };
  // Only a verified handoff with a current review digest may be excluded from
  // future model requests. Navigation-only links are cleared on resume.
  handoffs?: { token: string; item: WatchPendingItem; digest?: string }[];
};
export type WatchHooks = {
  loop: () => DevelopmentLoopController;
  busy: () => boolean;
  otherWrites: () => boolean;
};
type Runtime = WatchHooks & {
  store: WorkspaceStore;
  connect: (backend: AssistantBackend, model?: string) => Provider;
  notify: () => void;
  available: () => boolean;
};
const prefix = "__pa_internal__:watch:v1:";
const pollingMs = 2000;
const retryDelays = [10_000, 60_000];
const modelProblem = {
  rate: "模型请求过于频繁", timeout: "连接模型超时", network: "暂时连不上模型", service: "模型服务暂时不可用",
  access: "模型访问被拒绝，请检查密钥和访问权限", quota: "模型账户额度不足，请检查账户余额",
  response: "模型没有给出可用的判断，请核对任务进度",
};

function retryNotice(milliseconds: number) {
  const delay = milliseconds < 60_000 ? Math.ceil(milliseconds / 1000) + " 秒" : Math.ceil(milliseconds / 60_000) + " 分钟";
  return delay + "后自动重试。";
}

const actionLabel = new Map([
  ["approve", "正在批准方案"], ["freeze", "正在核对修改范围和验收条件"], ["dispatch", "正在安排实施"],
  ["submit", "正在提交修改"], ["verify", "正在请审核人验收"],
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
    throw new CollaborationError("conflict", "无法读取跟进记录，请重新打开项目");
  }
  const record = JSON.parse(row.result) as Stored;
  if (row.key !== prefix + record.state.id) throw new CollaborationError("conflict", "跟进记录不匹配，请重新打开项目");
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
    if (!result.changes) throw new CollaborationError("stale_revision", "跟进进度已更新，请刷新");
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
  if (a.backendId === "codex-cli") return b.backendId === a.backendId && a.identity === b.identity && a.model === b.model;
  return Object.keys(a).every(key => a[key as keyof Provider] === b[key as keyof Provider]);
}

const providerId = (provider: Provider) => sha256Hex(JSON.stringify([
  provider.backendId, provider.model, provider.backendId === "codex-cli" ? provider.identity : provider.baseUrl,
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
      this.halt("paused", "上次跟进中断了。请核对任务进度和用量，再继续跟进。");
    }
    this.expire();
  }

  get busy() { return !!this.flight; }
  get acting() { return !!this.flight && this.record?.pending === "tool"; }
  // Reading a desktop notification must never expire, resume or advance a watch.
  get desktopSignal() {
    const record = this.record;
    if (!record || this.closed || record.owner !== process.pid) return undefined;
    return {
      id: record.state.id, watching: this.watching, attention: record.state.status === "attention",
      pending: record.handoffs?.map(h => h.token) ?? [],
    };
  }
  get watching() {
    const state = this.record?.state;
    // Only this process can pause its own live follow-up. A persisted record
    // from a different window is not an indication to keep this window open.
    return !this.closed && !!this.provider && state?.status === "watching" && Date.now() < Date.parse(state.expiresAt);
  }

  credentialChanged(backend: DelegationBackend) {
    const state = this.record?.state;
    if (state?.backendId === backend && state.status === "watching" && this.provider) {
      this.halt("attention", "模型设置已更改。请核对后继续跟进。");
    }
  }

  snapshot() {
    if (!this.provider && !this.closed) this.record = load(this.runtime.store);
    this.expire();
    // A plan handoff stops polling while waiting for its owner. Adoption,
    // rejection or supersession elsewhere can close it without another call.
    if (this.record?.state.plan && live(this.record.state) && this.record.state.status !== "watching" &&
        !this.closed && !this.flight && this.runtime.available()) this.finishPlan(this.record);
    return this.record && this.present(this.record);
  }

  private finishPlan(record: Stored) {
    const { plan, taskId } = record.state;
    if (!plan) return false;
    const result = inspectPlanWatch(this.runtime.loop(), plan, taskId);
    if (result.status === "current" && taskId) return false;
    if (result.status === "current") this.halt("stopped", "方案缺少任务信息，请重新安排。");
    else this.halt(result.status, result.message);
    return true;
  }

  private present(record: Stored): WatchState {
    const { state, handoffs } = record;
    if (!handoffs?.length || !live(state) || this.closed || !this.runtime.store.db.isOpen) return state;
    // Attention and paused watches don't poll. Revalidate links even when the
    // owner completes a review in another window or supersedes an old plan.
    try {
      const loop = this.runtime.loop();
      const { links, verified } = watchBoard(loop, state);
      const pendingItems = handoffs.filter(h => links.has(h.token)).map(h => h.item);
      // Only a joint, verified adoption question creates multiple navigation-only
      // links. Each poll drops those links before considering a new decision.
      // A missing link by itself can also mean a conflict or a stale plan.
      if (state.status === "attention" && !state.plan && !state.taskId && !state.taskTitle &&
          !record.pending && !record.retry && pendingItems.length < handoffs.length &&
          handoffs.filter(h => !h.digest).length > 1 && handoffs.every(({ token, item }) => {
            if (item.kind !== "round") return false;
            const work = links.get(token);
            if (work) return verified.includes(token) && work.id === item.id && work.taskId === item.taskId;
            const round = loop.getRound(item.id);
            return round.taskId === item.taskId && round.state === "applied" && round.closure.status !== "blocked";
          })) {
        // Do not re-arm, consume an extra decision, or change the stored revision.
        return pendingItems.length
          ? { ...state, pendingItems, summary: "还有 " + pendingItems.length + " 份改动等你审查。" }
          : { ...state, status: "paused", summary: "之前的改动已处理。需要我继续留意项目时，点「继续跟进」。" };
      }
      return pendingItems.length ? { ...state, pendingItems } : state;
    } catch {
      // A broken work record must not prevent the owner from pausing/stopping.
      return state;
    }
  }

  progress(provider: Provider) {
    const current = this.snapshot();
    if (!current || this.record?.providerId !== providerId(provider)) return;
    const summary = safeProgress(current.summary, 160) || "请打开助手查看跟进记录。";
    const events = current.events.slice(-2, -1).map(e => safeProgress(e.text, 100)).filter(Boolean);
    return { status: current.status, summary, events };
  }

  replay(key: string, payload: string) {
    const record = load(this.runtime.store, key);
    if (!record) return;
    if (record.receipts[key] !== payload) throw new CollaborationError("conflict", "这条请求已处理。要更改目标，请重新安排跟进。");
    return this.present(record);
  }

  startPlan(backend: AssistantBackend, requestId: string, plan: WatchPlanRef, model?: string) {
    const key = sha256Hex(requestId);
    const payload = sha256Hex(JSON.stringify(["watch/plan", backend, plan.planId, plan.version, plan.fingerprint,
      ...(backend === "codex-cli" ? [model] : [])]));
    const current = this.snapshot();
    const replay = this.replay(key, payload);
    if (replay && replay.id === current?.id) return { reply: replay.summary, watch: replay };
    if (replay || (current && live(current))) {
      throw new CollaborationError("conflict", "已有其他跟进记录，请先打开助手核对。");
    }
    if (this.closed || this.busy || !this.runtime.available() || this.runtime.otherWrites()) {
      throw new CollaborationError("busy", "项目操作还未结束，请稍后再试。");
    }
    const match = inspectPlanWatch(this.runtime.loop(), plan);
    if (match.status !== "current") throw new CollaborationError("conflict", match.message);
    const goal = "只跟进这版方案。独立审核明确通过后，代我确认并安排实施和验收。需要我决定时告诉我，最后由我采纳。";
    return this.start(goal, "advance", { taskId: match.taskId, taskTitle: match.taskTitle, plan },
      this.runtime.connect(backend, model), key, payload);
  }

  start(goal: string, mode: WatchMode, scope: WatchScope, provider: Provider, key: string, payload: string,
      initial?: { usage: Omit<WatchUsage, "estimatedCostUsd">; startedAt: number }) {
    this.expire();
    if (this.busy && this.record && !live(this.record.state)) {
      return { reply: "上一步还没结束，请稍后再试。", watch: this.record.state };
    }
    const createdAt = initial?.startedAt ?? Date.now();
    const state: WatchState = {
      id: randomUUID(), status: "watching", mode, ...scope, goal, backendId: provider.backendId,
      createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(createdAt + 24 * 60 * 60_000).toISOString(),
      ...(provider.backendId === "codex-cli"
        ? { model: provider.model, usage: initial?.usage ?? { requests: 0, inputTokens: 0, outputTokens: 0 } }
        : { usage: { requests: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 } }),
      revision: 0, events: [], summary: "",
    };
    const record: Stored = { state, providerId: providerId(provider), receipts: { [key]: payload },
      owner: process.pid, attempted: [] };
    note(record, scope.plan ? "我会跟进这版方案，审核通过后安排实施和验收，最后由你采纳。" :
      mode === "advance" ? "我会跟进并推进任务，最后由你决定是否采纳。" : "我会留意进度，需要你决定时提醒你。");
    const existing = commit(this.runtime.store, () => {
      const previous = load(this.runtime.store);
      if (scope.plan) {
        if ((previous && live(previous.state)) || load(this.runtime.store, key)) {
          throw new CollaborationError("conflict", "项目的跟进状态已变化，请打开助手核对。");
        }
        const latest = inspectPlanWatch(this.runtime.loop(), scope.plan);
        if (latest.status !== "current" || latest.taskId !== scope.taskId) {
          throw new CollaborationError("conflict", "这版方案已发生变化，请重新打开方案。");
        }
      }
      if (previous && live(previous.state)) return previous;
      persisted(this.runtime.store, record);
    });
    if (existing) return { reply: "这个项目已有跟进任务。要换目标，请先停止当前跟进。", watch: this.present(existing) };
    this.record = record;
    this.arm(provider);
    return { reply: state.summary, watch: state };
  }

  control(action: "pause" | "resume" | "stop", id: string, revision: number, requestId: string) {
    const key = sha256Hex(requestId);
    const payload = sha256Hex(JSON.stringify([action, id, revision]));
    const replay = this.replay(key, payload);
    if (replay) return replay;
    this.expire();
    const record = this.record;
    if (!record || record.state.id !== id) throw new CollaborationError("not_found", "未找到这次跟进记录");
    const state = record.state;
    if (state.revision !== revision) throw new CollaborationError("stale_revision", "跟进进度已更新，请刷新确认");
    if (!live(state) || (state.status === "watching" && !this.provider)) {
      throw new CollaborationError("conflict", "这次跟进已结束或正由另一个窗口处理");
    }
    if (action === "resume") {
      if (state.status === "watching" || this.busy) throw new CollaborationError("busy", "请等待当前操作结束");
      if (this.finishPlan(record)) return this.present(record);
      const provider = this.runtime.connect(state.backendId, state.model);
      if (record.providerId !== providerId(provider)) {
        throw new CollaborationError("conflict", "模型或接口地址已更换，请先停止当前跟进，再重新安排");
      }
      if (this.exhausted(provider)) throw new CollaborationError("conflict", "跟进额度已用完，请停止后重新安排");
      record.receipts[key] = payload;
      if (state.status === "attention" || record.pending) record.observed = undefined;
      record.handoffs = record.handoffs?.filter(h => h.digest);
      record.pending = undefined;
      record.owner = process.pid;
      state.status = "watching";
      note(record, record.retry && record.retry.at > Date.now()
        ? "已继续跟进，" + retryNotice(record.retry.at - Date.now()) : "已继续跟进，沿用剩余额度。");
      persisted(this.runtime.store, record);
      this.arm(provider);
    } else {
      if (action === "pause" && state.status !== "watching") throw new CollaborationError("conflict", "跟进已暂停或结束");
      record.receipts[key] = payload;
      this.halt(action === "stop" ? "stopped" : "paused", action === "stop"
        ? "已停止跟进，未取消已安排的任务。" : "已暂停跟进，不会安排新操作。");
    }
    return this.present(record);
  }

  close() {
    this.closed = true;
    if (this.record?.state.status === "watching" && this.provider) {
      this.halt("paused", "已暂停跟进。重新打开项目后可继续。");
    }
  }

  private expire() {
    const state = this.record?.state;
    if (state?.status === "watching" && !this.provider) return;
    if (state && live(state) && Date.now() >= Date.parse(state.expiresAt)) {
      this.halt("stopped", "跟进时间已到。如需继续，请重新安排。");
    }
  }

  private exhausted(provider: Provider) {
    const usage = this.record!.state.usage;
    return usage.requests >= provider.maxRequests || (provider.backendId !== "codex-cli" &&
      (usage.estimatedCostUsd === undefined || usage.estimatedCostUsd >= provider.maxCostUsd));
  }

  private arm(provider: Provider) {
    const record = this.record!;
    owners.add(record.state.id);
    this.provider = provider;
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
    if (!live(record.state)) record.handoffs = undefined;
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

  private modelFailed(record: Stored, failure: ModelRequestFailure) {
    const problem = modelProblem[failure.kind];
    const count = record.retry?.count ?? 0;
    record.pending = undefined;
    record.retry = undefined;
    // Force a fresh board, scope check and new per-request tokens on the next
    // observation, even when no project data changed during the outage.
    record.observed = undefined;
    if (failure.retryAfterMs === undefined) {
      this.halt("attention", problem + "。");
      return;
    }
    if (!failure.canReserveAgain) {
      this.halt("stopped", "剩余跟进额度不足以重试，已停止跟进。");
      return;
    }
    const delay = Math.max(retryDelays[count] ?? 0, failure.retryAfterMs);
    const at = Date.now() + delay;
    if (at >= Date.parse(record.state.expiresAt)) {
      this.halt("stopped", problem + "，重试将超过跟进时限，已停止跟进。");
      return;
    }
    if (count >= retryDelays.length) {
      // A manual resume still needs to respect the last Retry-After.
      if (delay) record.retry = { at, count: 0 };
      this.halt("attention", problem + "，两次重试都没成功。请检查连接后继续。");
      return;
    }
    record.retry = { at, count: count + 1 };
    note(record, problem + "，" + retryNotice(delay));
    persisted(this.runtime.store, record);
    this.runtime.notify();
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
      if (!sameProvider(provider, runtime.connect(state.backendId, state.model))) throw new Error("credentials");
    };
    const save = () => { persisted(runtime.store, record); runtime.notify(); };
    try {
      this.expire();
      if (state.status !== "watching" || runtime.busy() || !runtime.available()) return;
      if (this.finishPlan(record)) return;
      guard();
      if (record.retry && Date.now() < record.retry.at) return;
      const loop = runtime.loop();
      const scope = resolveWatchScope(loop, { taskId: state.taskId, taskTitle: state.taskTitle, plan: state.plan });
      if (!scope) {
        this.halt("attention", "没有找到唯一匹配的任务。请核对任务名称或编号。");
        return;
      }
      // A later task reusing the same title must never inherit this grant.
      if (scope.taskId) state.taskId = scope.taskId;
      const board = watchBoard(loop, scope);
      const held = record.handoffs = record.handoffs?.filter(h => h.digest && board.links.has(h.token)) ?? [];
      if (held.some(h => !board.independent.has(h.token))) {
        this.halt("attention", "有任务可能互相影响。请核对待采纳的修改和其他任务。");
        return;
      }
      const current = board.targets.filter(target => !held.some(h => h.token === target.id));
      if (scope.plan && current.length !== 1) {
        this.halt("stopped", "无法确认这版方案的执行范围，请重新打开方案。");
        return;
      }
      // There is no remaining delegated decision once this particular
      // version passes verification. Leave adoption to the local owner.
      if (scope.plan && current[0].state === "verified") {
        const work = board.links.get(current[0].id);
        const reason = "这版修改已通过验收，请查看改动并决定是否采纳。";
        if (work) held.push({ token: current[0].id, item: { ...work, reason, at: now() } });
        this.halt("attention", reason);
        return;
      }
      if (provider.backendId === "codex-cli" && this.exhausted(provider)) {
        this.halt("stopped", "本次跟进已用完 " + provider.maxRequests + " 次本机 Codex 调用。如需继续，请重新安排。");
        return;
      }
      const fingerprint = (b: typeof board) => sha256Hex(JSON.stringify([b.targets, [...b.independent]]));
      const signature = fingerprint(board);
      if (signature === record.observed) {
        if (!record.stallNotified && state.lastCheckedAt && Date.now() - Date.parse(state.lastCheckedAt) >= 15 * 60_000 &&
            current.some(target => ["queued", "starting", "running", "dispatched", "verifying", "applying", "review_pending"].includes(target.state))) {
          record.stallNotified = true;
          note(record, "任务状态已有 15 分钟没变，请查看项目任务。");
          save();
        }
        return;
      }
      if (this.exhausted(provider)) {
        this.halt("stopped", "本次跟进次数或费用已达上限。如需继续，请重新安排。");
        return;
      }
      state.lastCheckedAt = now();
      record.observed = signature;
      record.stallNotified = false;
      if (scope.plan && current[0].state === "review_pending") {
        record.retry = undefined;
        note(record, "正在等待审核意见，审核通过后我会继续。");
        save();
        return;
      }
      if (!current.length) {
        record.retry = undefined;
        if (scope.taskTitle || scope.taskId) {
          this.halt("attention", "没有找到唯一匹配的任务。请核对任务名称或编号。");
          return;
        }
        if (!held.length) note(record, "目前没有待跟进的任务。");
        save();
        return;
      }
      this.flight = abort;
      // Check every verified project round, including those the model hasn't
      // asked about. A task-scoped prompt still receives only its own targets.
      const canAct = state.mode === "advance" && current.some(t => t.actions.length);
      const project = canAct && scope.taskId ? watchBoard(loop, {}) : board;
      const before = new Map<string, string>();
      if (canAct) {
        for (const id of project.verified) {
          const work = project.links.get(id);
          if (!work || !project.independent.has(id)) continue;
          const digest = held.find(h => h.token === id)?.digest ?? await pendingReviewDigest(loop, work);
          guard();
          if (digest) before.set(id, digest);
        }
      }
      record.pending = "model";
      // A model can select only a token from this request. Even for an
      // unchanged task, a token from an earlier response is invalid.
      const offered = current.map(target => ({ ...target, id: randomUUID().replaceAll("-", ""),
        actions: state.mode === "advance" ? target.actions : [] }));
      const call = {
        signal: abort.signal, requestId: state.id,
        maxRequests: Math.min(WATCH_MAX_REQUESTS, provider.maxRequests),
        saveUsage: (usage: WatchUsage) => { guard(); state.usage = { ...usage }; save(); },
      };
      const decision = await decideWatch(provider.backendId === "codex-cli"
        ? { ...provider, ...call, usage: state.usage }
        : { ...provider, ...call, usage: { ...state.usage, estimatedCostUsd: state.usage.estimatedCostUsd! } },
      { goal: state.goal, targets: offered, history: state.events.slice(-2).map(e => safeProgress(e.text, 160)).filter(Boolean) });
      guard();
      record.pending = undefined;
      record.retry = undefined;
      const changed = () => fingerprint(watchBoard(loop, scope)) !== signature ||
        (project !== board && fingerprint(watchBoard(loop, {})) !== fingerprint(project));
      if (changed()) {
        record.observed = undefined;
        note(record, "任务有了新进展，我会重新核对。");
        save();
        return;
      }
      const target = current[offered.findIndex(t => t.id === decision.targetId)];
      if (decision.action === "ask") {
        if (!target && current.length > 1 && current.every(t => board.verified.includes(t.id))) {
          // A joint question is not permission to keep working. Offer only
          // exact, currently reviewable local records and pause globally.
          const items: typeof held = [];
          for (const t of current) {
            const work = board.links.get(t.id);
            if (!work || !await pendingReviewDigest(loop, work)) break;
            guard();
            items.push({ token: t.id, item: { ...work, reason: "验收已通过，请查看修改并决定是否采纳。", at: now() } });
          }
          guard();
          if (items.length === current.length && !changed()) held.push(...items);
        }
        const selected = target ?? (current.length === 1 ? current[0] : undefined);
        const work = selected && board.links.get(selected.id);
        if (work && selected) {
          const item = { ...work, reason: decision.reason, at: now() };
          const reviewed = target && board.independent.has(target.id) && !runtime.otherWrites()
            ? await pendingReviewDigest(loop, work) : undefined;
          guard();
          if (changed()) {
            record.observed = undefined;
            note(record, "任务有了新进展，我会重新核对。");
            save();
            return;
          }
          const digest = reviewed && !runtime.otherWrites() && (!canAct || reviewed === before.get(selected.id))
            ? reviewed : undefined;
          held.push({ token: selected.id, item, digest });
          if (digest) {
            note(record, decision.reason);
            record.observed = undefined;
            save();
            delay = 300;
            return;
          }
        }
        this.halt("attention", decision.reason);
        return;
      }
      if (decision.action === "finish") {
        if (held.length) {
          note(record, "还有 " + held.length + " 项修改等你采纳。");
          save();
        } else if (scope.plan) this.halt("attention", "这版方案尚未完成，请查看任务进度。");
        else this.halt("done", decision.reason);
        return;
      }
      if (decision.action === "wait") {
        note(record, decision.reason);
        save();
        return;
      }
      const operation = decision.operation;
      if (state.mode !== "advance" || !target || !operation || !actionLabel.has(operation) ||
          !target.actions.includes(operation) || runtime.otherWrites()) {
        this.halt("attention", "这一步暂时无法继续。请先查看项目任务。");
        return;
      }
      for (const id of project.verified) {
        const work = project.links.get(id);
        const digest = work && before.has(id) ? await pendingReviewDigest(loop, work) : undefined;
        guard();
        if (!digest || digest !== before.get(id) || runtime.otherWrites() || changed()) {
          this.halt("attention", "无法确认任务互不影响。请先核对待采纳的修改。");
          return;
        }
      }
      const requestId = sha256Hex(JSON.stringify([state.id, target.id, operation]));
      if (record.attempted.includes(requestId)) {
        this.halt("attention", "这一步已安排过，请先核对进度。");
        return;
      }
      record.attempted.push(requestId);
      record.pending = "tool";
      note(record, actionLabel.get(operation) + "。" + decision.reason);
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
      else if (record.pending === "tool") this.halt("attention", "不确定这一步是否完成。请先核对任务进度，我不会重复执行。");
      else if (provider.backendId !== "codex-cli" && record.pending === "model" && error instanceof ModelRequestFailure) {
        this.modelFailed(record, error);
      }
      else if (/费用上限|请求次数已用完/.test(message)) this.halt("stopped", "剩余额度不足，已停止跟进。");
      else if (message === "跟进决策不在本次授权范围内。") this.halt("attention", "模型建议的操作超出本次授权，已暂停跟进。");
      else if (provider.backendId === "codex-cli" && (record.pending === "model" || message === "credentials" ||
          error instanceof CollaborationError)) {
        this.halt("attention", "本机 Codex 未能完成判断。请检查登录和模型后再继续，已发送的请求不会自动重试。");
      }
      else this.halt("attention", "跟进暂时中断。请检查模型设置和剩余额度后再继续。");
    } finally {
      if (this.flight === abort) this.flight = undefined;
      if (!this.closed && this.record === record && state.status === "watching") this.schedule(delay);
    }
  }
}
