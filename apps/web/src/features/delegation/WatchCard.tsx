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

export function WatchCard({ item, disabled, available, hasInbox, onControl, onSettings, onOpen }: {
  item: WatchState; disabled: boolean; available: boolean; hasInbox: boolean;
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
  return <section className={attention ? "da-watch attention" : "da-watch"} aria-label="项目跟进">
    <header>
      <strong role="status">{watchLabel[item.status]}</strong>
      <span>{item.mode === "advance" ? "可推进任务" : "仅观察"}</span>
      <button type="button" className="da-link" disabled={disabled} onClick={() => onOpen(inbox)}>
        {inbox ? "查看待处理" : "项目任务"} →
      </button>
    </header>
    {item.taskTitle && <strong className="da-watch-task">{item.taskTitle}</strong>}
    <p>{item.summary || "等待项目任务更新。"}</p>
    <details>
      <summary>跟进记录 · {item.usage.requests} / {WATCH_MAX_REQUESTS} 次决策</summary>
      <p className="da-hint">你的要求 · {item.goal}</p>
      <p className="da-hint">
        {item.backendId === "openai-api" ? "OpenAI" : "DeepSeek"} · 跟进预算上限 ${WATCH_MAX_COST_USD.toFixed(2)}
        {item.lastCheckedAt && " · 上次检查 " + shortTime(item.lastCheckedAt)}
      </p>
      <ol className="da-log">{item.events.slice().reverse().map(({ at, text }, i) =>
        <li key={i}><time dateTime={at}>{shortTime(at)}</time>{text}</li>)}</ol>
    </details>
    {active && item.mode === "advance" && <p className="da-hint">暂停或停止跟进不会取消已派发的任务。</p>}
    {active && <div className="da-watch-controls">
      <small>{confirmStop ? "停止后需重新交办。" : shortTime(item.expiresAt) + " 截止"}</small>
      {confirmStop ? <>
        <button type="button" disabled={disabled} onClick={() => setConfirmStop(false)}>取消</button>
        <button type="button" disabled={disabled} onClick={() => onControl("stop")}>确认停止</button>
      </> : <>
        {running && <button type="button" disabled={disabled} onClick={() => onControl("pause")}>暂停跟进</button>}
        {resumable && (available
          ? <button type="button" disabled={disabled} onClick={() => onControl("resume")}>继续跟进</button>
          : <button type="button" disabled={disabled} onClick={e => onSettings(e.currentTarget)}>配置 API Key</button>)}
        <button type="button" disabled={disabled} onClick={() => setConfirmStop(true)}>停止</button>
      </>}
    </div>}
  </section>;
}
