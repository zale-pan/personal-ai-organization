import { MessageBody } from "./MessageBody.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { PlanCard, type PlanSummary } from "./PlanCard.tsx";
import {
  DevelopmentRound,
  type CandidateDiffPreviewData,
  type DevelopmentRoundSummary,
} from "./DevelopmentRound.tsx";
import type { DiscussionSummary } from "./GroupSettings.tsx";

export interface TimelineRole {
  id: string;
  name: string;
  kind: string;
  agentConfig: string;
  backend?: string;
  model?: string | null;
  effort?: string | null;
  providerStatus: string;
}

export interface TimelineAttachment {
  name: string;
  mime: string;
  sha256: string;
}

export interface TimelineMessage {
  id: string;
  author: string;
  audience?: string[];
  body: string;
  roleId: string;
  attachments: TimelineAttachment[];
  createdAt?: string;
  source?: { sessionId?: string; turnId?: string; itemId?: string; attempt?: number } | null;
}

type TimelineEntry =
  | { kind: "message"; id: string; sortKey: string; order: number; data: TimelineMessage }
  | { kind: "discussion"; id: string; sortKey: string; order: number; data: DiscussionSummary }
  | { kind: "plan"; id: string; sortKey: string; order: number; data: PlanSummary }
  | { kind: "round"; id: string; sortKey: string; order: number; data: DevelopmentRoundSummary };

function roleDotClass(kind?: string): string {
  if (kind === "implementation") return "impl";
  if (kind === "review") return "rev";
  return "disc";
}

function roleKindLabel(kind?: string): string {
  if (kind === "implementation") return "实施";
  if (kind === "review") return "审核";
  if (kind === "discussion") return "讨论";
  return kind ?? "";
}

function discussionStateLabel(state: string): string {
  switch (state) {
    case "prepared":
      return "待开始";
    case "running":
      return "讨论中";
    case "paused":
      return "已暂停";
    case "blocked":
      return "已阻断";
    case "unknown":
      return "状态未知";
    case "completed":
      return "已完成";
    case "cancelled":
      return "已取消";
    default:
      return state;
  }
}

