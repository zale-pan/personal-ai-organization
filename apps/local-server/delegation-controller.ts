import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type {
  AssistantBackend, DelegationBackend, DelegationModelContext, DelegationProvider, DelegationRequest,
} from "../../packages/contracts/delegation.ts";
import { CollaborationError, sha256Hex } from "../../packages/collaboration/contracts.ts";
import { activeStatus, audit, checkDelegatedScope, commit, projectDelegation, publishReview, readDelegations,
  relatedMessage, reserveDelegation, saveRecord, type DelegationRecord } from "../../packages/collaboration/delegation-store.ts";
import { applyDirectBuild } from "../../packages/collaboration/direct-build.ts";
import { OPENAI_API_DEFAULT_MODEL, DEEPSEEK_API_DEFAULT_MODEL } from "../../packages/execution/role-backends.ts";
import { resolveModelApiBaseUrl, resolveModelApiKey } from "../../packages/execution/model-api-backend.ts";
import { OPENAI_OFFICIAL_BASE_URL, DEEPSEEK_OFFICIAL_BASE_URL } from "../../packages/execution/model-api-codecs.ts";
import {
  chatDelegation, delegationDigests, implementDelegation, planDelegation,
  readDelegationFiles, reviewDelegation, validateDelegationGoal,
} from "../../packages/execution/delegation-model.ts";
import { createSnapshotCandidate, getCandidate, type CandidateRecord } from "../../packages/workspace/candidates.ts";
import { scanCandidateDirectoryFiles } from "../../packages/workspace/apply-verified.ts";
import { reviewDigest } from "../../packages/workspace/candidate-diff.ts";
import { inspectProjectLeaseStrict } from "../../packages/workspace/write-lease.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import type { WorkspaceHost } from "./http-utils.ts";
import { WatchController, type WatchHooks } from "./watch-controller.ts";
import { WATCH_MAX_REQUESTS, type WatchUsage } from "../../packages/contracts/watch.ts";

const models = { "openai-api": OPENAI_API_DEFAULT_MODEL, "deepseek-api": DEEPSEEK_API_DEFAULT_MODEL };
const inProcess = new Set<string>();
type HashList = Record<string, string | null>;
type Active = {
  record: DelegationRecord;
  abort: AbortController;
  pause: boolean;
  deadline: number;
  timer?: NodeJS.Timeout;
  provider: ReturnType<typeof connection>;
};

export function connection(host: WorkspaceHost, backendId: DelegationBackend, max = 5) {
  if (backendId !== "openai-api" && backendId !== "deepseek-api") {
    throw new CollaborationError("invalid_input", "单次文件交办需要选择 API 模型");
  }
  const cfg = backendId === "openai-api" ? host.openAiApiConfig : host.deepSeekApiConfig;
  const apiKey = resolveModelApiKey(backendId, cfg ?? undefined);
  if (!apiKey) throw new CollaborationError("conflict", "请在设置中配置所选模型的 API Key");
  const baseUrl = resolveModelApiBaseUrl(backendId, cfg ?? undefined);
  const official = backendId === "openai-api" ? OPENAI_OFFICIAL_BASE_URL : DEEPSEEK_OFFICIAL_BASE_URL;
  if (baseUrl && baseUrl.replace(/\/+$/, "") !== official) {
    const url = URL.parse(baseUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.hash || url.search || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
      throw new CollaborationError("conflict", "助手仅支持官方接口或本机地址");
    }
    if (!cfg?.apiKey?.trim() || cfg.baseUrl?.trim() !== baseUrl) {
      throw new CollaborationError("conflict", "本地自定义接口需要单独配置地址与密钥");
    }
  }
  return {
    backendId, model: models[backendId], apiKey, baseUrl: baseUrl ?? undefined,
    fetchImpl: cfg?.fetchImpl, maxCostUsd: Math.min(0.1, cfg?.maxCostUsd ?? 0.1),
    maxRequests: Math.min(max, cfg?.maxRequests ?? max),
    maxInputTokens: cfg?.maxInputTokens, maxOutputTokens: cfg?.maxOutputTokens,
  };
}

