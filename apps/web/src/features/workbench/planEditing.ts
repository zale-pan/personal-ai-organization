import type { ReviewDraft } from "../../../../../packages/contracts/review.ts";
import type { PlanSummary } from "../../components/PlanCard.tsx";
import type { TimelineMessage } from "../../components/ChatTimeline.tsx";
import type { State, WorkspaceBinding } from "../../types.ts";

export interface ChatPlanDraft {
  taskId?: string;
  reviewNow: boolean;
  title: string;
  body: string;
  paths: ReviewDraft["paths"];
  references: string[];
  acceptance: string[];
  visibility: string[];
}

// Keep the raw controls, including incomplete rows, separate from the normalized
// request. No messages, attachments or editor state go to browser storage.
export interface PlanFields {
  title: string;
  body: string;
  taskId: string;
  paths: ChatPlanDraft["paths"];
  references: string;
  addingReferences: boolean;
  acceptance: string;
  checks: { executable: string; args: string; cwd: string }[];
}

interface PlanProgress {
  requestId: string;
  title: string;
  target?: string;
  taskId?: string;
  roundId?: string;
  files?: { inputs: string; operationId: string };
  source?: { body: string; requestId: string; id?: string };
  // A missing response is not evidence that the server rejected the save.
  unconfirmed?: object;
}

export interface PlanEdit {
  key: string;
  conversation: string;
  /** A project-wide review may be opened while a different chat is active. */
  openedFrom?: string;
  scope: string;
  fields?: PlanFields;
  progress?: PlanProgress;
  error?: string;
}

export function openPlanEdit(cache: Map<string, PlanEdit>, scope: string, conversation: string,
  message: TimelineMessage, task?: string, revision?: ReviewDraft): PlanEdit {
  const sourceKey = (taskId?: string) => JSON.stringify([scope, conversation, message.audience, revision?.reviewSource,
    message.id || null, message.id ? null : [message.body, taskId]]);
  const key = sourceKey(task);
  // Saving can make the new task the composer's implicit selection while
  // our save acknowledgement is still missing. Keep the original receipt.
  const implicit = !message.id && !revision && task ? cache.get(sourceKey()) : undefined;
  const same = cache.get(key) ?? (implicit?.progress?.taskId === task ? implicit : undefined) ?? (!revision && message.id &&
    !message.audience?.length && !message.attachments.length
    ? [...cache.values()].find(item => item.scope === scope && item.conversation === conversation &&
        item.progress?.source?.id === message.id)
    : undefined);
  if (same) cache.delete(same.key);
  return same ?? { key, conversation, scope };
}

export function rememberPlanEdit(cache: Map<string, PlanEdit>, edit: PlanEdit, fields: PlanFields, error: string) {
  cache.set(edit.key, { ...edit, fields, error });
  // Small per-window history. Workspace and viewer changes clear the whole map.
  while (cache.size > 6) cache.delete(cache.keys().next().value!);
}

function rejected(error: unknown) {
  const status = (error as {status?: number})?.status;
  return !!status && status >= 400 && status < 500 && status !== 408;
}

export function planErrorMessage(reason: unknown) {
  const message = reason instanceof Error ? reason.message : "";
  const missing = /^input path does not exist: (.+)$/u.exec(message);
  if (missing) return "找不到项目内的「" + missing[1] + "」。请检查路径，创建新文件时请选择「新增」。";
  if (/failed to fetch|networkerror|fetch failed/i.test(message)) return "与项目的连接中断，请重试。";
  return message || "方案保存失败，请重试。";
}

export async function persistChatPlan(edit: PlanEdit, draft: ChatPlanDraft, context: {
  binding: WorkspaceBinding;
  messageId?: string;
  revision?: ReviewDraft;
  assertActive: () => void;
  post: (path: string, data: unknown) => Promise<unknown>;
  fetchState: () => Promise<State>;
}): Promise<PlanSummary> {
  const { binding, messageId, revision, assertActive, post } = context;
  const send = async <T>(path: string, data: unknown): Promise<T> => {
    assertActive();
    const result = await post(path, data);
    assertActive();
    return result as T;
  };
  assertActive();
  const progress: PlanProgress = edit.progress ??= {
    requestId: crypto.randomUUID(), title: draft.visibility.length ? "私密方案" : draft.title,
    target: draft.taskId, taskId: draft.taskId,
  };
  if (progress.target !== draft.taskId) throw new Error("已有保存记录，不能切换归属任务。");
  const { requestId, title } = progress;
  if (!progress.unconfirmed) {
    try {
      progress.taskId ??= (await send<{id:string}>("/api/tasks", { title, requestId: requestId+"-task" })).id;
    } catch (error) {
      if (rejected(error)) edit.progress = undefined;
      throw error;
    }
    const taskId = progress.taskId;
    progress.roundId ??= (await send<{id:string}>("/api/rounds", { taskId, title, requestId: requestId+"-round" })).id;
    const roundId = progress.roundId;
    const inputs = [...new Set([...draft.paths.filter(p => p.operation !== "add").map(p => p.path), ...draft.references])];
    const scope = JSON.stringify(inputs);
    if (progress.files?.inputs !== scope) progress.files = { inputs: scope, operationId: crypto.randomUUID() };
    const candidate = await send<{candidateId:string}>("/api/candidates", {
      projectId: binding.projectId, taskId, roundId, operationId: progress.files.operationId, inputs, exclusions: [],
    });
    let latest: State;
    try { latest = await context.fetchState(); }
    catch { throw new Error("读取方案文件信息失败，请重试。"); }
    assertActive();
    const current = latest.workspaceBinding;
    if (!current || current.projectId !== binding.projectId || current.instanceId !== binding.instanceId ||
        current.epoch !== binding.epoch || current.root !== binding.root || current.workspaceMode !== binding.workspaceMode) {
      throw new Error("项目已切换，请回到原项目重新打开方案。");
    }
    const hashes = latest.candidates?.find(c => c.candidateId === candidate.candidateId)?.inputHashes;
    if (!hashes?.length) throw new Error("未找到可用参考文件，请检查文件范围。");

    // Do not publish an unsent composer message until file checks have passed.
    // On uncertain acknowledgement, replay exactly the same message and key.
    if (!messageId && !revision) {
      const source = progress.source ??= { body: draft.body, requestId: crypto.randomUUID() };
      try {
        source.id ??= (await send<{id:string}>("/api/messages", {
          conversationId: edit.conversation, author: "owner", body: source.body, autoDispatch: false,
          audience: draft.visibility, workTaskId: draft.taskId, requestId: source.requestId,
        })).id;
      } catch (error) {
        if (rejected(error)) progress.source = undefined;
        throw error;
      }
    }
    progress.unconfirmed = {
      workspaceBinding: binding, requestId: crypto.randomUUID(), taskId, roundId, candidateId: candidate.candidateId,
      title: draft.title, body: draft.body, paths: draft.paths, inputs: hashes,
      acceptance: draft.acceptance.map((assertion, i) => ({ id: "A"+(i+1), assertion })),
      visibility: draft.visibility, sourceMessageId: messageId || progress.source?.id, reviewSource: revision?.reviewSource,
    };
  }
  try {
    return await send<PlanSummary>("/api/collaboration/plans", progress.unconfirmed);
  } catch (error) {
    if (rejected(error)) progress.unconfirmed = undefined;
    throw error;
  }
}
