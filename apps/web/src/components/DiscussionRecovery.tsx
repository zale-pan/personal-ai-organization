import { useState } from "react";
import type { DiscussionSummary } from "./GroupSettings.tsx";

export function recoveryDetail(discussion: DiscussionSummary) {
  switch (discussion.recovery?.action) {
    case "rebuild":
      if (discussion.recovery.resumeFailure === "occupied") return "原会话当时被占用，这条消息尚未发出。";
      if (discussion.recovery.resumeFailure === "missing") return "找不到原会话，这条消息尚未发出。";
      return "无法接续原会话，这条消息尚未发出。";
    case "verify": return "需要核对上次执行的结果。";
    case "acknowledge": return "进程已停止，执行结果不明。";
    case "settled": return "已确认中断，未重发消息。";
    case "continue": return "上次执行已中断，可从下一位成员继续。";
    case "changed": return "成员配置或对话已变更，请重新发起讨论。";
    case "unavailable": return "无法核对上次执行，未重发消息。";
    case "busy": return "请先处理正在进行或待核对的任务。";
  }
  if (discussion.state === "paused") return "已保留进度，可继续。";
}

export function DiscussionRecovery({ discussion, disabled, inline, review, resume, verify, acknowledge }: {
  discussion: DiscussionSummary;
  disabled: boolean;
  inline?: boolean;
  review?: boolean;
  resume: (discussion: DiscussionSummary, rebuild: boolean) => Promise<void>;
  verify: (jobId: string) => Promise<void>;
  acknowledge: (jobId: string) => Promise<void>;
}) {
  const [confirm, setConfirm] = useState<string>();
  const { action, jobId } = discussion.recovery ?? {};
  const primary = inline ? "disc-inline-btn primary" : "btn btn-primary";
  if (action === "changed" || action === "settled" || action === "unavailable" || action === "busy") return null;
  if (action === "verify" && jobId) return <button type="button" className={primary} disabled={disabled}
    onClick={() => void verify(jobId)}>核对中断</button>;
  if (action === "acknowledge" && jobId) {
    if (confirm !== jobId) return <button type="button" className={primary} disabled={disabled}
      onClick={() => setConfirm(jobId)}>确认中断</button>;
    return <>
      <span>允许后续任务执行？不会重发此消息。</span>
      <button type="button" disabled={disabled} className={primary}
        onClick={() => { setConfirm(undefined); void acknowledge(jobId); }}>确认允许</button>
      <button type="button" className={inline ? "disc-inline-btn" : "btn btn-soft"}
        onClick={() => setConfirm(undefined)}>取消</button>
    </>;
  }
  if (!action && !["paused", "blocked", "unknown"].includes(discussion.state)) return null;
  const label = action === "rebuild" || (!action && discussion.state === "unknown") ? "换新会话继续" : action === "continue" || discussion.state === "paused"
    ? (review ? "继续审核" : "继续讨论") : inline ? "重试" : "继续协作";
  return <button type="button" className={primary} disabled={disabled}
    onClick={() => void resume(discussion, action === "rebuild" || discussion.state === "unknown")}>{label}</button>;
}
