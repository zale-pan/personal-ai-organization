const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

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

  if (/queue\s+job\s+['"]?[0-9a-f-]*['"]?\s+is\s+currently\s+running/i.test(text)) {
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
