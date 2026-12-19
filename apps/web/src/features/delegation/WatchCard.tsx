import { useState } from "react";
import { providerName } from "./assistantProviders.ts";
import { WATCH_MAX_COST_USD, WATCH_MAX_REQUESTS, type WatchState } from "../../../../../packages/contracts/watch.ts";
import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";

export const watchLabel: Record<WatchState["status"], string> = {
  watching: "跟进中", paused: "跟进暂停", attention: "等你处理", stopped: "已停止", done: "已完成",
};
export type WatchControl = "pause" | "resume" | "stop";

function shortTime(value: string) {
  return new Date(value).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

const day = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" });
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

// The controller appends events in order. Several transitions can share a
// timestamp, including the result of an operation and the next model call.
function ActivityLog({ item, since = 0, earlierOnly = false }: { item: WatchState; since?: number; earlierOnly?: boolean }) {
  const hasSummary = item.events.at(-1)?.text === item.summary;
  const events = item.events.slice(0, earlierOnly && hasSummary ? -1 : undefined).reverse();
  return <>
    {!earlierOnly && !hasSummary && <p className="da-important" aria-live="polite">{item.summary}</p>}
    {!!events.length && <ol className="da-timeline" aria-label="跟进记录">
      {events.map(({ at, text }, i) => {
        const date = day.format(new Date(at));
        const firstOfDay = !i || date !== day.format(new Date(events[i-1].at));
        return <li key={events.length - i}>
          {since > 0 && since === i && <div className="da-marker">上次离开</div>}
          {firstOfDay && <div className="da-date">{date}</div>}
          <div className="da-event">
            <time dateTime={at} title={shortTime(at)}>{clock.format(new Date(at))}</time>
            <span>{text}</span>
          </div>
        </li>;
      })}
    </ol>}
  </>;
}

function actionFor(row: WorkSummary): string {
  if (row.review && (row.kind === "round" || row.kind === "direct")) return "审查改动";
  if (!row.conversations.length) return "查看任务";
  if (row.kind === "plan") return "查看方案";
  if (row.kind === "round") return "查看实施";
  if (row.kind === "discussion") return "查看讨论";
  if (row.kind === "direct") return "查看修改";
  return "查看任务";
}

export function WatchCard({ item, disabled, available, hasInbox, adoptionOnly, details, activity, since, answered, compact, links, onOpenWork, onControl, onSettings, checking, onOpen }: {
  item: WatchState; disabled: boolean; available: boolean; hasInbox: boolean;
  activity: boolean; since: number; adoptionOnly: boolean;
  details: boolean; answered: boolean; compact: boolean;
  links: WorkSummary[];
  onOpenWork: (row: WorkSummary) => void;
  onControl: (action: WatchControl) => void;
  onSettings: (node: HTMLElement) => void;
  checking: boolean;
  onOpen: (inbox: boolean) => void;
}) {
  const [confirmStop, setConfirmStop] = useState(false);
  const running = item.status === "watching";
  const attention = item.status === "attention";
  const hasPending = (running || attention || item.status === "paused") && !!item.pendingItems?.length;
  const inbox = (attention || hasPending) && hasInbox;
  const resumable = item.status === "paused" || attention;
  const active = running || resumable;
  const actions = links.length > 0 && <div className="da-next" role="group" aria-label="需要你处理">
    {links.map(row => <button type="button" key={row.kind + ":" + row.id}
      className={links.length === 1 ? "da-primary" : "da-many"} title={row.title}
      disabled={disabled} onClick={() => onOpenWork(row)}>
      <strong>{actionFor(row)}</strong><span>{row.title}</span><i aria-hidden="true">→</i>
    </button>)}
  </div>;
  const openTask = <button type="button" className="da-action" disabled={disabled} onClick={() => onOpen(inbox)}>
    {inbox ? "查看待处理" : "项目任务"} <span aria-hidden="true">→</span>
  </button>;
  const resume = available || item.backendId === "codex-cli"
    ? <button type="button" className="da-action" disabled={disabled} onClick={() => onControl("resume")}
      title={item.backendId === "codex-cli" && item.model ? "沿用本机 Codex · " + item.model + " 和剩余额度" : undefined}>
      {checking ? "正在检查 Codex…" : "继续跟进"}
    </button>
    : <button type="button" className="da-action" disabled={disabled} onClick={e => onSettings(e.currentTarget)}>配置 API Key</button>;
  const pause = <button type="button" className="da-action" disabled={disabled} onClick={() => onControl("pause")}>
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="2" y="1.5" width="2.5" height="9" rx=".8"/><rect x="7.5" y="1.5" width="2.5" height="9" rx=".8"/>
    </svg>暂停跟进
  </button>;
  if (!details && !activity) return <section className="da-current" aria-label="项目跟进">
    <span role="status" className="da-sr">{links.length ? watchLabel.attention : watchLabel[item.status]}</span>
    {!answered && <p aria-live="polite" className={compact ? "da-important" : "da-turn assistant"}>
      {item.summary || "我会留意项目的进展。"}
    </p>}
    {actions}
    {!adoptionOnly && <div className="da-inline-actions">
      {!links.length && (attention || hasPending) && openTask}
      {running ? pause : resumable ? resume : null}
    </div>}
  </section>;
  const mode = adoptionOnly ? "验收通过" : item.mode === "advance" ? "可推进任务" : "仅观察";
  const scope = item.plan ? (item.taskTitle || "指定方案") + " · 第 " + item.plan.version + " 版"
    : item.taskTitle || (item.taskId ? "指定任务" : "整个项目");
  const terms = <details className="da-terms">
    <summary>{activity ? "我的要求和时限" : "跟进记录"}</summary>
    <p>你的要求 · {item.goal}</p>
    <p>{shortTime(item.expiresAt)} 截止{item.lastCheckedAt && " · 上次检查 " + shortTime(item.lastCheckedAt)}</p>
    <p>{providerName[item.backendId]}{item.model && " · " + item.model}
      {" · "}{item.usage.requests} / {WATCH_MAX_REQUESTS} 次决策 · {item.backendId === "codex-cli"
        ? "使用登录账号额度" : "上限 $" + WATCH_MAX_COST_USD.toFixed(2)}</p>
    {!activity && <ActivityLog item={item} earlierOnly/>}
  </details>;
  return <section className={activity ? "da-watch da-activity" : "da-watch"} aria-label={activity ? "跟进动态" : "跟进详情"}>
    <h3><span role="status">{watchLabel[item.status]}</span>{!activity && " · " + mode}</h3>
    {activity ? <p className="da-scope">{mode} · {scope}</p> : <>{item.taskTitle && <p>{scope}</p>}<p>{item.summary}</p></>}
    {actions}
    <div className="da-watch-controls">
      {confirmStop ? <>
        <button type="button" disabled={disabled} onClick={() => setConfirmStop(false)}>取消</button>
        <button type="button" className="da-danger" disabled={disabled} onClick={() => onControl("stop")}>确认停止</button>
      </> : <>
        {!adoptionOnly && openTask}
        {!adoptionOnly && (running ? pause : resumable ? resume : null)}
        {active && <button type="button" className="da-danger" disabled={disabled} onClick={() => setConfirmStop(true)}>停止</button>}
      </>}
    </div>
    {active && item.mode === "advance" && (!activity || confirmStop) && !adoptionOnly && <p>暂停或停止跟进不会取消已派发的任务。</p>}
    {terms}
    {activity && <ActivityLog item={item} since={since}/>}
  </section>;
}
