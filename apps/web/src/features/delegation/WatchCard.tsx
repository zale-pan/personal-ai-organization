import { useState } from "react";
import { WATCH_MAX_COST_USD, WATCH_MAX_REQUESTS, type WatchState } from "../../../../../packages/contracts/watch.ts";

export const watchLabel: Record<WatchState["status"], string> = {
  watching: "跟进中", paused: "跟进暂停", attention: "等你处理", stopped: "已停止", done: "已完成",
};
export type WatchControl = "pause" | "resume" | "stop";

function shortTime(value: string) {
  return new Date(value).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export function WatchCard({ item, disabled, available, hasInbox, details, answered, onControl, onSettings, onOpen }: {
  item: WatchState; disabled: boolean; available: boolean; hasInbox: boolean;
  details: boolean; answered: boolean;
  onControl: (action: WatchControl) => void;
  onSettings: (node: HTMLElement) => void;
  onOpen: (inbox: boolean) => void;
}) {
  const [confirmStop, setConfirmStop] = useState(false);
  const running = item.status === "watching";
  const attention = item.status === "attention";
  const inbox = attention && hasInbox;
  const resumable = item.status === "paused" || attention;
  const active = running || resumable;
  const openTask = <button type="button" className="da-action" disabled={disabled} onClick={() => onOpen(inbox)}>
    {inbox ? "查看待处理" : "项目任务"} <span aria-hidden="true">→</span>
  </button>;
  const resume = available
    ? <button type="button" className="da-action" disabled={disabled} onClick={() => onControl("resume")}>继续跟进</button>
    : <button type="button" className="da-action" disabled={disabled} onClick={e => onSettings(e.currentTarget)}>配置 API Key</button>;
  const pause = <button type="button" className="da-action" disabled={disabled} onClick={() => onControl("pause")}>
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2" y="1.5" width="2.5" height="9" rx=".8"/><rect x="7.5" y="1.5" width="2.5" height="9" rx=".8"/>
    </svg>暂停跟进
  </button>;
  if (!details) return <section className="da-current" aria-label="项目跟进">
    <span role="status" className="da-sr">{watchLabel[item.status]}</span>
    {!answered && <p className="da-turn assistant">{item.summary || "我会留意项目的进展。"}</p>}
    {running ? pause : attention ? openTask : resumable ? resume : null}
  </section>;
  return <section className="da-watch" aria-label="跟进详情">
    <h3><span role="status">{watchLabel[item.status]}</span> · {item.mode === "advance" ? "可推进任务" : "仅观察"}</h3>
    {item.taskTitle && <p>{item.taskTitle}</p>}
    <p>{item.summary}</p>
    <div className="da-watch-controls">
      {confirmStop ? <>
        <button type="button" disabled={disabled} onClick={() => setConfirmStop(false)}>取消</button>
        <button type="button" className="da-danger" disabled={disabled} onClick={() => onControl("stop")}>确认停止</button>
      </> : <>
        {openTask}
        {running ? pause : resumable ? resume : null}
        {active && <button type="button" className="da-danger" disabled={disabled} onClick={() => setConfirmStop(true)}>停止</button>}
      </>}
    </div>
    {active && item.mode === "advance" && <p>暂停或停止跟进不会取消已派发的任务。</p>}
    <details>
      <summary>跟进记录</summary>
      <p>你的要求 · {item.goal}</p>
      <p>{item.backendId === "openai-api" ? "OpenAI" : "DeepSeek"} · {item.usage.requests} / {WATCH_MAX_REQUESTS} 次决策 · 上限 ${WATCH_MAX_COST_USD.toFixed(2)}</p>
      <p>{shortTime(item.expiresAt)} 截止{item.lastCheckedAt && " · 上次检查 " + shortTime(item.lastCheckedAt)}</p>
      <ol className="da-log">{item.events.slice().reverse().map(({ at, text }, i) =>
        <li key={i}><time dateTime={at}>{shortTime(at)}</time>{text}</li>)}</ol>
    </details>
  </section>;
}
