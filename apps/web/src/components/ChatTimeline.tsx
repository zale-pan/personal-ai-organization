import { MessageBody } from "./MessageBody.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AtelierLogo,
  BugIcon,
  CheckIcon,
  CodeIcon,
  CopyIcon,
  PaperclipIcon,
  ShieldIcon,
  SparklesIcon,
  UsersIcon,
} from "./Icons.tsx";
import { PlanCard, type PlanSummary } from "./PlanCard.tsx";
import { DirectBuildCard, type DirectBuildItem } from "./DirectBuildCard.tsx";
import {
  DevelopmentRound,
  type CandidateDiffPreviewData,
  type DevelopmentRoundSummary,
} from "./DevelopmentRound.tsx";
import { providerStatusLabel, type DiscussionSummary } from "./GroupSettings.tsx";
import { discussionStateLabel, formatDiscussionError, isBackendConfigError } from "../discussion-status.ts";
import { avatarInitial, roleToneIndex } from "../role-tone.ts";

const SCENARIO_STARTERS = [
  {
    id: "arch",
    label: "架构讨论",
    icon: SparklesIcon,
    prompt: "帮我梳理这个项目的目录结构和核心模块，并讨论架构改进方向",
  },
  {
    id: "feature",
    label: "功能实施",
    icon: CodeIcon,
    prompt: "针对新需求先一起拆解实现方案与文件改动边界",
  },
  {
    id: "review",
    label: "代码审查",
    icon: ShieldIcon,
    prompt: "检查当前代码里的潜在风险与边界条件，给出改进清单",
  },
  {
    id: "debug",
    label: "问题排查",
    icon: BugIcon,
    prompt: "梳理最近改动的影响范围、定位异常原因并补充验证方案",
  },
] as const;

export interface TimelineRole {
  id: string;
  name: string;
  kind: string;
  agentConfig: string;
  backend?: string;
  model?: string | null;
  effort?: string | null;
  configValid?: boolean;
  configReason?: string | null;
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
  roleId: string | null;
  attachments: TimelineAttachment[];
  createdAt?: string;
  source?: { sessionId?: string; turnId?: string; itemId?: string; attempt?: number } | null;
}

export interface PendingTimelineMessage {
  tempId: string;
  conversationId: string;
  body: string;
  createdAt: string;
  status: "sending" | "failed";
  error?: string;
  attachments?: Array<{ name: string; mime: string }>;
}

type TimelineEntry =
  | { kind: "message"; id: string; sortKey: string; order: number; data: TimelineMessage }
  | { kind: "pending_message"; id: string; sortKey: string; order: number; data: PendingTimelineMessage }
  | { kind: "discussion"; id: string; sortKey: string; order: number; data: DiscussionSummary }
  | { kind: "plan"; id: string; sortKey: string; order: number; data: PlanSummary }
  | { kind: "round"; id: string; sortKey: string; order: number; data: DevelopmentRoundSummary }
  | { kind: "direct_build"; id: string; sortKey: string; order: number; data: DirectBuildItem };

const HANDOFF_HEADER_RE = /^【来自「([^」]+)」的会话流转】\s*(?:\r?\n)*([\s\S]*)$/;
const LEGACY_PLAN_REVIEW_RE = /^\[Plan Review Request\]\r?\n([\s\S]*)$/;
const PLAN_REVIEW_PREFIX_RE = /^\[方案评审\]\s*([\s\S]*)$/;
const LEGACY_PLAN_META_LINE_RE = /^(?:Plan ID|Version|Fingerprint|Inputs):/;

function formatMessageTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function parseHandoffMessage(body: string): { sourceTitle: string; content: string } | null {
  const match = body.match(HANDOFF_HEADER_RE);
  if (!match) return null;
  return {
    sourceTitle: match[1],
    content: match[2] ?? "",
  };
}