export function ChatTimeline({
  messages,
  discussions,
  plans,
  developmentRounds,
  roles,
  messageBindings,
  viewer,
  readOnly,
  busy,
  hasBanner,
  showTechnicalDetails = false,
  onDraftPlan,
  onDownloadAttachment,
  onOpenTaskFlow,
  onStartDiscussion,
  onResumeDiscussion,
  onCancelDiscussion,
  onReviewPlan,
  onDecidePlan,
  onFreezeAndDispatchPlan,
  onDispatchRound,
  onVerifyRound,
  onRetryRound,
  onApplyRound,
  onCloseRound,
  onRecoverRoundClosure,
  onFetchCandidateDiff,
}: {
  messages: TimelineMessage[];
  discussions: DiscussionSummary[];
  plans: PlanSummary[];
  developmentRounds: DevelopmentRoundSummary[];
  roles: TimelineRole[];
  messageBindings?: Record<string, { taskId: string; roundId: string; source: string }>;
  viewer: string;
  readOnly: boolean;
  busy: boolean;
  hasBanner: boolean;
  showTechnicalDetails?: boolean;
  onDraftPlan?: (message: TimelineMessage) => void;
  onDownloadAttachment: (attachment: TimelineAttachment) => Promise<void>;
  onOpenTaskFlow: (opener: HTMLElement | null, binding: { taskId: string; roundId?: string }) => void;
  onStartDiscussion: (disc: DiscussionSummary) => Promise<void>;
  onResumeDiscussion: (disc: DiscussionSummary, rebuildSession: boolean) => Promise<void>;
  onCancelDiscussion: (disc: DiscussionSummary) => Promise<void>;
  onReviewPlan: (plan: PlanSummary) => Promise<void>;
  onDecidePlan: (plan: PlanSummary, decision: "approve" | "reject", reason?: string) => Promise<void>;
  onFreezeAndDispatchPlan: (plan: PlanSummary) => Promise<void>;
  onDispatchRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onVerifyRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onRetryRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onApplyRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onCloseRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onRecoverRoundClosure: (round: DevelopmentRoundSummary) => Promise<void>;
  onFetchCandidateDiff?: (candidateId: string) => Promise<CandidateDiffPreviewData>;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const finishedDiscussions = discussions.filter(d => d.state === "completed" || d.state === "cancelled").length;
  const [atBottom, setAtBottom] = useState(true);
  const [hasUnseenUpdates, setHasUnseenUpdates] = useState(false);
  const prevCountRef = useRef(0);

  const parentIdsWithRetry = useMemo(
    () => new Set(developmentRounds.map((dr) => dr.parentRoundId).filter((id): id is string => Boolean(id))),
    [developmentRounds],
  );

  const entries = useMemo<TimelineEntry[]>(() => {
    const list: TimelineEntry[] = [];
    messages.forEach((m, idx) => {
      list.push({
        kind: "message",
        id: `msg:${m.id}`,
        sortKey: m.createdAt ?? `0000-00-00T00:00:00.${String(idx).padStart(6, "0")}Z`,
        order: 1,
        data: m,
      });
    });
    discussions.forEach((d) => {
      list.push({
        kind: "discussion",
        id: `disc:${d.id}`,
        sortKey: "9998-01-01T00:00:00.000Z",
        order: 2,
        data: d,
      });
    });
    plans.forEach((p) => {
      list.push({
        kind: "plan",
        id: `plan:${p.planId}:v${p.version}`,
        sortKey: p.createdAt ?? "9999-01-01T00:00:00.000Z",
        order: 3,
        data: p,
      });
    });
    developmentRounds.forEach((dr) => {
      list.push({
        kind: "round",
        id: `round:${dr.id}`,
        sortKey: dr.createdAt ?? "9999-01-02T00:00:00.000Z",
        order: 4,
        data: dr,
      });
    });
    list.sort((a, b) => {
      if (a.sortKey !== b.sortKey) return a.sortKey.localeCompare(b.sortKey);
      if (a.order !== b.order) return a.order - b.order;
      return a.id.localeCompare(b.id);
    });
    return list;
  }, [messages, discussions, plans, developmentRounds]);

  useEffect(() => {
    const count = entries.length;
    if (count > prevCountRef.current) {
      if (atBottom && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      } else if (prevCountRef.current > 0) {
        setHasUnseenUpdates(true);
      }
    }
    prevCountRef.current = count;
  }, [entries.length, atBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    setAtBottom(nearBottom);
    if (nearBottom) setHasUnseenUpdates(false);
  };

  const scrollToBottom = () => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      setAtBottom(true);
      setHasUnseenUpdates(false);
    }
  };

  return (
    <div
      ref={scrollRef}
      className={`messages stream-scroll ${hasBanner ? "has-banner" : ""}`}
      aria-label="messages"
      onScroll={handleScroll}
    >
      <div className="stream-inner">
        {entries.length === 0 && (
          <div className="empty center-blank">
            <p>今天想一起完成什么？</p>
          </div>
        )}

        {entries.map((entry) => {
          if (entry.kind === "message") {
            const message = entry.data;
            const mine = message.author === "user";
            const role = roles.find((item) => item.id === message.roleId);
            const binding = messageBindings?.[message.id];

            if (mine) {
              return (
                <article key={entry.id} className="message right msg-user-wrap">
                  <div className="bubble msg-user-bubble">
                    <MessageBody body={message.body} />
                    {message.attachments.length > 0 && (
                      <div className="attach-row">
                        {message.attachments.map((attachment) => (
                          <button
                            key={attachment.sha256}
                            type="button"
                            className="attachment attach-pill"
                            onClick={() => void onDownloadAttachment(attachment)}
                          >
                            📎 {attachment.name}
                          </button>
                        ))}
                      </div>
                    )}
{viewer === "owner" && !readOnly && onDraftPlan && (
                      <button type="button" className="btn btn-ghost message-plan-action" disabled={busy} onClick={() => onDraftPlan(message)}>整理为方案</button>
                    )}
                    {binding && (
                      <button
                        type="button"
                        className="task-flow-shortcut"
                        onClick={(e) => onOpenTaskFlow(e.currentTarget, binding)}
                      >
                        查看任务
                      </button>
                    )}
                  </div>
                </article>
              );
            }

            const isSystem = message.author === "system";
            const kindLabel = role ? roleKindLabel(role.kind) : "";
            const hasDistinctAuthor = Boolean(
              !isSystem &&
                message.author &&
                role &&
                message.author !== role.name &&
                message.author !== role.id,
            );
            const displayAuthor = isSystem
              ? "系统"
              : hasDistinctAuthor
                ? message.author
                : role
                  ? role.name
                  : message.author && message.author !== message.roleId
                    ? message.author
                    : message.roleId
                      ? `未知成员#${message.roleId.slice(0, 6)}`
                      : "未知成员";
            const hasTechDetails = Boolean(
              role ||
                message.roleId ||
                message.source?.sessionId ||
                message.source?.turnId ||
                message.source?.itemId ||
                typeof message.source?.attempt === "number",
            );

            return (
              <article key={entry.id} className="message left msg-agent-wrap">
                <div className="msg-agent-meta">
                  <span className={`role-dot ${isSystem ? "sys" : roleDotClass(role?.kind)}`} aria-hidden="true" />
                  <strong className="msg-agent-name">{displayAuthor}</strong>
                  {hasDistinctAuthor && role && <span className="role-kind-pill">{role.name}</span>}
                  {!isSystem && kindLabel && role?.name !== kindLabel && <span className="role-kind-pill">{kindLabel}</span>}
                  {!isSystem && !role && message.roleId && (
                    <span className="role-kind-pill muted">成员已移除</span>
                  )}
                  {isSystem && <span className="role-kind-pill muted">系统消息</span>}
                </div>
                <div className="bubble msg-agent-body">
                  <MessageBody body={message.body} />
                  {message.attachments.length > 0 && (
                    <div className="attach-row">
                      {message.attachments.map((attachment) => (
                        <button
                          key={attachment.sha256}
                          type="button"
                          className="attachment attach-pill"
                          onClick={() => void onDownloadAttachment(attachment)}
                        >
                          📎 {attachment.name}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="msg-footer-actions">
{viewer === "owner" && !readOnly && onDraftPlan && (
                      <button type="button" className="btn btn-ghost message-plan-action" disabled={busy} onClick={() => onDraftPlan(message)}>整理为方案</button>
                    )}
                    {binding && (
                      <button
                        type="button"
                        className="task-flow-shortcut"
                        onClick={(e) => onOpenTaskFlow(e.currentTarget, binding)}
                      >
                        查看任务
                      </button>
                    )}
                    {showTechnicalDetails && hasTechDetails && (
                      <details className="sub-fold msg-tech-fold">
                        <summary>技术详情</summary>
                        <div className="meta tech-detail-box">
                          {role ? (
                            <span>
                              角色：{role.name}（{roleKindLabel(role.kind)}） · ID {role.id}
                              {role.backend ? ` · ${role.backend}` : ""}
                              {role.model ? ` · ${role.model}${role.effort ? `/${role.effort}` : ""}` : ""}
                            </span>
                          ) : (
                            message.roleId && <span>原角色 ID：{message.roleId}</span>
                          )}
                          {message.source?.turnId && (
                            <span>
                              session {message.source.sessionId ?? "-"} · turn {message.source.turnId}
                              {message.source.itemId ? ` · item ${message.source.itemId}` : ""}
                              {typeof message.source.attempt === "number" ? ` · attempt ${message.source.attempt}` : ""}
                            </span>
                          )}
                        </div>
                      </details>
                    )}
                  </div>
                </div>
              </article>
            );
          }

          if (entry.kind === "discussion") {
            const d = entry.data;
            const participantNames = d.participantRoleIds
              .map((rid) => roles.find((r) => r.id === rid)?.name ?? `未知成员#${rid.slice(0, 6)}`)
              .join("、");
            const isTerminal = d.state === "completed" || d.state === "cancelled";
            if (isTerminal && !showHistory) return null;
            if (isTerminal) {
              return (
                <details key={entry.id} className="flow-fold" data-testid="discussion-card">
                  <summary>
                    <span className="fold-summary-left">
                      <span className={`tag ${d.state === "completed" ? "ok" : "muted"}`}>
                        {d.state === "completed" ? "讨论完成" : "讨论已取消"}
                      </span>
                      <span>
                        {participantNames} · 已完成 {d.completedTurns}/{d.maxTurns} 轮
                      </span>
                    </span>
                    <span className="flow-sub">技术详情</span>
                  </summary>
                  <div className="fold-body">
                    <div className="flow-sub mono">
                      讨论 ID：{d.id} · 任务：{d.taskId} · 轮次：{d.roundId}
                    </div>
                    {d.lastError && <div className="error">{d.lastError}</div>}
                  </div>
                </details>
              );
            }
            return (
              <article key={entry.id} className="flow-focus" data-testid="discussion-card" aria-label={`讨论 ${d.id}`}>
                <div className="flow-head">
                  <div>
                    <h3 className="flow-title">成员只读讨论 · {participantNames}</h3>
                    <div className="flow-sub">
                      已完成 {d.completedTurns}/{d.maxTurns} 轮（已预留 {d.reservedTurns} 轮）
                    </div>
                  </div>
                  <span className={`tag ${d.state === "running" ? "info" : d.state === "blocked" || d.state === "unknown" ? "err" : "warn"}`}>
                    {discussionStateLabel(d.state)}
                  </span>
                </div>
                {d.blockedReason && <div className="flow-note">阻断原因：{d.blockedReason}</div>}
                {d.lastError && <div className="error">{d.lastError}</div>}
                <details className="sub-fold">
                  <summary>技术详情</summary>
                  <div className="meta mono" style={{ marginTop: "4px" }}>
                    讨论 ID：{d.id} · 任务：{d.taskId} · 轮次：{d.roundId}
                  </div>
                </details>
                <div className="btn-row">
                  {d.state === "prepared" && (
                    <button type="button" className="btn btn-primary" disabled={readOnly || busy} onClick={() => void onStartDiscussion(d)}>
                      开始协作
                    </button>
                  )}
                  {(d.state === "paused" || d.state === "blocked" || d.state === "unknown") && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={readOnly || busy}
                      onClick={() => void onResumeDiscussion(d, d.state === "unknown")}
                    >
                      继续协作
                    </button>
                  )}
                  {(d.state === "prepared" || d.state === "running" || d.state === "paused" || d.state === "blocked") && (
                    <button
                      type="button"
                      className="btn btn-soft"
                      disabled={readOnly || busy}
                      onClick={() => void onCancelDiscussion(d)}
                    >
                      取消讨论
                    </button>
                  )}
                </div>
              </article>
            );
          }

          if (entry.kind === "plan") {
            const plan = entry.data;
            return (
              <PlanCard
                key={entry.id}
                plan={plan}
                viewer={viewer}
                readOnly={readOnly}
                busy={busy}
                hasDevelopmentRound={developmentRounds.some(
                  (dr) => dr.planId === plan.planId && dr.planVersion === plan.version,
                )}
                onReview={onReviewPlan}
                onDecide={onDecidePlan}
                onFreezeAndDispatch={onFreezeAndDispatchPlan}
              />
            );
          }

          const round = entry.data;
          return (
            <DevelopmentRound
              key={entry.id}
              round={round}
              viewer={viewer}
              readOnly={readOnly}
              busy={busy}
              hasChildRetry={parentIdsWithRetry.has(round.id)}
              onDispatch={onDispatchRound}
              onVerify={onVerifyRound}
              onRetry={onRetryRound}
              onApply={onApplyRound}
              onClose={onCloseRound}
              onRecoverClosure={onRecoverRoundClosure}
              onFetchCandidateDiff={onFetchCandidateDiff}
            />
          );
        })}
        {finishedDiscussions > 0 && <button type="button" className="btn btn-ghost history-toggle" onClick={() => setShowHistory(!showHistory)}>{showHistory ? "收起讨论记录" : `讨论记录 · ${finishedDiscussions}`}</button>}
      </div>

      {hasUnseenUpdates && (
        <button type="button" className="new-msg-pill" onClick={scrollToBottom}>
          ↓ 有新消息或状态更新
        </button>
      )}
    </div>
  );
}