export function assistantConnection(host: WorkspaceHost, backendId: AssistantBackend, model?: string) {
  if (backendId !== "codex-cli") return connection(host, backendId, WATCH_MAX_REQUESTS);
  const cli = host.codex?.getWatchConnection?.();
  if (!cli) throw new CollaborationError("conflict", "请登录本机 Codex 并重新探测可用模型。");
  if (cli.model !== model) throw new CollaborationError("conflict", "本机 Codex 模型已变化，请重新选择。");
  const run: typeof cli.run = input => {
    // A custom local API credential may not resemble a standard token.
    // Block a pasted key before handing any data to the isolated CLI.
    const data = JSON.stringify(input.data);
    for (const key of [resolveModelApiKey("openai-api", host.openAiApiConfig ?? undefined),
      resolveModelApiKey("deepseek-api", host.deepSeekApiConfig ?? undefined)]) {
      if (key && key.length >= 8 && data.includes(key)) throw new Error("请先移除内容中的凭据。");
    }
    return cli.run(input);
  };
  return { backendId, model: cli.model, identity: cli.identity, run, maxRequests: WATCH_MAX_REQUESTS } as const;
}

class DuplicateCliRequest extends CollaborationError {}

// A chat has no watch record until the assistant interprets it. Reserve its
// first turn atomically across windows. Do not store text or model/account data.
function cliReceipt(store: WorkspaceStore, key: string) {
  const id = "__pa_internal__:assistant-cli:v1:" + key;
  let reserved = false;
  return ({ requests, inputTokens, outputTokens }: WatchUsage) => {
    store.assertWritable("assistant-cli");
    const raw = JSON.stringify({ requests, inputTokens, outputTokens });
    if (!reserved) {
      const insert = store.db.prepare("INSERT INTO requests(key, fingerprint, result) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING");
      if (!insert.run(id, sha256Hex(raw), raw).changes) {
        throw new DuplicateCliRequest("conflict", "已提交该聊天请求，请勿重复发送");
      }
      reserved = true;
      return;
    }
    store.db.prepare("UPDATE requests SET fingerprint=?,result=? WHERE key=?").run(sha256Hex(raw), raw, id);
  };
}

function idle(store: WorkspaceStore) {
  const lease = inspectProjectLeaseStrict(store);
  if (lease.held || lease.corrupt || store.db.prepare(`
    SELECT 1 FROM runs WHERE state IN ('created','starting','running','interrupted_unknown') AND acknowledged_by_run_id IS NULL
    UNION ALL SELECT 1 FROM run_queue_jobs WHERE state IN ('queued','starting','running')
    UNION ALL SELECT 1 FROM direct_builds WHERE state='running'
    UNION ALL SELECT 1 FROM development_rounds WHERE state IN ('dispatched','running','verifying','applying')
    UNION ALL SELECT 1 FROM collaboration_discussions WHERE state='running' LIMIT 1
  `).get()) throw new CollaborationError("busy", "项目中还有任务没结束，请完成后再交办。");
}

function sameFiles(a: HashList, b: HashList) {
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(path => Object.hasOwn(b, path) && b[path] === a[path]);
}

// Classify errors without including provider text, filesystem paths, or secrets
// in a durable message. A new, unknown model error fails closed.
function blockReason(error: unknown, active: Active) {
  const code = error instanceof Error ? error.message : "";
  if (Date.now() >= active.deadline || code === "调用已取消或超时。") {
    return "任务超时了。请核对用量，拆成小任务后再试。";
  }
  if (code === "credential changed") return "模型设置已更改，请核对后重新交办。";
  if (code === "授权文件已变动，请重新核对。" || code === "baseline") {
    return "文件已被改动，本地内容已保留。请核对后重新交办。";
  }
  if (["scope", "invalid plan", "托管副本超出授权范围，已停止读取", "文件超出子任务范围。", "子任务访问了未授权的文件。",
    "子任务数超出授权范围。", "模型返回了未授权的字段。"].includes(code)) {
    return "改动超出了你指定的范围，未写入本地。请核对文件和任务数后重新交办。";
  }
  if (["candidate", "changed", "changed during review", "副本文件已删除。", "副本校验或写入失败，未采纳。"].includes(code)) {
    return "无法保存或核对副本。请检查文件和写入权限。";
  }
  if (["本次调用可能超过授权费用上限。", "请求次数已用完，或授权额度无效。", "模型缺少价格信息，无法核对费用。"].includes(code)) {
    return "剩余次数或预算不足。请核对用量后重新交办。";
  }
  if (/预算|大小限制/.test(code)) return "任务内容过多。请减少文件或拆成小任务。";
  if (/凭据|密钥|UTF-8/.test(code)) return "请检查文件格式、大小和路径，并移除敏感信息。";
  if (["unchanged", "子任务没有提交有效改动。", "替换必须唯一匹配已提供的原文。",
    "文件内容无效或未发生变化。", "没有可复核的文件改动。"].includes(code)) {
    return "没有可核对的改动。请写明要改的原文和期望结果。";
  }
  return "没能确认修改结果。请检查模型设置和项目文件。";
}