function parsePlanReviewMessage(body: string): { content: string } | null {
  const legacyMatch = body.match(LEGACY_PLAN_REVIEW_RE);
  if (legacyMatch) {
    const rest = legacyMatch[1] ?? "";
    const lines = rest.split(/\r?\n/);
    const kept: string[] = [];
    let inHeader = true;
    for (const line of lines) {
      if (inHeader) {
        if (line.trim() === "") {
          inHeader = false;
          kept.push(line);
          continue;
        }
        if (LEGACY_PLAN_META_LINE_RE.test(line)) {
          continue;
        }
      }
      kept.push(line);
    }
    return { content: kept.join("\n").trimStart() };
  }
  const newMatch = body.match(PLAN_REVIEW_PREFIX_RE);
  if (newMatch) {
    return { content: (newMatch[1] ?? "").trimStart() };
  }
  return null;
}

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

export function ChatTimeline({
  workspaceName = "当前工作区",
  conversationId = null,
  conversationSwitching = false,
  messages,
  pendingMessages = [],
  discussions,
  plans,
  developmentRounds,
  directBuilds = [],
  queueJobs,
  roles,
  messageBindings,
  viewer,
  readOnly,
  busy,
  busyDirectBuildId = null,
  hasBanner,
  hasActiveWork = false,
  activityLabel = "",
  showTechnicalDetails = false,
  onPickStarterPrompt,
  onMentionRole,
  onOpenMembersSettings,
  onDraftPlan,
  onHandoffMessage,
  onRetryPendingMessage,
  onDismissPendingMessage,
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
  onApplyDirectBuild,
  onDiscardDirectBuild,
  onFetchCandidateDiff,
}: {
  workspaceName?: string;
  conversationId?: string | null;
  conversationSwitching?: boolean;
  messages: TimelineMessage[];
  pendingMessages?: PendingTimelineMessage[];
  discussions: DiscussionSummary[];
  plans: PlanSummary[];
  developmentRounds: DevelopmentRoundSummary[];
  directBuilds?: DirectBuildItem[];
  queueJobs?: Array<{ id: string; state: string }>;
  roles: TimelineRole[];
  messageBindings?: Record<string, { taskId: string; roundId: string; source: string }>;
  viewer: string;
  readOnly: boolean;
  busy: boolean;
  busyDirectBuildId?: string | null;
  hasBanner: boolean;
  hasActiveWork?: boolean;
  activityLabel?: string;
  showTechnicalDetails?: boolean;
  onPickStarterPrompt?: (text: string) => void;
  onMentionRole?: (role: TimelineRole) => void;
  onOpenMembersSettings?: (opener: HTMLElement | null) => void;
  onDraftPlan?: (message: TimelineMessage) => void;
  onHandoffMessage?: (message: TimelineMessage) => void;
  onRetryPendingMessage?: (tempId: string) => void;
  onDismissPendingMessage?: (tempId: string) => void;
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
  onApplyDirectBuild?: (build: DirectBuildItem) => Promise<void>;
  onDiscardDirectBuild?: (build: DirectBuildItem) => Promise<void>;
  onFetchCandidateDiff?: (candidateId: string) => Promise<CandidateDiffPreviewData>;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [dismissedDiscussionIds, setDismissedDiscussionIds] = useState<Record<string, boolean>>({});
  const finishedDiscussions = discussions.filter(d => d.state === "completed" || d.state === "cancelled").length;
  const [atBottom, setAtBottom] = useState(true);
  const [hasUnseenUpdates, setHasUnseenUpdates] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevCountRef = useRef(0);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = async (messageId: string, text: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedId(messageId);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedId((current) => (current === messageId ? null : current));
      }, 1500);
    } catch {
      /* ignore clipboard denial */
    }
  };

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
    pendingMessages.forEach((pm) => {
      list.push({
        kind: "pending_message",
        id: `pending:${pm.tempId}`,
        sortKey: pm.createdAt,
        order: 1,
        data: pm,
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
    directBuilds.forEach((db) => {
      if (db.state === "discarded" || (db.state === "ready" && db.changedFilesCount === 0)) return;
      list.push({
        kind: "direct_build",
        id: `direct-build:${db.id}`,
        sortKey: db.createdAt ?? "9999-01-03T00:00:00.000Z",
        order: 5,
        data: db,
      });
    });
    list.sort((a, b) => {
      if (a.sortKey !== b.sortKey) return a.sortKey.localeCompare(b.sortKey);
      if (a.order !== b.order) return a.order - b.order;
      return a.id.localeCompare(b.id);
    });
    return list;
  }, [messages, pendingMessages, discussions, plans, developmentRounds, directBuilds]);

  useEffect(() => {
    prevCountRef.current = 0;
    setHasUnseenUpdates(false);
    setAtBottom(true);
  }, [conversationId]);

  useEffect(() => {
    if (conversationSwitching) return;
    const count = entries.length;
    if (count > prevCountRef.current) {
      if (atBottom && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      } else if (prevCountRef.current > 0) {
        setHasUnseenUpdates(true);
      }
    }
    prevCountRef.current = count;
  }, [entries.length, atBottom, conversationSwitching, conversationId]);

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
      <div className={`stream-inner${conversationSwitching ? " switching" : ""}`}>
        {entries.length === 0 && (
          <div className="empty center-blank">
            <div className="onboarding-card studio-hero">
              <div className="onboarding-head studio-hero-head">
                <AtelierLogo size={34} />
                <h2 className="onboarding-title">{workspaceName}</h2>
                <p className="onboarding-tagline">选择一个场景开始，或点击右侧成员直接 @ 对话</p>
              </div>

              <div className="onboarding-members studio-hero-members" aria-label="已配置成员预览">
                {roles.length > 0 ? (
                  roles.map((role) => {
                    const toneIndex = roleToneIndex(role.id || role.name);
                    const isReady =
                      role.configValid !== false &&
                      (role.providerStatus === "ready" || role.providerStatus === "running");
                    const statusLabel =
                      role.configValid === false ? "配置失效" : providerStatusLabel(role.providerStatus);
                    return (
                      <button
                        key={role.id}
                        type="button"
                        className={
                          isReady
                            ? `onboarding-member-pill role-tone-${toneIndex} is-ready`
                            : "onboarding-member-pill is-unready"
                        }
                        data-role-tone={isReady ? toneIndex : undefined}
                        disabled={isReady && readOnly}
                        title={
                          isReady
                            ? `点击 @ 提及 ${role.name}`
                            : "配置未就绪，点击前往配置"
                        }
                        onClick={(e) => {
                          if (isReady) {
                            onMentionRole?.(role);
                          } else {
                            onOpenMembersSettings?.(e.currentTarget);
                          }
                        }}
                      >
                        <span
                          className={isReady ? "sig-queued" : "sig-unknown"}
                          aria-hidden="true"
                        />
                        <span className="onboarding-member-name">@{role.name}</span>
                        <span className="onboarding-member-status">{isReady ? "在线" : statusLabel}</span>
                      </button>
                    );
                  })
                ) : (
                  <span className="onboarding-empty-members">暂未配置成员，可先添加角色与模型凭据</span>
                )}
              </div>

              <div className="onboarding-prompts" aria-label="推荐开场提示">
                {SCENARIO_STARTERS.map((item) => {
                  const ScenarioIcon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="onboarding-prompt-chip studio-scenario-card"
                      disabled={readOnly}
                      onClick={() => onPickStarterPrompt?.(item.prompt)}
                    >
                      <span className="studio-scenario-top">
                        <span className="studio-scenario-label">
                          <ScenarioIcon size={15} className="studio-scenario-icon" />
                          <span>{item.label}</span>
                        </span>
                        <span className="onboarding-prompt-arrow" aria-hidden="true">→</span>
                      </span>
                      <span className="studio-scenario-preview">{item.prompt}</span>
                    </button>
                  );
                })}
              </div>

              {onOpenMembersSettings && roles.length === 0 && (
                <div className="onboarding-footer studio-hero-footer">
                  <button
                    type="button"
                    className="btn btn-soft onboarding-config-btn"
                    onClick={(e) => onOpenMembersSettings(e.currentTarget)}
                  >
                    <UsersIcon size={14} />
                    <span>配置成员与模型凭据</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {entries.map((entry, entryIndex) => {
          if (entry.kind === "pending_message") {
            const pm = entry.data;
            const timeLabel = formatMessageTime(pm.createdAt);
            return (
              <article
                key={entry.id}
                className={`message right msg-user-wrap msg-pending ${pm.status === "failed" ? "msg-pending-failed" : "msg-pending-sending"}`}
                data-testid="pending-message"
              >
                <div className="bubble msg-user-bubble">
                  <MessageBody body={pm.body} />
                  {pm.attachments && pm.attachments.length > 0 && (
                    <div className="attach-row">
                      {pm.attachments.map((attachment, idx) => (
                        <span key={`${attachment.name}-${idx}`} className="attach-pill">
                          <PaperclipIcon size={13} />
                          <span>{attachment.name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="msg-user-footer">
                  {pm.status === "sending" ? (
                    <span className="msg-pending-status" role="status">发送中…</span>
                  ) : (
                    <div className="msg-pending-error-row" role="alert">
                      <span className="msg-pending-error-text">{pm.error || "发送失败"}</span>
                      {onRetryPendingMessage && (
                        <button
                          type="button"
                          className="msg-action-btn msg-pending-retry-btn"
                          onClick={() => onRetryPendingMessage(pm.tempId)}
                        >
                          重试
                        </button>
                      )}
                      {onDismissPendingMessage && (
                        <button
                          type="button"
                          className="msg-action-btn msg-pending-dismiss-btn"
                          onClick={() => onDismissPendingMessage(pm.tempId)}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  )}
                  {timeLabel && (
                    <time className="msg-time" dateTime={pm.createdAt}>
                      {timeLabel}
                    </time>
                  )}
                </div>
              </article>
            );
          }

          if (entry.kind === "message") {
            const message = entry.data;
            const authorLower = message.author.toLowerCase();
            const mine = authorLower === "user" || authorLower === "owner";
            const role = message.roleId ? roles.find((item) => item.id === message.roleId) : undefined;
            const binding = messageBindings?.[message.id];
            const timeLabel = formatMessageTime(message.createdAt);

            if (mine) {
              const handoff = parseHandoffMessage(message.body);
              const planReview = handoff ? null : parsePlanReviewMessage(message.body);
              const displayBody = handoff ? handoff.content : planReview ? planReview.content : message.body;
              return (
                <article key={entry.id} className="message right msg-user-wrap">
                  <div className="bubble msg-user-bubble">
                    {handoff && (
                      <div className="msg-handoff-tag">
                        <span className="msg-handoff-dot" aria-hidden="true" />
                        <span>会话流转 · 来自「{handoff.sourceTitle}」</span>
                      </div>
                    )}
                    {planReview && (
                      <div className="msg-handoff-tag">
                        <span className="msg-handoff-dot" aria-hidden="true" />
                        <span>方案评审</span>
                      </div>
                    )}
                    <MessageBody body={displayBody} />
                    {message.attachments.length > 0 && (
                      <div className="attach-row">
                        {message.attachments.map((attachment) => (
                          <button
                            key={attachment.sha256}
                            type="button"
                            className="attachment attach-pill"
                            onClick={() => void onDownloadAttachment(attachment)}
                          >
                            <PaperclipIcon size={13} />
                            <span>{attachment.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="msg-user-footer">
                    <div className={`msg-action-bar right${copiedId === message.id || Boolean(binding) ? " is-visible" : ""}`}>
                      <button
                        type="button"
                        className="msg-action-btn"
                        onClick={() => void handleCopy(message.id, message.body)}
                      >
                        {copiedId === message.id ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                        <span>{copiedId === message.id ? "已复制" : "复制"}</span>
                      </button>
                      {viewer === "owner" && !readOnly && onDraftPlan && (
                        <button
                          type="button"
                          className="msg-action-btn message-plan-action"
                          disabled={busy}
                          onClick={() => onDraftPlan(message)}
                        >
                          整理为方案
                        </button>
                      )}
                      {!readOnly && onHandoffMessage && (
                        <button
                          type="button"
                          className="msg-action-btn"
                          disabled={busy}
                          onClick={() => onHandoffMessage(message)}
                        >
                          流转
                        </button>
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
                    {timeLabel && (
                      <time className="msg-time" dateTime={message.createdAt}>
                        {timeLabel}
                      </time>
                    )}
                  </div>
                </article>
              );
            }

            const isSystem = message.author === "system";
            const kindLabel = role ? roleKindLabel(role.kind) : "";
            const displayAuthor = isSystem
              ? "系统"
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

            if (isSystem) {
              return (
                <article key={entry.id} className="message left msg-system-wrap">
                  <div className="msg-agent-meta">
                    <span className="role-dot sys" aria-hidden="true" />
                    <strong className="msg-agent-name">系统</strong>
                    <span className="role-kind-pill muted">系统消息</span>
                    {timeLabel && (
                      <time className="msg-time" dateTime={message.createdAt}>
                        {timeLabel}
                      </time>
                    )}
                  </div>
                  <div className="bubble msg-system-card">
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
                            <PaperclipIcon size={13} />
                            <span>{attachment.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className={`msg-action-bar left${copiedId === message.id || Boolean(binding) ? " is-visible" : ""}`}>
                    <button
                      type="button"
                      className="msg-action-btn"
                      onClick={() => void handleCopy(message.id, message.body)}
                    >
                      {copiedId === message.id ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                      <span>{copiedId === message.id ? "已复制" : "复制"}</span>
                    </button>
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

            const toneIndex = roleToneIndex(role?.id || role?.name || message.roleId || displayAuthor);

            let isGroupedContinuation = false;
            if (entryIndex > 0) {
              const prevEntry = entries[entryIndex - 1];
              if (prevEntry?.kind === "message") {
                const prevMsg = prevEntry.data;
                const prevAuthorLower = prevMsg.author.toLowerCase();
                const prevIsMine = prevAuthorLower === "user" || prevAuthorLower === "owner";
                const prevIsSystem = prevMsg.author === "system";
                if (!prevIsMine && !prevIsSystem) {
                  const prevRole = prevMsg.roleId ? roles.find((item) => item.id === prevMsg.roleId) : undefined;
                  const prevDisplayAuthor = prevRole
                    ? prevRole.name
                    : prevMsg.author && prevMsg.author !== prevMsg.roleId
                      ? prevMsg.author
                      : prevMsg.roleId
                        ? `未知成员#${prevMsg.roleId.slice(0, 6)}`
                        : "未知成员";
                  const sameSender = message.roleId
                    ? prevMsg.roleId === message.roleId
                    : !prevMsg.roleId && prevDisplayAuthor === displayAuthor;
                  if (sameSender) {
                    const tCurr = message.createdAt ? new Date(message.createdAt).getTime() : NaN;
                    const tPrev = prevMsg.createdAt ? new Date(prevMsg.createdAt).getTime() : NaN;
                    if (Number.isNaN(tCurr) || Number.isNaN(tPrev) || Math.abs(tCurr - tPrev) <= 5 * 60 * 1000) {
                      isGroupedContinuation = true;
                    }
                  }
                }
              }
            }

            return (
              <article
                key={entry.id}
                className={`message left msg-agent-row role-tone-${toneIndex}${isGroupedContinuation ? " is-grouped" : ""}`}
                data-role-tone={toneIndex}
              >
                {isGroupedContinuation ? (
                  <div className="msg-agent-avatar-spacer" aria-hidden="true" />
                ) : (
                  <div className="msg-agent-avatar" aria-hidden="true">
                    {avatarInitial(displayAuthor)}
                  </div>
                )}
                <div className="msg-agent-col">
                  {!isGroupedContinuation && (
                    <div className="msg-agent-meta">
                      <strong className="msg-agent-name">{displayAuthor}</strong>
                      {kindLabel && displayAuthor !== kindLabel && (
                        <span className="role-kind-pill tinted">{kindLabel}</span>
                      )}
                      {role?.model && <span className="role-model-pill">{role.model}</span>}
                      {!role && message.roleId && <span className="role-kind-pill muted">成员已移除</span>}
                      {timeLabel && (
                        <time className="msg-time" dateTime={message.createdAt}>
                          {timeLabel}
                        </time>
                      )}
                    </div>
                  )}
                  <div className="bubble msg-agent-card msg-agent-body">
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
                            <PaperclipIcon size={13} />
                            <span>{attachment.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className={`msg-action-bar left${copiedId === message.id || Boolean(binding) ? " is-visible" : ""}`}>
                    <button
                      type="button"
                      className="msg-action-btn"
                      onClick={() => void handleCopy(message.id, message.body)}
                    >
                      {copiedId === message.id ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                      <span>{copiedId === message.id ? "已复制" : "复制"}</span>
                    </button>
                    {viewer === "owner" && !readOnly && onDraftPlan && (
                      <button
                        type="button"
                        className="msg-action-btn message-plan-action"
                        disabled={busy}
                        onClick={() => onDraftPlan(message)}
                      >
                        整理为方案
                      </button>
                    )}
                    {!readOnly && onHandoffMessage && (
                      <button
                        type="button"
                        className="msg-action-btn"
                        disabled={busy}
                        onClick={() => onHandoffMessage(message)}
                      >
                        流转
                      </button>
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
            if (isTerminal && (!showTechnicalDetails || !showHistory)) return null;
            if (isTerminal) {
              return (
                <details key={entry.id} className="flow-fold" data-testid="discussion-card">
                  <summary>
                    <span className="fold-summary-left">
                      <span className={`tag ${d.state === "completed" ? "ok" : "muted"}`}>
                        {discussionStateLabel(d.state)}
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

            const isActive = d.state === "running" || d.state === "prepared";
            if (isActive) {
              return (
                <div
                  key={entry.id}
                  className="disc-inline-strip tone-running"
                  data-testid="discussion-card"
                  role="status"
                  aria-label={`${participantNames} ${d.state === "running" ? "正在思考" : "等待启动"}`}
                >
                  <div className="disc-inline-main">
                    <span className="sig-running" aria-hidden="true" />
                    <span className="disc-inline-who">{participantNames}</span>
                    <span className="disc-inline-msg">
                      {d.state === "running" ? "正在思考…" : "等待启动"}
                    </span>
                  </div>
                  <div className="disc-inline-actions">
                    {d.state === "prepared" && (
                      <button
                        type="button"
                        className="disc-inline-btn primary"
                        disabled={readOnly || busy}
                        onClick={() => void onStartDiscussion(d)}
                      >
                        开始
                      </button>
                    )}
                    <button
                      type="button"
                      className="disc-inline-btn"
                      disabled={readOnly || busy}
                      onClick={() => void onCancelDiscussion(d)}
                    >
                      取消
                    </button>
                  </div>
                  {showTechnicalDetails && (
                    <details className="sub-fold disc-inline-tech">
                      <summary>技术详情</summary>
                      <div className="meta mono">
                        讨论 ID：{d.id} · 任务：{d.taskId} · 轮次：{d.roundId} · 进度：{d.completedTurns}/{d.maxTurns}
                      </div>
                    </details>
                  )}
                </div>
              );
            }

            if (dismissedDiscussionIds[d.id]) return null;
            const isErrorTone = d.state === "failed" || d.state === "unknown" || d.state === "budget_exhausted";
            const canResume = d.state === "paused" || d.state === "blocked" || d.state === "unknown";
            const canCancelOnBackend = d.state === "paused" || d.state === "blocked";
            const rawDetail = d.lastError || d.blockedReason || null;
            const friendlyDetail = formatDiscussionError(rawDetail);
            const handleDismissOrCancel = () => {
              if (!canCancelOnBackend || readOnly) {
                setDismissedDiscussionIds((prev) => ({ ...prev, [d.id]: true }));
                return;
              }
              void onCancelDiscussion(d).catch(() => {
                setDismissedDiscussionIds((prev) => ({ ...prev, [d.id]: true }));
              });
            };

            return (
              <div
                key={entry.id}
                className={`disc-inline-strip ${isErrorTone ? "tone-err" : "tone-warn"}`}
                data-testid="discussion-card"
                role="status"
                aria-label={`${participantNames} ${discussionStateLabel(d.state)}`}
              >
                <div className="disc-inline-main">
                  <span
                    className={isErrorTone ? "sig-fail" : "sig-unknown"}
                    aria-hidden="true"
                  />
                  <span className={`disc-inline-badge ${isErrorTone ? "err" : "warn"}`}>
                    {discussionStateLabel(d.state)}
                  </span>
                  <span className="disc-inline-who">{participantNames}</span>
                  <span className="disc-inline-sep" aria-hidden="true">·</span>
                  <span className="disc-inline-msg">{friendlyDetail}</span>
                </div>
                <div className="disc-inline-actions">
                  {onOpenMembersSettings && isBackendConfigError(rawDetail || friendlyDetail) && (
                    <button
                      type="button"
                      className="disc-inline-btn primary"
                      onClick={(e) => onOpenMembersSettings(e.currentTarget)}
                    >
                      去配置
                    </button>
                  )}
                  {canResume && (
                    <button
                      type="button"
                      className="disc-inline-btn primary"
                      disabled={readOnly || busy}
                      onClick={() => void onResumeDiscussion(d, d.state === "unknown")}
                    >
                      重试
                    </button>
                  )}
                  <button
                    type="button"
                    className="disc-inline-btn"
                    disabled={canCancelOnBackend && !readOnly && busy}
                    onClick={handleDismissOrCancel}
                  >
                    关闭
                  </button>
                </div>
                {showTechnicalDetails && (
                  <details className="sub-fold disc-inline-tech">
                    <summary>技术详情</summary>
                    <div className="meta mono">
                      讨论 ID：{d.id} · 状态：{d.state} · 任务：{d.taskId} · 轮次：{d.roundId}
                      {rawDetail ? ` · 原始错误：${rawDetail}` : ""}
                    </div>
                  </details>
                )}
              </div>
            );
          }

          if (entry.kind === "plan") {
            const plan = entry.data;
            const viewerRole = viewer === "owner" ? null : roles.find((r) => r.id === viewer);
            const viewerName = viewer === "owner" ? "群主" : (viewerRole?.name ?? viewer);
            return (
              <PlanCard
                key={entry.id}
                plan={plan}
                viewer={viewer}
                viewerDisplayName={viewerName}
                readOnly={readOnly}
                busy={busy}
                showTechnicalDetails={showTechnicalDetails}
                hasDevelopmentRound={developmentRounds.some(
                  (dr) => dr.planId === plan.planId && dr.planVersion === plan.version,
                )}
                onReview={onReviewPlan}
                onDecide={onDecidePlan}
                onFreezeAndDispatch={onFreezeAndDispatchPlan}
              />
            );
          }

          if (entry.kind === "direct_build") {
            return (
              <DirectBuildCard
                key={entry.id}
                build={entry.data}
                readOnly={readOnly}
                busy={busyDirectBuildId === entry.data.id}
                onApply={onApplyDirectBuild}
                onDiscard={onDiscardDirectBuild}
                onFetchCandidateDiff={onFetchCandidateDiff}
                onOpenMembersSettings={onOpenMembersSettings}
              />
            );
          }

          const round = entry.data;
          return (
            <DevelopmentRound
              key={entry.id}
              round={round}
              queueJobs={queueJobs}
              viewer={viewer}
              readOnly={readOnly}
              busy={busy}
              showTechnicalDetails={showTechnicalDetails}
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
        {showTechnicalDetails && finishedDiscussions > 0 && (
          <button
            type="button"
            className="btn btn-ghost history-toggle"
            onClick={() => setShowHistory(!showHistory)}
          >
            {showHistory ? "收起讨论记录" : `讨论记录 · ${finishedDiscussions}`}
          </button>
        )}
        {hasActiveWork && (
          <div className="activity-pulse-card" role="status" aria-live="polite">
            <span className="sig-running" aria-hidden="true" />
            <span className="activity-pulse-text">{activityLabel || "成员正在协作处理中…"}</span>
          </div>
        )}
      </div>

      {hasUnseenUpdates && (
        <button type="button" className="new-msg-pill" onClick={scrollToBottom}>
          ↓ 有新消息或状态更新
        </button>
      )}
    </div>
  );
}
