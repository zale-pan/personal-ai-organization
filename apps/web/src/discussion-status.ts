import type { State } from "./types.ts";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const manualHead = "unrelated job at queue head blocked collaboration step";
const unknownHead = /^(?:unacknowledged unknown (?:queue job|run)|acknowledged unknown job)\b/i;

export function isQueueBlock(reason: string | null) {
  return reason === manualHead || (!!reason && unknownHead.test(reason));
}

// Only expose a diagnostic that is actually holding up later jobs. A queued
// agent request may already have a driver, even when it appears to be idle.
export function manualQueueBlocker(state: State, viewer: string) {
  const binding = state.workspaceBinding;
  if (viewer !== "owner" || !state.bound || binding?.workspaceMode !== "read-write" ||
      state.workspaceMode === "restored-read-only" || state.workspace?.projectId !== binding.projectId) return;
  const jobs = state.queue?.filter(job => job.projectId === binding.projectId);
  if (!jobs?.length) return;
  const interrupted = jobs.find(job => job.state === "interrupted_unknown" &&
    (!job.unknownLiveCleared || (!job.unknownAcknowledged && !state.queueAcknowledgedIds?.includes(job.id))));
  if (interrupted) return interrupted;
  if (jobs.some(job => job.state === "running" || job.state === "starting") ||
      state.runs?.some(run => ["created", "starting", "running"].includes(run.state))) return;
  const waiting = jobs.filter(job => job.state === "queued");
  if (waiting.length < 2) return;
  const head = waiting.reduce((a, b) => a.sequence < b.sequence ? a : b);
  if (head.backend === "local-diagnostic" && head.agentRequestId === null) return head;
}

export function discussionStateLabel(state: string): string {
  switch (state) {
    case "prepared":
      return "待开始";
    case "running":
      return "进行中";
    case "paused":
      return "已暂停";
    case "blocked":
      return "已暂停";
    case "failed":
      return "失败";
    case "budget_exhausted":
      return "已达上限";
    case "unknown":
      return "已中断";
    case "completed":
      return "已完成";
    case "cancelled":
      return "已取消";
    default:
      return "已中断";
  }
}

// Summary surfaces may show only fixed messages, never raw provider output.
export function knownDiscussionError(raw: string | null | undefined): string | undefined {
  if (!raw) return;
  const text = raw.trim();
  if (/DSH turn failed \(AUTH\)|Authentication Fails/i.test(text)) {
    return "DeepSeek 未通过身份验证，请检查 API Key";
  }
  if (/DSH turn failed \(TRANSPORT\)/i.test(text)) {
    return "无法连接 DeepSeek，请检查网络后重试";
  }

  if (text === manualHead) {
    return "请先处理排在前面的任务，再重试";
  }
  if (text === "方案、文件范围和验收条件过长，请拆分方案后再送审。" ||
      text === "本轮消息过长，无法完整发送。请拆成多条消息后重试。") return text;
  if (text === "prompt header exceeded byte budget; insufficient space for required context delivery" ||
      text === "assembled prompt exceeded MAX_AGENT_PROMPT_UTF8_BYTES without truncation") {
    return "本轮内容过长，请拆分后重新发送";
  }
  if (unknownHead.test(text)) {
    return "请先核对上次中断的任务";
  }
  if (/(?:queue\s+job|run)\s+['"]?[0-9a-f-]*['"]?\s+is\s+currently\s+(?:created|starting|running)/i.test(text)) {
    return "当前有其他任务正在执行，请稍候片刻后重试";
  }
  if (/codex(?:-app-server)?\s+(?:backend|executable)\s+is\s+not\s+configured/i.test(text)) {
    return "Codex 尚未就绪，请在「设置 → 成员与模型」中点击探测";
  }
  if (/agy\s+(?:backend|executable)\s+is\s+not\s+configured/i.test(text) || /agy\s+is\s+unavailable/i.test(text)) {
    return "Antigravity (AGY) 尚未就绪，请在「设置 → 成员与模型」中点击探测";
  }
  if (/deepseek-harness\s+is\s+unavailable/i.test(text) || /dsh\s+backend\s+is\s+not\s+configured/i.test(text)) {
    return "DeepSeek Harness 尚未就绪，请在「设置 → 成员与模型」中检查配置";
  }
  if (/timed?\s*out|timed_out/i.test(text)) {
    return "响应超时，请稍后重试";
  }
}

export function formatDiscussionError(raw: string | null | undefined): string {
  const text = raw?.trim();
  if (!text) return "执行未完成，请稍后重试";
  const known = knownDiscussionError(text);
  if (known) return known;

  // Strip raw UUIDs and empty quotes left behind
  const cleaned = text
    .replace(UUID_RE, "")
    .replace(/['"]\s*['"]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  return cleaned || "执行未完成，请稍后重试";
}

export function isBackendConfigError(raw: string | null | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  return /(?:not\s+configured|unavailable|auth_required|auth_error|invalid.?api.?key|api\s*key|backend_unavailable|尚未就绪|未配置|设置\s*→\s*成员与模型|需登录|请先完成本地登录|配置失效)/i.test(
    raw,
  );
}