function checkCopy(record: DelegationRecord, candidate: CandidateRecord, expected: HashList) {
  const { paths, candidateId } = record.item;
  if (candidate.candidateId !== candidateId || candidate.materialsCleaned ||
      sha256Hex(readFileSync(candidate.baselinePath)) !== record.baselineHash) throw new Error("candidate");
  const actual = delegationDigests(candidate.sourcePath, paths);
  if (!sameFiles(actual, expected) ||
      paths.some(path => record.original[path] !== null && actual[path] === null)) throw new Error("changed");
  const scan = scanCandidateDirectoryFiles(candidate.sourcePath);
  if (scan.unsafePaths.length || scan.files.size !== paths.filter(p => actual[p] !== null).length ||
      [...scan.files].some(([path, file]) => !paths.includes(path) || actual[path] !== file.sha256)) {
    throw new Error("scope");
  }
  return reviewDigest("direct", record.item.id, candidate, scan);
}

function alive(record: DelegationRecord) {
  if (record.pid === process.pid) return inProcess.has(record.item.id);
  if (!Number.isSafeInteger(record.pid) || record.pid < 1) return false;
  try { process.kill(record.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

// Arm only on a locally running watch. A reopened project can contain old
// handoffs or an attention record, neither of which is a new interruption.
export function watchAttention(send: (active: boolean) => void) {
  let grant: string | undefined;
  let watching = false;
  let signaled = false;
  const seen = new Set<string>();
  const clear = () => {
    if (signaled) send(false);
    signaled = false;
  };
  return (next: WatchController["desktopSignal"]) => {
    if (!next || next.id !== grant || (!next.watching && !next.attention)) {
      clear();
      grant = undefined;
      watching = false;
      seen.clear();
    }
    if (!next || (!watching && !next.watching)) return;
    if (!watching) {
      clear();
      grant = next.id;
      seen.clear();
      for (const token of next.pending) seen.add(token);
      watching = true;
      return;
    }
    const fresh = next.pending.some(token => !seen.has(token));
    for (const token of next.pending) seen.add(token);
    watching = next.watching;
    if (next.attention || fresh) {
      signaled = true;
      send(true);
    } else if (!next.pending.length) clear();
  };
}

export class DelegationController {
  readonly store: WorkspaceStore;
  readonly watch: WatchController;
  private readonly host: WorkspaceHost;
  private readonly notify: () => void;
  private readonly attention?: ReturnType<typeof watchAttention>;
  private current?: Active;
  private chatAbort?: AbortController;
  private closed = false;
  private readonly chats = new Set<string>();

  constructor(host: WorkspaceHost, notify: () => void, hooks: WatchHooks) {
    this.host = host;
    this.store = host.store!;
    this.notify = notify;
    if (host.onWatchAttention) this.attention = watchAttention(host.onWatchAttention);
    this.watch = new WatchController({
      ...hooks, store: this.store,
      notify: () => {
        this.attention?.(this.watch?.desktopSignal);
        notify();
      },
      connect: (backend, model) => assistantConnection(host, backend, model),
      available: () => !this.closed && !this.current &&
        this.store.db.isOpen && host.store === this.store && !host.hostLifecycle?.isStoppingOrStopped(),
    });
    if (this.store.workspaceMode === "read-write") {
      for (const record of readDelegations(this.store)) {
        if (activeStatus(record.item) && !alive(record)) {
          this.end(record, "blocked", "上次任务中断，可能已计费。不会自动重试或采纳。");
        }
      }
    }
  }

  get busy() { return !!this.current || !!this.chatAbort || this.watch.busy; }
  get exclusive() { return !!this.current || this.watch.acting; }

  credentialChanged(backend: DelegationBackend) {
    this.watch.credentialChanged(backend);
    if (this.current?.record.item.backendId === backend) {
      this.stop(this.current, "blocked", "模型设置已更改，任务已停止。请核对用量后重新交办。");
    }
  }

  private expirePaused() {
    for (const record of readDelegations(this.store)) {
      const item = record.item;
      if (item.status === "paused" && Date.now() >= Date.parse(item.createdAt) + item.maxMinutes * 60_000) {
        this.end(record, "blocked", "暂停期间已到时限，请核对文件后重新交办。");
      }
    }
  }

  close() {
    this.closed = true;
    this.watch.close();
    this.attention?.(undefined);
    this.chatAbort?.abort();
    if (this.current) this.stop(this.current, "blocked", "应用已关闭，任务已停止。未完成的请求可能已计费，不会自动重试。");
  }

  list() {
    this.expirePaused();
    const providers: DelegationProvider[] = (Object.keys(models) as DelegationBackend[]).map(backendId => {
      let available = false;
      try { connection(this.host, backendId); available = true; } catch { /* Missing or unsupported configuration. */ }
      return { backendId, model: models[backendId], available };
    });
    const cli = this.host.codex?.getWatchConnection?.();
    if (cli) providers.push({ backendId: "codex-cli", model: cli.model, available: true });
    return {
      watch: this.watch.snapshot(),
      providers,
      items: readDelegations(this.store).map(r => projectDelegation(this.store, r)),
    };
  }

  private ensureOpen() {
    if (this.closed || !this.store.db.isOpen || this.host.store !== this.store || this.host.hostLifecycle?.isStoppingOrStopped()) {
      throw new CollaborationError("conflict", "项目已切换或服务已停止");
    }
    this.store.assertWritable("delegation");
  }

  async chat(backendId: AssistantBackend, requestId: string, messages: Parameters<typeof chatDelegation>[1], model?: string) {
    this.ensureOpen();
    const key = sha256Hex(requestId);
    const payload = sha256Hex(JSON.stringify([backendId, messages, ...(backendId === "codex-cli" ? [model] : [])]));
    const previous = this.watch.replay(key, payload);
    if (previous) return { reply: "我已收到这次安排，请查看跟进进度。", watch: previous };
    if (this.chatAbort) throw new CollaborationError("busy", "请等待助手回答");
    const provider = assistantConnection(this.host, backendId, model);
    if (this.chats.has(requestId)) throw new CollaborationError("conflict", "已提交该聊天请求，请勿重复发送");
    this.chats.add(requestId);
    const startedAt = Date.now();
    const abort = this.chatAbort = new AbortController();
    const timer = setTimeout(() => abort.abort(), provider.backendId === "codex-cli" ? 120_000 : 60_000);
    try {
      const usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
      const call = { requestId, maxRequests: 1, signal: abort.signal };
      const response = await chatDelegation(provider.backendId === "codex-cli"
        ? { ...provider, ...call, usage, saveUsage: cliReceipt(this.store, key) }
        : { ...provider, ...call, usage: { ...usage, estimatedCostUsd: 0 }, saveUsage: () => {} },
      messages, this.watch.progress(provider));
      this.ensureOpen();
      if (abort.signal.aborted) throw new Error();
      if (provider.backendId === "codex-cli" || response.watch) {
        const latest = assistantConnection(this.host, backendId, model);
        if (provider.backendId === "codex-cli") {
          if (latest.backendId !== "codex-cli" || latest.identity !== provider.identity) throw new Error();
        } else if (latest.backendId === "codex-cli" || latest.apiKey !== provider.apiKey ||
            latest.baseUrl !== provider.baseUrl) throw new Error();
      }
      if (response.projectName && response.projectName !== basename(this.store.root) &&
          response.projectName !== this.store.info().name) {
        return { reply: "你提到的项目与当前项目不一致。请先选择并打开目标项目，再安排任务。" };
      }
      if (response.watch) {
        return this.watch.start(messages.at(-1)!.content, response.mode ?? "observe",
          { taskId: response.taskId, taskTitle: response.taskTitle }, provider, key, payload,
          provider.backendId === "codex-cli" ? { usage, startedAt } : undefined);
      }
      return response;
    } catch (error) {
      if (provider.backendId === "codex-cli") {
        if (error instanceof DuplicateCliRequest) throw error;
        throw new CollaborationError("conflict", "本机 Codex 没有完成回复。请检查登录和模型，已发送的请求不会自动重试。");
      }
      throw new CollaborationError("conflict", "我没能完成回复。请检查网络和模型设置，重试可能另行计费。");
    } finally {
      clearTimeout(timer);
      this.chatAbort = undefined;
    }
  }

  private replay(key: string, fingerprint: string) {
    const record = readDelegations(this.store).find(r => Object.hasOwn(r.receipts, key));
    if (!record) return;
    if (record.receipts[key] !== fingerprint) throw new CollaborationError("conflict", "这次交办已提交。要更改内容，请重新交办。");
    return projectDelegation(this.store, record);
  }

  start(input: DelegationRequest) {
    this.ensureOpen();
    this.expirePaused();
    const key = sha256Hex(input.requestId);
    const fingerprint = sha256Hex(JSON.stringify(input));
    const replay = this.replay(key, fingerprint);
    if (replay) return replay;
    if (this.current || this.watch.busy) throw new CollaborationError("busy", "助手正在处理其他任务，请稍后再试");
    if (!this.store.getConversation(input.conversationId)) throw new CollaborationError("not_found", "找不到对话");
    if (input.sourceMessageId) {
      const source = this.store.getMessage(input.sourceMessageId);
      if (source.conversationId !== input.conversationId || source.audience?.length ||
          !["owner", "user"].includes(source.author)) throw new CollaborationError("forbidden", "不能委托此来源消息");
    }
    const provider = connection(this.host, input.backendId);
    if (provider.apiKey.length >= 8 && JSON.stringify(input).includes(provider.apiKey)) {
      throw new CollaborationError("invalid_input", "请先从托管内容中移除密钥");
    }
    if (provider.maxRequests < input.maxSteps + 2) throw new CollaborationError("conflict", "模型调用次数不足，请减少任务数。");
    idle(this.store);
    let original: HashList;
    try {
      validateDelegationGoal(input.goal);
      original = delegationDigests(this.store.root, input.paths);
    } catch {
      throw new CollaborationError("invalid_input", "请检查目标和文件范围，移除敏感信息、目录、链接、过大或非文本文件");
    }
    const record = reserveDelegation(this.store, input, provider.model, original, { [key]: fingerprint });
    this.launch(record, provider);
    return projectDelegation(this.store, record);
  }

  control(id: string, action: "pause" | "resume" | "cancel", requestId: string, expectedRevision: number) {
    this.ensureOpen();
    const key = sha256Hex(requestId);
    const fingerprint = sha256Hex(JSON.stringify([id, action, expectedRevision]));
    const replay = this.replay(key, fingerprint);
    if (replay) return replay;
    const active = this.current;
    const record = active?.record.item.id === id ? active.record :
      readDelegations(this.store).find(r => r.item.id === id);
    if (!record) throw new CollaborationError("not_found", "找不到托管任务");
    const item = record.item;
    if (expectedRevision !== item.revision) throw new CollaborationError("stale_revision", "托管状态已变，请刷新后重试");
    if (action === "resume") {
      if (active || this.watch.busy || item.status !== "paused" || Date.now() >= Date.parse(item.createdAt) + item.maxMinutes * 60_000) {
        throw new CollaborationError("conflict", "任务未暂停或已到时限。");
      }
      const provider = connection(this.host, item.backendId);
      idle(this.store);
      record.receipts[key] = fingerprint;
      item.status = item.steps.length ? item.completedSteps < item.steps.length ? "implementing" : "reviewing" : "planning";
      record.pid = process.pid;
      audit(record, "owner", "已继续执行，复核后由你决定是否采纳。");
      saveRecord(this.store, record);
      this.launch(record, provider);
    } else if (active && active.record === record && activeStatus(item)) {
      record.receipts[key] = fingerprint;
      record.revocations = true;
      if (action === "cancel") this.stop(active, "cancelled", "已取消，未写入本地。此前的请求可能已计费。");
      else {
        active.pause = true;
        audit(record, "owner", item.autoApply ? "完成这一步后暂停。已撤销自动采纳。" : "完成这一步后暂停。");
        saveRecord(this.store, record);
      }
    } else if (action === "cancel" && item.status === "paused") {
      record.receipts[key] = fingerprint;
      this.end(record, "cancelled", "任务已取消，未写入本地。");
    } else throw new CollaborationError("conflict", "当前任务状态不支持这个操作");
    this.notify();
    return projectDelegation(this.store, record);
  }

  private launch(record: DelegationRecord, provider: Active["provider"]) {
    const active: Active = {
      record, provider, abort: new AbortController(), pause: false,
      deadline: Date.parse(record.item.createdAt) + record.item.maxMinutes * 60_000,
    };
    this.current = active;
    inProcess.add(record.item.id);
    active.timer = setTimeout(() => this.stop(active, "blocked", "任务已到时限。不会继续调用模型或自动采纳。"), active.deadline - Date.now());
    active.timer.unref();
    this.notify();
    void this.drive(active).catch(error => {
      if (this.current === active) {
        const usage = record.item.usage.requests > 0 ? "已发出的请求可能计费，不会自动重试。" : "未调用模型。";
        try { this.stop(active, "blocked", blockReason(error, active) + usage); }
        catch { this.release(active); }
      }
    }).finally(() => this.release(active));
  }

  private release(active: Active) {
    if (this.current !== active) return;
    clearTimeout(active.timer);
    inProcess.delete(active.record.item.id);
    this.current = undefined;
    this.notify();
  }

  private stop(active: Active, status: "blocked" | "cancelled", text: string) {
    if (this.current !== active) return;
    active.abort.abort();
    try { this.end(active.record, status, text); }
    finally { this.release(active); }
  }

  private end(record: DelegationRecord, status: "blocked" | "cancelled", text: string) {
    record.revocations = true;
    record.item.status = status;
    audit(record, status === "cancelled" ? "owner" : "system", text);
    commit(this.store, () => {
      if (this.store.getConversation(record.item.conversationId)) relatedMessage(this.store, record, "AI 托管 · " + text);
      saveRecord(this.store, record);
    });
    this.notify();
  }

  private check(active: Active) {
    this.ensureOpen();
    if (this.current !== active || active.abort.signal.aborted || Date.now() >= active.deadline) throw new Error("stopped");
    let cfg: Active["provider"];
    try { cfg = connection(this.host, active.record.item.backendId); }
    catch { throw new Error("credential changed"); }
    if (Object.entries(cfg).some(([key, value]) => active.provider[key as keyof typeof cfg] !== value)) {
      throw new Error("credential changed");
    }
  }

  private async drive(active: Active) {
    const { record, provider } = active;
    const item = record.item;
    const store = this.store;
    const check = () => this.check(active);
    check();
    let candidate: CandidateRecord;
    if (!item.candidateId) {
      record.taskId = store.createDraftTask("AI 托管").id;
      record.roundId = store.createDraftRound(record.taskId, "AI 托管").id;
      saveRecord(store, record);
      candidate = await createSnapshotCandidate(store, {
        projectId: store.projectId, operationId: "delegation-" + item.id,
        taskId: record.taskId, roundId: record.roundId, exclusions: [],
        inputs: item.paths.filter(path => record.original[path] !== null),
      }, { beforeCommit: () => {
        check();
        if (!sameFiles(record.original, delegationDigests(store.root, item.paths))) throw new Error("baseline");
      } });
      check();
      item.candidateId = candidate.candidateId;
      record.baselineHash = sha256Hex(readFileSync(candidate.baselinePath));
    } else {
      candidate = await getCandidate(store, item.candidateId);
      check();
    }
    const originals = readDelegationFiles(store.root, item.paths);
    saveRecord(store, record);
    checkDelegatedScope(store, candidate);
    if (!sameFiles(record.original, delegationDigests(store.root, item.paths))) throw new Error("baseline");
    checkCopy(record, candidate, record.last);
    const ctx: DelegationModelContext = {
      ...provider, requestId: item.requestId, goal: item.goal, paths: item.paths, steps: item.steps,
      maxSteps: item.maxSteps, maxRequests: Math.min(provider.maxRequests, item.maxSteps + 2),
      candidateId: candidate.candidateId, projectId: store.projectId, roundId: record.roundId,
      originals, sourcePath: candidate.sourcePath, signal: active.abort.signal, usage: item.usage,
      saveUsage: usage => {
        check();
        item.usage = { ...usage };
        saveRecord(store, record);
        this.notify();
      },
    };
    const checkpoint = (): boolean => {
      check();
      if (active.pause) {
        item.status = "paused";
        audit(record, "system", "已暂停。继续后仍需你确认采纳。");
      }
      saveRecord(store, record);
      this.notify();
      return active.pause;
    };
    if (checkpoint()) return;
    if (!item.steps.length) {
      const steps = await planDelegation(ctx);
      check();
      if (steps.length < 1 || steps.length > item.maxSteps || steps.some(step =>
        !step.role || !step.acceptance || !step.paths.length || step.paths.some(path => !item.paths.includes(path)))) {
        throw new Error("invalid plan");
      }
      checkCopy(record, candidate, record.last);
      ctx.steps = item.steps = steps;
      item.status = "implementing";
      audit(record, "delegate", steps.length === 1 ? "正在处理这项任务。" : "已分成 " + steps.length + " 项任务，先做第一项。");
      if (checkpoint()) return;
    }
    while (item.completedSteps < item.steps.length) {
      const step = item.steps[item.completedSteps];
      checkCopy(record, candidate, record.last);
      const summary = await implementDelegation(ctx, step);
      check();
      const updated = delegationDigests(candidate.sourcePath, item.paths);
      if (item.paths.some(path => !step.paths.includes(path) && record.last[path] !== updated[path])) throw new Error("scope");
      checkCopy(record, candidate, updated);
      record.last = updated;
      step.summary = summary;
      item.completedSteps++;
      if (item.completedSteps === item.steps.length) item.status = "reviewing";
      audit(record, "delegate", step.role + "已完成。" + summary);
      if (checkpoint()) return;
    }
    if (sameFiles(record.original, record.last)) throw new Error("unchanged");
    const digest = checkCopy(record, candidate, record.last);
    const verdict = await reviewDelegation(ctx);
    check();
    checkDelegatedScope(store, candidate);
    if (!sameFiles(record.last, verdict.reviewed) || digest !== checkCopy(record, candidate, verdict.reviewed)) {
      throw new Error("changed during review");
    }
    if (!verdict.approved) {
      this.end(record, "blocked", "复核未通过，未采纳。" + verdict.summary);
      return;
    }
    audit(record, "delegate", "复核通过。" + verdict.summary);
    publishReview(store, record, digest);
    if (!item.autoApply || record.revocations || active.pause) return;

    // Only this explicit grant can cross the adoption boundary. Check again
    // inside applyDirectBuild after its asynchronous candidate lookup.
    const guard = () => {
      check();
      idle(store);
      checkDelegatedScope(store, candidate);
      if (active.pause || record.revocations || !sameFiles(record.original, delegationDigests(store.root, item.paths)) ||
          checkCopy(record, candidate, verdict.reviewed) !== digest) throw new Error("adoption conflict");
    };
    try {
      guard();
      await applyDirectBuild(store, item.id, digest, guard);
      item.status = "applied";
      audit(record, "delegate", "改动已自动写入本地，可在审查记录中回退。");
    } catch {
      if (this.current !== active) return;
      record.revocations = true;
      audit(record, "system", "复核通过，但未能自动采纳。请检查原文件和写入记录。");
    }
    commit(store, () => {
      relatedMessage(store, record, "AI 托管 · " + item.summary);
      saveRecord(store, record);
    });
  }
}
