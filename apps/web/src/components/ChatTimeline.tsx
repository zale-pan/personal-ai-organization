import "./ChatTimeline.css";
import { useMessageMarks, type ReadMarkedMessage } from "./MessageMarks.tsx";
import type { WorkspaceBinding } from "../types.ts";
import { Attachments, type ReadAttachment } from "./Attachments.tsx";
import { useReadingPosition } from "./useReadingPosition.ts";
import { ReplyChapters } from "./ReplyChapters.tsx";
import { FoldedSheet, MemberMark } from "./StudioMarks.tsx";
import { useUnreadBoundary } from "./UnreadBoundary.tsx";
import { useHandoffNavigation, type HandoffLinks } from "./HandoffNavigation.tsx";
import type { TimelinePaging } from "../workspace/useTimelineWindow.ts";
import type { RollbackHandler } from "./RollbackAction.tsx";
import { copyText, MessageBody } from "./MessageBody.tsx";
import { CodeQuote, QuoteAction, QuoteSelection } from "./MessageQuote.tsx";
import { isFileSubmission } from "../../../../packages/contracts/handoff.ts";
import { reviewMessageText } from "./reviewMessage.ts";
import { isVerificationReply, roundRejection, verificationAttempts } from "./roundProgress.ts";
import { isPlanReview, type WorkSignal } from "./timelineActivity.ts";
import { PlanReviewReply } from "./PlanReviewReply.tsx";
import { Fragment, type CSSProperties, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  BugIcon,
  CheckIcon,
  CodeIcon,
  CopyIcon,
  PaperclipIcon,
  PlanIcon,
  RadioIcon,
  ShieldIcon,
  SparklesIcon,
  UsersIcon,
} from "./Icons.tsx";
import { PlanCard, type PlanSummary } from "./PlanCard.tsx";
import type { PlanReadiness } from "../features/workbench/ExecutionPreview.tsx";
import type { PlanSession } from "../features/delegation/PlanSupervision.tsx";
import { DirectBuildCard, type DirectBuildItem } from "./DirectBuildCard.tsx";
import {
  DevelopmentRound,
  resolveDevRoundDisplayStatus,
  type CandidateDiffPreviewData,
  type DevelopmentRoundSummary,
} from "./DevelopmentRound.tsx";
import type { DiscussionSummary, QueueJob } from "./GroupSettings.tsx";
import { providerStatusLabel } from "./settings/providerStatus.ts";
import { discussionStateLabel, formatDiscussionError, isBackendConfigError, isQueueBlock, knownDiscussionError } from "../discussion-status.ts";
import { DiscussionRecovery, recoveryDetail } from "./DiscussionRecovery.tsx";
import { roleToneClass, roleToneIndex } from "../role-tone.ts";

function HandoffIcon() {
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7h18l-4-4M21 17H3l4 4"/>
    </svg>
  );
}

const SCENARIO_STARTERS = [
  {
    id: "arch",
    label: "架构讨论",
    summary: "梳理目录结构和核心模块",
    icon: SparklesIcon,
    prompt: "帮我梳理这个项目的目录结构和核心模块，并讨论架构改进方向",
  },
  {
    id: "feature",
    label: "功能实施",
    summary: "拆解需求，圈定改动范围",
    icon: CodeIcon,
    prompt: "针对新需求先一起拆解实现方案与文件改动边界",
  },
  {
    id: "review",
    label: "代码审查",
    summary: "检查边界条件和潜在风险",
    icon: ShieldIcon,
    prompt: "检查当前代码里的潜在风险与边界条件，给出改进清单",
  },
  {
    id: "debug",
    label: "问题排查",
    summary: "定位原因，验证修复",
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
  conversationId?: string;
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
  savedId?: string;
  conversationId: string;
  body: string;
  createdAt: string;
  status: "sending" | "failed";
  error?: string;
  attachments?: Array<{ name: string; mime: string }>;
}

type TimelineEntry =
  | { kind: "message"; id: string; sortKey: string; order: number; data: TimelineMessage; planReview?: TimelineMessage }
  | { kind: "pending_message"; id: string; sortKey: string; order: number; data: PendingTimelineMessage }
  | { kind: "discussion"; id: string; sortKey: string; order: number; data: DiscussionSummary }
  | { kind: "plan"; id: string; sortKey: string; order: number; data: PlanSummary }
  | { kind: "round"; id: string; sortKey: string; order: number; data: DevelopmentRoundSummary }
  | { kind: "direct_build"; id: string; sortKey: string; order: number; data: DirectBuildItem };

function formatMessageTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function AgentReply({ body, submission = isFileSubmission(body), readingKey }: {
  body: string; submission?: boolean; readingKey: string;
}) {
  if (submission) return <details><summary>查看提交内容</summary><pre>{body}</pre></details>;
  return <MessageBody body={body} readingKey={readingKey} outline />;
}

function reviewRequestStatus(state: string) {
  if (state === "incomplete") return "独立审核未返回意见";
  return "独立审核" + discussionStateLabel(state);
}

// Native details can be expanded by the browser without a summary activation.
// Keep the raw prompt out of the DOM until the reader asks to see this row.
function ReviewRequest({ label, children }: { label: ReactNode; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="timeline-review-request" open={expanded} onToggle={event => {
      const row = event.currentTarget;
      // ConversationSearch opens only its current result and restores it on exit.
      if (!row.open) setExpanded(false);
      else if (row.closest(".at-found")) setExpanded(true);
      else if (!expanded) row.open = false;
    }}>
      <summary onClick={event => {
        event.preventDefault();
        setExpanded(current => !current);
      }}>{label}</summary>
      {expanded && children}
    </details>
  );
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
  workspaceKey = workspaceName,
  workspaceBinding,
  readMessage,
  visible = true,
  conversationId = null,
  conversationTitle,
  focusTaskId,
  directTasks,
  taskLabels,
  onTaskMessages,
  conversationHistory,
  renderTitle,
  handoffLinks,
  folioNumber = "P.01",
  workMode = "plan",
  conversationSwitching = false,
  conversationLoadFailed = false,
  messages,
  messageTotal,
  unreadFrom,
  paging,
  onFollowingChange,
  pendingMessages = [],
  discussions,
  reviewRequests,
  onReviewMessage,
  plans,
  developmentRounds,
  directBuilds = [],
  queueJobs,
  roles,
  pair,
  messageBindings,
  viewer,
  readOnly,
  busy,
  busyDirectBuildId = null,
  hasBanner,
  activity,
  chatSignal,
  showTechnicalDetails = false,
  onPickStarterPrompt,
  onQuote,
  onMentionRole,
  onOpenMembersSettings,
  queueBlocker,
  onOpenQueue,
  onDraftPlan,
  onHandoff,
  onDelegate,
  onHandoffMessage,
  onRetryPendingMessage,
  onDismissPendingMessage,
  readAttachment,
  onOpenTaskFlow,
  onStartDiscussion,
  onResumeDiscussion,
  onRecoverQueueJob,
  onAcknowledgeQueueJob,
  queueBusy,
  onCancelDiscussion,
  onReviewPlan,
  planReadiness,
  planSession,
  onDecidePlan,
  onFreezeAndDispatchPlan,
  onCancelJob,
  onDispatchRound,
  onVerifyRound,
  onRetryRound,
  onRollback,
  onApplyRound,
  onCloseRound,
  onRecoverRoundClosure,
  onApplyDirectBuild,
  onDiscardDirectBuild,
  onFetchCandidateDiff,
}: {
  workspaceName?: string;
  workspaceKey?: string;
  workspaceBinding?: WorkspaceBinding | null;
  readMessage?: ReadMarkedMessage;
  visible?: boolean;
  conversationId?: string | null;
  conversationTitle?: string;
  focusTaskId?: string;
  directTasks: Map<string, string>;
  taskLabels: Map<string, string>;
  onTaskMessages: (id: string) => void;
  conversationHistory?: ReactNode;
  renderTitle?: (title: string) => ReactNode;
  handoffLinks?: HandoffLinks;
  folioNumber?: string;
  workMode?: "plan" | "build";
  conversationSwitching?: boolean;
  conversationLoadFailed?: boolean;
  messages: TimelineMessage[];
  messageTotal?: number;
  unreadFrom?: number;
  paging?: TimelinePaging;
  onFollowingChange: (following: boolean) => void;
  pendingMessages?: PendingTimelineMessage[];
  discussions: DiscussionSummary[];
  reviewRequests: ReadonlyMap<string, { version: number; state: string }>;
  onReviewMessage?: (id: string) => void;
  plans: PlanSummary[];
  developmentRounds: DevelopmentRoundSummary[];
  directBuilds?: DirectBuildItem[];
  queueJobs?: QueueJob[];
  roles: TimelineRole[];
  pair?: { implementationRoleId: string | null; reviewRoleId: string | null };
  messageBindings?: Record<string, { taskId: string; roundId: string; source: string }>;
  viewer: string;
  readOnly: boolean;
  busy: boolean;
  busyDirectBuildId?: string | null;
  hasBanner: boolean;
  activity?: ReadonlyMap<string, WorkSignal>;
  chatSignal?: WorkSignal;
  showTechnicalDetails?: boolean;
  onPickStarterPrompt?: (text: string) => void;
  onQuote?: (text: string) => boolean;
  onMentionRole?: (role: TimelineRole) => void;
  onOpenMembersSettings?: (opener: HTMLElement | null) => void;
  queueBlocker?: QueueJob;
  onOpenQueue: (opener: HTMLElement) => void;
  onDraftPlan?: (message: TimelineMessage) => void;
  onHandoff?: () => void;
  onDelegate?: (message: TimelineMessage) => void;
  onHandoffMessage?: (message: TimelineMessage) => void;
  onRetryPendingMessage?: (tempId: string) => void;
  onDismissPendingMessage?: (tempId: string) => void;
  readAttachment: ReadAttachment;
  onOpenTaskFlow: (opener: HTMLElement | null, binding: { taskId: string; roundId?: string }) => void;
  onStartDiscussion: (disc: DiscussionSummary) => Promise<void>;
  onResumeDiscussion: (disc: DiscussionSummary, rebuildSession: boolean) => Promise<void>;
  onRecoverQueueJob: (id: string) => Promise<void>;
  onAcknowledgeQueueJob: (id: string) => Promise<void>;
  queueBusy: boolean;
  onCancelDiscussion: (disc: DiscussionSummary) => Promise<void>;
  onReviewPlan: (plan: PlanSummary) => Promise<void>;
  planReadiness: PlanReadiness;
  planSession?: PlanSession;
  onDecidePlan: (plan: PlanSummary, decision: "approve" | "reject", reason?: string) => Promise<void>;
  onFreezeAndDispatchPlan: (plan: PlanSummary) => Promise<void>;
  onCancelJob: (id: string) => Promise<void>;
  onDispatchRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onVerifyRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onRetryRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onRollback?: RollbackHandler;
  onApplyRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onCloseRound: (round: DevelopmentRoundSummary) => Promise<void>;
  onRecoverRoundClosure: (round: DevelopmentRoundSummary) => Promise<void>;
  onApplyDirectBuild?: (build: DirectBuildItem) => Promise<void>;
  onDiscardDirectBuild?: (build: DirectBuildItem) => Promise<void>;
  onFetchCandidateDiff?: (candidateId: string) => Promise<CandidateDiffPreviewData>;
}) {
  const starterId = useId();
  const [showHistory, setShowHistory] = useState(false);
  const [dismissedDiscussionIds, setDismissedDiscussionIds] = useState<Record<string, boolean>>({});
  const finishedDiscussions = discussions.filter(d => d.state === "completed" || d.state === "cancelled").length;
  const [copyResult, setCopyResult] = useState<{ id: string; ok: boolean } | null>(null);
  const copyRequest = useRef(0);

  useEffect(() => {
    setCopyResult(null);
    return () => { copyRequest.current++; };
  }, [workspaceKey, viewer, conversationId]);

  useEffect(() => {
    if (!copyResult) return;
    const timer = setTimeout(() => setCopyResult(null), copyResult.ok ? 1700 : 3800);
    return () => clearTimeout(timer);
  }, [copyResult]);

  function copyAction(message: Pick<TimelineMessage, "id" | "body">, pending = false) {
    const result = copyResult?.id === message.id ? copyResult : null;
    return (
      <button type="button" className="msg-action-btn" title={pending ? "仅复制正文，不包括附件" : "复制消息"} onClick={async () => {
        const request = ++copyRequest.current;
        const ok = await copyText(message.body);
        if (copyRequest.current === request) setCopyResult({ id: message.id, ok });
      }}>
        {result?.ok ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
        <span className={result ? undefined : "msg-action-label"} aria-live="polite">
          {result ? (result.ok ? "已复制" : "复制失败，请手动复制") : (pending ? "复制正文" : "复制")}
        </span>
      </button>
    );
  }

  const parentIdsWithRetry = useMemo(
    () => new Set(developmentRounds.map((dr) => dr.parentRoundId).filter((id): id is string => Boolean(id))),
    [developmentRounds],
  );

  const { entries, newestFirst } = useMemo(() => {
    const list: TimelineEntry[] = [];
    const reviewMessages = new Set(plans.flatMap(p => p.reviewResultMessageId ? [p.reviewResultMessageId] : []));
    const verificationReplies = new Set(developmentRounds.flatMap(r => r.reviewResultMessageId ? [r.reviewResultMessageId] : []));
    const attempts = verificationAttempts(developmentRounds);
    const loadedReplies = new Map<string, TimelineMessage>();
    const waiting = new Set(pendingMessages.flatMap(pm => pm.savedId ? [pm.savedId] : []));
    messages.forEach((m, idx) => {
      if (waiting.has(m.id)) return;
      if ((m.conversationId ?? "default") === (conversationId ?? "default") && !/^(owner|user|system)$/i.test(m.author)) {
        loadedReplies.set(m.id, m);
      }
      const body = reviewMessageText(m, reviewMessages, verificationReplies, attempts.get(m.id));
      list.push({
        kind: "message",
        id: `msg:${m.id}`,
        sortKey: m.createdAt ?? `0000-00-00T00:00:00.${String(idx).padStart(6, "0")}Z`,
        order: 1,
        data: m.body === body ? m : { ...m, body },
        planReview: reviewMessages.has(m.id) && !verificationReplies.has(m.id) &&
          !/^(owner|user|system)$/i.test(m.author) ? m : undefined,
      });
    });
    pendingMessages.forEach((pm) => {
      list.push({
        kind: "pending_message",
        id: pm.savedId ? "msg:" + pm.savedId : "pending:" + pm.tempId,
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
      if (db.state === "discarded" || (db.state === "ready" && !db.changedFilesCount &&
          db.statsAvailable === undefined && !db.applyHistory && !db.supersededByPlanId)) return;
      list.push({
        kind: "direct_build",
        id: `direct-build:${db.id}`,
        sortKey: db.createdAt ?? "9999-01-03T00:00:00.000Z",
        order: 5,
        data: db,
      });
    });
    const chronological = (a: TimelineEntry, b: TimelineEntry) =>
      a.sortKey.localeCompare(b.sortKey) || a.order - b.order || a.id.localeCompare(b.id);
    // Focus follows the newest task's creation time, independent of paging.
    const newestFirst = list.filter(e => e.kind === "round" || e.kind === "plan" || e.kind === "direct_build")
      .sort(chronological).reverse();
    // Reposition just the card, never a message. A final verdict takes
    // precedence over the implementation's submission on this page.
    for (const entry of newestFirst) {
      if (entry.kind === "direct_build") {
        const build = entry.data;
        const answer = loadedReplies.get(build.summaryMessageId ?? "");
        if (build.state === "ready" && !build.applyHistory && !build.supersededByPlanId &&
            answer?.createdAt && answer.createdAt >= entry.sortKey && answer.roleId === build.roleId &&
            (answer.conversationId ?? "default") === build.conversationId) entry.sortKey = answer.createdAt;
        continue;
      }
      if (entry.kind !== "round") continue;
      const round = entry.data;
      const reply = loadedReplies.get(round.reviewResultMessageId ?? "");
      if (["verified", "failed", "applying", "apply_conflict", "applied"].includes(round.state) &&
        reply?.createdAt && reply.createdAt >= entry.sortKey && isVerificationReply(round, reply)) {
        entry.sortKey = reply.createdAt;
      } else if (!round.supersededByPlanId && round.closure?.status !== "complete" &&
          round.implementationSessionId && round.manifest?.implementationRoleId &&
          (round.state === "verifying" || round.state === "submitted")) {
        const submission = messages.find(m => (m.conversationId ?? "default") === (conversationId ?? "default") &&
          m.source?.sessionId === round.implementationSessionId && m.roleId === round.manifest?.implementationRoleId &&
          m.createdAt && m.createdAt >= entry.sortKey && !waiting.has(m.id) &&
          !/^(owner|user|system)$/i.test(m.author) && isFileSubmission(m.body));
        if (submission?.createdAt) entry.sortKey = submission.createdAt;
      }
    }
    return { entries: list.sort(chronological), newestFirst };
  }, [messages, pendingMessages, discussions, plans, developmentRounds, directBuilds, conversationId]);

  const navigation = useHandoffNavigation(handoffLinks, JSON.stringify([workspaceKey, viewer]),
    conversationId, conversationSwitching, visible, paging);
  const readerScope = JSON.stringify([workspaceKey, viewer, conversationId]);
  const marks = useMessageMarks({
    binding: visible && !conversationSwitching && !conversationLoadFailed && !readOnly ? workspaceBinding : null,
    viewer, conversationId, messages, roles, readMessage, jump: onReviewMessage, busy: !!paging?.busy,
    excluded: new Set([
      ...reviewRequests.keys(), ...navigation.incoming.keys(),
      ...plans.flatMap(p => p.reviewResultMessageId ?? []),
      ...developmentRounds.flatMap(r => r.reviewResultMessageId ?? []),
      ...pendingMessages.flatMap(m => m.savedId ?? []),
    ]),
  });
  const unread = useUnreadBoundary(readerScope,
    visible && !conversationSwitching && !navigation.seeking && !paging?.seeking ? unreadFrom : undefined,
    messageTotal ?? messages.length, messages, paging);
  // Sending -> failed adds a row without changing the timeline entry count.
  const failures = pendingMessages.filter(item => item.status === "failed")
    .map(item => item.tempId + ":" + (item.savedId ?? "")).join(",");
  const { scrollRef, handleScroll, latestPage, jump, origin, returnToOrigin, replies } = useReadingPosition(
    readerScope,
    visible && !conversationSwitching,
    entries.length,
    messages.length,
    messages.at(-1)?.id,
    messages[0]?.id,
    paging && navigation.seeking ? { ...paging, seeking: true } : paging,
    onFollowingChange,
    unread.entry,
    failures,
    messageTotal,
    pendingMessages.some(item => item.status === "sending"),
  );
  const incoming = unread.jump ? undefined : replies;
  const firstSender = incoming && !incoming.partial && roles.find(role => role.id === incoming.roleId)?.name;
  const sender = firstSender && firstSender + (incoming?.multiple ? "等" : "");
  const replyLabel = incoming && (incoming.partial ? "有新回复" : incoming.count + " 条新回复");
  const replyAction = incoming?.failed ? "重试定位" : incoming?.partial ? "查看新回复" : "查看首条新回复";
  const replyHint = incoming?.partial ? "（新增超过一页，本次仅检查最近一页）" : "";

  // Returning to a thread should preserve its reading position. Offer a jump
  // only while the recovery controls are outside the visible message stream.
  const [unseenFailure, setUnseenFailure] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const stream = scrollRef.current;
    setUnseenFailure(null);
    if (!stream || !failures || !visible || conversationSwitching) return;
    const hidden = new Set<HTMLElement>();
    const observer = new IntersectionObserver(records => {
      for (const record of records) {
        const controls = record.target as HTMLElement;
        if (record.intersectionRatio < 0.9) hidden.add(controls);
        else hidden.delete(controls);
      }
      setUnseenFailure(hidden.values().next().value ?? null);
    }, { root: stream, threshold: 0.9 });
    stream.querySelectorAll(".msg-pending-error-row").forEach(row => observer.observe(row));
    return () => observer.disconnect();
  }, [failures, readerScope, visible, conversationSwitching, scrollRef]);

  const latestMessageTime = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const formatted = formatMessageTime(messages[i]?.createdAt);
      if (formatted) return formatted;
    }
    return "";
  }, [messages]);

  const mastheadTitle = conversationTitle?.trim() || workspaceName;
  const quote = visible && viewer === "owner" && !readOnly && !conversationSwitching ? onQuote : undefined;
  function messageActions(message: TimelineMessage, quoteText: string | undefined, mine = false, original = message) {
    return <>
      {copyAction(original)}
      {viewer === "owner" && !readOnly && onDraftPlan && (
        <button type="button" className="msg-action-btn message-plan-action" disabled={busy}
          title="整理为方案" onClick={() => onDraftPlan(message)}>
          <PlanIcon size={15} />
          <span className="msg-action-label">整理为方案</span>
        </button>
      )}
      {quote && quoteText && <QuoteAction text={quoteText} onQuote={quote} />}
      {mine && viewer === "owner" && !readOnly && onDelegate && !message.audience?.length && message.body.trim() && (
        <button type="button" className="msg-action-btn" disabled={busy} onClick={() => onDelegate(message)}
          title="交给助手，确认后再交办">
          <RadioIcon size={15} />
          <span className="msg-action-label">交给助手</span>
        </button>
      )}
      {!readOnly && onHandoffMessage && (
        <button type="button" className="msg-action-btn" disabled={busy}
          title="流转到其他对话" onClick={() => onHandoffMessage(message)}>
          <HandoffIcon />
          <span className="msg-action-label">流转</span>
        </button>
      )}
      {marks.action(message)}
    </>;
  }
  const implementation = roles.find(r => r.id === pair?.implementationRoleId);
  const reviewer = roles.find(r => r.id === pair?.reviewRoleId);
  const memberName = (id: string, name: string) =>
    <span className={"role-identity " + roleToneClass(id, roles)}>{name}</span>;
  const pairLabel = implementation && reviewer && implementation.id !== reviewer.id
    ? <>实施 · {memberName(implementation.id, implementation.name)}　独立审核 · {memberName(reviewer.id, reviewer.name)}</> : null;
  // Focus the newest unresolved work item. Never let a past approval act on a later plan.
  const scoped = focusTaskId ? newestFirst.filter(e => e.data.taskId === focusTaskId ||
    (e.kind === "direct_build" && directTasks.get(e.data.id) === focusTaskId)) : newestFirst;
  const latestWork = scoped[0];
  const focus = scoped.find(e => {
    if (e.kind === "plan") return e.data.state !== "rejected" &&
      !plans.some(p => p.planId === e.data.planId && p.version > e.data.version) &&
      !developmentRounds.some(r => r.planId === e.data.planId && r.planVersion === e.data.version);
    if (e.kind === "round") return !e.data.supersededByPlanId && e.data.applyHistory?.status !== "reverted" && !parentIdsWithRetry.has(e.data.id) && e.data.closure?.status !== "complete";
    // A superseded error stays on its own card, not in the current-work header.
    if (e.kind !== "direct_build" || e.data.supersededByPlanId) return false;
    if (e.data.applyHistory) return e.data.applyHistory.status === "partial";
    return e.data.state === "running" || (e.data.state === "ready" &&
      (e.data.statsAvailable === false || e.data.changedFilesCount > 0)) ||
      (e.data.state === "failed" && e === latestWork);
  });
  // A submitted plan can spend time queued or paused without an active reviewer.
  const reviewHold = (plan: PlanSummary) => {
    if (plan.state !== "review_pending") return;
    const discussion = discussions.find(d => isPlanReview(plan, d));
    if (!discussion) return "等待审核结果";
    if (discussion.state !== "running") return reviewRequestStatus(discussion.state);
    const current = activity?.get("disc:" + discussion.id);
    if (current?.phase !== "running") return current ? "审核 · " + current.label : "等待审核结果";
  };
  const focusLabel = focus && focus.kind !== "plan" && focus.data.applyHistory?.status === "partial"
    ? "写入未完成" : focus?.kind === "plan"
    ? reviewHold(focus.data) ?? ({ draft: "方案草稿", review_pending: "方案审核中", awaiting_user: "待你批准", approved: "待开始实施", rejected: "已驳回" })[focus.data.state]
    : focus?.kind === "round"
      ? focus.data.state === "applied" ? "已采纳 · 待收尾" : resolveDevRoundDisplayStatus(focus.data, queueJobs).label
      : focus?.kind === "direct_build"
        ? focus.data.state === "ready" ? focus.data.statsAvailable === false ? "改动待核实" : "快速修改 · 待采纳"
          : focus.data.state === "running" ? "快速修改中" : "快速修改失败"
        : null;

  // Prefer the current task. A waiting job must never hide the member who
  // is actually working, nor should an old queue item create a new card.
  const signals = visible && !conversationSwitching && !readOnly ? activity : undefined;
  const chat = signals && chatSignal;
  const responder = chat && roles.find(r => r.id === chat.roleId);
  const queuedRoleId = chat?.queuedRoles?.length === 1 ? chat.queuedRoles[0] : undefined;
  const nextMember = queuedRoleId && roles.find(r => r.id === queuedRoleId);
  const chatJump = chat && (jump || paging?.after);
  const chatText = chat && <>
    {responder ? memberName(responder.id, responder.name) : "成员"}
    <span>{chat.label}</span>
  </>;
  const target = signals?.size ? (["approval", "running", "waiting"] as const).map(phase =>
    entries.find(e => signals.get(e.id)?.phase === phase && (!focusTaskId ||
      ("taskId" in e.data && e.data.taskId === focusTaskId) ||
      (e.kind === "direct_build" && directTasks.get(e.data.id) === focusTaskId)))
  ).find(Boolean) : undefined;
  const signal = target && signals?.get(target.id);
  const speaker = signal?.roleId && roles.find(role => role.id === signal.roleId);
  const signalProps = (entry: TimelineEntry) => {
    const state = signals?.get(entry.id);
    return {
      "data-work-target": entry === target || undefined,
      "data-work-phase": state?.phase,
      style: state?.roleId ? { "--work-tone": `var(--role-tone-${roleToneIndex(state.roleId, roles)})` } as CSSProperties : undefined,
    };
  };
  const [outside, setOutside] = useState<Element | null>(null);
  useEffect(() => {
    const stream = scrollRef.current;
    const card = stream?.querySelector('[data-work-target]');
    const marker = card?.querySelector(".sig-running");
    setOutside(null);
    if (!stream || !card || !marker) return;
    // Observe the status itself, not a potentially very tall expanded card.
    const observer = new IntersectionObserver(([record]) => {
      setOutside(record.isIntersecting ? null : card);
    }, { root: stream });
    observer.observe(marker);
    return () => observer.disconnect();
  }, [target?.id, readerScope, scrollRef]);
  const locate = (card: HTMLElement | null | undefined) => {
    if (!card) return;
    paging?.markOrigin();
    card.focus({ preventScroll: true });
    (card.querySelector(".sig-running") ?? card).scrollIntoView({ block: "center" });
  };

  const loadingConversation = conversationSwitching && !conversationLoadFailed;
  const empty = !conversationSwitching && !conversationLoadFailed && !chat && !entries.length &&
    !messageTotal && !paging?.busy && !paging?.seeking && !paging?.error;

  return (
    <div className={`proofing-stage-col ${hasBanner ? "has-banner" : ""}`}
      data-start={empty && !readOnly ? true : undefined}>
      <div className="proofing-pinned-head">
        <div className="proofing-pinned-inner">
          <header className="proofing-masthead compact-context-header" aria-label="当前对话">
            <div className="folio-num masthead-folio" aria-hidden="true">
              {folioNumber}
            </div>
            {conversationHistory}
            <div className="masthead-main">
              <h1 className="masthead-title" aria-label={mastheadTitle} title={`${mastheadTitle} · ${messageTotal ?? messages.length} 条消息`}>
                {renderTitle ? renderTitle(mastheadTitle) : mastheadTitle}
              </h1>
              {visible && !conversationSwitching && paging &&
                <ReplyChapters key={readerScope} stream={scrollRef} paging={paging} />}
              <p className="masthead-sub tabular-nums">
                {workspaceName} · {messageTotal ?? messages.length} 条 · {roles.length} 人
                {latestMessageTime ? ` · ${latestMessageTime}` : ""}
              </p>
              {origin && (
                <button type="button" className="reading-return" aria-label={origin === "failed" ? "重试返回原处" : "返回原处"}
                  title={origin === "failed" ? "原位置暂时不可用，点击重试" : "返回跳转前的阅读位置"}
                  disabled={!!paging?.busy || origin === "returning"} onClick={returnToOrigin}>
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m9 14-5-5 5-5M4 9h10a6 6 0 1 1 0 12h-1" />
                  </svg>
                  <span>{origin === "failed" ? "重试返回" : "返回原处"}</span>
                </button>
              )}
              {incoming ? (
                <button type="button" className="new-msg-pill incoming-reply" aria-live="polite"
                  title={(incoming.failed ? "暂时无法定位，点击重试" : replyAction) + replyHint}
                  aria-label={(sender ? sender + "，" : "") + replyLabel + "，" + replyAction + replyHint}
                  disabled={incoming.busy} onClick={incoming.open}>
                  <span aria-hidden="true">↓</span>
                  {firstSender && <span className="incoming-name">
                    {memberName(incoming.roleId, firstSender)}{incoming.multiple && "等"}
                  </span>}
                  {incoming.failed ? "重试定位" : replyLabel}
                </button>
              ) : visible && !conversationSwitching && (jump || paging?.after) && !chatJump && (
                <button type="button" className="new-msg-pill" aria-live="polite"
                  title="跳转到最新消息" onClick={latestPage}>
                  <span aria-hidden="true">↓</span>{paging?.after || unread.jump ? "回到最新" : jump}
                </button>
              )}
            </div>
            <div className="masthead-right-col">
              {marks.menu}
              {failures && unseenFailure?.isConnected && !conversationSwitching && (
                <button type="button" className="proofing-toggle-chip pending-locate"
                  title="定位未确认的消息" onClick={() => {
                    unseenFailure.focus({ preventScroll: true });
                    unseenFailure.scrollIntoView({ block: "center" });
                  }}>未确认的消息</button>
              )}
              {unread.jump}
              {chatJump ? (
                <button type="button" className="proofing-toggle-chip work-jump"
                  title="回到最新消息" onClick={() => {
                    paging?.markOrigin();
                    if (paging?.after) paging.latestPage();
                    else if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
                  }}>{chatText}<span aria-hidden="true">↓</span></button>
              ) : target && signal ? outside?.isConnected && outside.getAttribute("data-entry-id") === target.id && (
                <button type="button" className="proofing-toggle-chip work-jump"
                  title="定位到当前任务" onClick={() => locate(scrollRef.current?.querySelector('[data-work-target]'))}>
                  {speaker && memberName(speaker.id, speaker.name)}
                  <span>{signal.label}</span><span aria-hidden="true">↘</span>
                </button>
              ) : focus && focusLabel ? (
                <button type="button" className="proofing-toggle-chip stamp stamp-plan"
                  title="定位到当前任务" onClick={() => locate(scrollRef.current?.querySelector('[data-current-work="true"]'))}>
                  {signals?.get(focus.id)?.label ?? focusLabel} ↓
                </button>
              ) : null}
              {onHandoff && <button type="button" className="conversation-handoff-btn" onClick={onHandoff}
                disabled={readOnly || conversationSwitching}
                title={readOnly ? "恢复副本只读，无法流转" : "编辑交接内容，转到新对话或已有对话"}>
                <HandoffIcon />
                会话流转
              </button>}
            </div>
          </header>
          {navigation.trail}
        </div>
      </div>

      <div
        ref={scrollRef}
        className="messages stream-scroll"
        aria-label="messages"
        aria-busy={loadingConversation || undefined}
        onScroll={handleScroll}
        onClickCapture={e => {
          if (e.target instanceof Element && e.target.closest(".timeline-outline button")) paging?.markOrigin();
        }}
      >
        <div className={`stream-inner${conversationSwitching ? " switching" : ""}`}>
        {paging?.before && <div className="timeline-pages">
          <button type="button" className="btn btn-ghost" disabled={!!paging.busy} onClick={paging.before}>
            {paging.busy === "before" ? "加载中…" : "↑ 加载更早的消息"}
          </button>
          {paging.error && <span role="alert">{paging.error}</span>}
        </div>}
        {loadingConversation && <div className="conversation-loading">正在读取对话…</div>}
        {empty && (
          <div className="proof-entry proof-empty-entry">
            <div className="folio-num proof-folio" aria-hidden="true">
              00
            </div>
            <div className="empty center-blank proof-empty-sheet">
              <div className="onboarding-card studio-hero">
                <div className="onboarding-head studio-hero-head">
                  {!readOnly && <FoldedSheet />}
                  <h2 className="onboarding-title">{readOnly ? "暂无消息" : "今天想做点什么？"}</h2>
                  {(readOnly || !roles.length) && (
                    <p className="onboarding-tagline">
                      {readOnly ? "当前项目只读。" : "添加 AI 成员一起讨论，或先记下想法。"}
                    </p>
                  )}
                </div>

                <div className="onboarding-members studio-hero-members" aria-label="已配置成员预览">
                  {roles.length > 0 ? (
                    roles.map((role) => {
                      const toneIndex = roleToneIndex(role.id, roles);
                      const isReady =
                        role.configValid !== false &&
                        (role.providerStatus === "ready" || role.providerStatus === "running" || role.providerStatus === "configured");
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
                          <MemberMark kind={role.kind} />
                          <span className="onboarding-member-name">{memberName(role.id, "@" + role.name)}</span>
                          {!isReady && <span className="onboarding-member-status">{statusLabel}</span>}
                        </button>
                      );
                    })
                  ) : (
                    <div className="timeline-invite">
                      {onOpenMembersSettings && !readOnly && viewer === "owner" && (
                        <button type="button" className="btn btn-primary onboarding-config-btn"
                          onClick={e => onOpenMembersSettings(e.currentTarget)}>
                          <UsersIcon size={15} />
                          添加成员
                        </button>
                      )}
                    </div>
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
                        title={item.prompt}
                        aria-label={item.label}
                        aria-describedby={starterId + item.id}
                        disabled={readOnly}
                        onClick={() => onPickStarterPrompt?.(item.prompt)}
                      >
                        <span className="studio-scenario-label">
                          <ScenarioIcon size={16} className="studio-scenario-icon" />
                          <span>{item.label}</span>
                        </span>
                        <span id={starterId + item.id} className="studio-scenario-preview">{item.summary}</span>
                        <span className="onboarding-prompt-arrow" aria-hidden="true">→</span>
                      </button>
                    );
                  })}
                </div>

              </div>
            </div>
          </div>
        )}

        {entries.map((entry, entryIndex) => {
          const folioText = String(entryIndex + 1).padStart(2, "0");

          if (entry.kind === "pending_message") {
            const pm = entry.data;
            const timeLabel = formatMessageTime(pm.createdAt);
            return (
              <div key={"pending:" + pm.tempId} data-entry-id={entry.id} className="proof-entry">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <article
                  className={`message right msg-user-right msg-pending ${pm.status === "failed" ? "msg-pending-failed" : "msg-pending-sending"}`}
                  data-testid="pending-message"
                >
                  <div className="msg-user-block">
                    <div className="msg-user-meta">
                      {pm.status === "sending" && (
                        <span className="msg-pending-status" role="status">{pm.savedId ? "已保存，正在确认投递…" : "发送中…"}</span>
                      )}
                      <span className="msg-user-byline">我</span>
                      {timeLabel && (
                        <time className="msg-time" dateTime={pm.createdAt}>
                          {timeLabel}
                        </time>
                      )}
                      <span className="msg-user-mark" aria-hidden="true">我</span>
                    </div>
                    <div className="msg-user-body">
                      <MessageBody body={pm.body} readingKey={readerScope + ":" + entry.id} />
                    </div>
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
                    {pm.status === "failed" && (
                      <div className="msg-pending-error-row" role="group" aria-label="未确认的消息" tabIndex={-1}>
                        <span className="msg-pending-error-text" role="alert">
                          {pm.savedId ? "消息已保存，投递结果未确认" : pm.error || "未能确认消息已保存"}
                        </span>
                        {pm.body.trim() && copyAction({ id: entry.id, body: pm.body }, true)}
                        {onRetryPendingMessage && (
                          <button
                            type="button"
                            className="msg-action-btn msg-pending-retry-btn"
                            title="按原来的内容、成员和附件重试"
                            onClick={() => onRetryPendingMessage(pm.tempId)}
                          >
                            重试
                          </button>
                        )}
                        {onDismissPendingMessage && (
                          <button
                            type="button"
                            className="msg-action-btn msg-pending-dismiss-btn"
                            title="仅移除本地记录，不会撤回可能已送达的消息"
                            onClick={() => onDismissPendingMessage(pm.tempId)}
                          >
                            移除
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </article>
              </div>
            );
          }

          if (entry.kind === "message") {
            const message = entry.data;
            const authorLower = message.author.toLowerCase();
            const mine = authorLower === "user" || authorLower === "owner";
            const role = message.roleId ? roles.find((item) => item.id === message.roleId) : undefined;
            const binding = messageBindings?.[message.id];
            const previous = entries[entryIndex - 1];
            const previousTask = previous?.kind === "message" ? messageBindings?.[previous.data.id]?.taskId : undefined;
            const taskLabel = binding && taskLabels.size > 1 && previousTask !== binding.taskId
              ? taskLabels.get(binding.taskId) : undefined;
            const taskName = taskLabel && binding && <button type="button" className="message-task-name"
              title={taskLabel} aria-label={"查看任务消息 · " + taskLabel} aria-haspopup="dialog"
              onClick={() => onTaskMessages(binding.taskId)}>{taskLabel}</button>;
            const timeLabel = formatMessageTime(message.createdAt);
            const allowQuote = quote && !message.audience?.length && authorLower !== "system" &&
              (message.conversationId ?? "default") === (conversationId ?? "default") && !reviewRequests.has(message.id);

            if (mine) {
              // App binds plan -> discussion -> trigger ID, including historical
              // versions. A matching title or prompt pasted by the owner is not a link.
              const review = message.author === "user" && !message.roleId && !message.source && !message.attachments?.length &&
                (message.conversationId ?? "default") === (conversationId ?? "default")
                ? reviewRequests.get(message.id) : undefined;
              if (review && message.body.startsWith("[方案评审] ") && message.body.includes(` (v${review.version})\n`) &&
                  !plans.some(plan => plan.sourceMessageId === message.id)) {
                const sent = ["running", "completed", "prepared"].includes(review.state);
                return (
                  <div key={entry.id} data-entry-id={entry.id} className="proof-entry proof-entry-meta">
                    <ReviewRequest label={<>
                        <span>{sent ? "已送独立审核" : reviewRequestStatus(review.state)}</span>
                        <span>第 {review.version} 版</span>
                        {timeLabel && <time dateTime={message.createdAt}>{timeLabel}</time>}
                    </>}>
                      <pre>{message.body}</pre>
                      <div className="msg-action-bar left is-visible">
                        {copyAction(message)}
                        {binding && <button type="button" className="task-flow-shortcut"
                          onClick={e => onOpenTaskFlow(e.currentTarget, binding)}>查看任务</button>}
                      </div>
                    </ReviewRequest>
                  </div>
                );
              }
              const handoff = navigation.incoming.get(message.id);
              const displayBody = handoff ? handoff.content : message.body;
              const canQuote = allowQuote && !!displayBody.trim();
              return (
                <div key={entry.id} data-entry-id={entry.id} className="proof-entry">
                  <div className="folio-num proof-folio" aria-hidden="true">
                    {folioText}
                  </div>
                  <article className="message right msg-user-right">
                    <div className="msg-user-block">
                      <div className="msg-user-meta">
                        {handoff && navigation.origin(handoff)}
                        {taskName}
                        <span className="msg-user-byline">我</span>
                        {timeLabel && (
                          <time className="msg-time" dateTime={message.createdAt}>
                            {timeLabel}
                          </time>
                        )}
                        <span className="msg-user-mark" aria-hidden="true">我</span>
                      </div>
                      <div className="msg-user-body" data-can-quote={canQuote || undefined}>
                        <CodeQuote.Provider value={canQuote ? quote : undefined}>
                          <MessageBody body={displayBody} readingKey={readerScope + ":" + entry.id} />
                        </CodeQuote.Provider>
                      </div>
                      {message.attachments.length > 0 && (
                        <div className="attach-row right">
                          <Attachments key={JSON.stringify([workspaceKey, viewer, conversationId, message.id])}
                            files={message.attachments} read={readAttachment} />
                        </div>
                      )}
                      <div className={`msg-action-bar right${copyResult?.id === message.id ? " is-visible" : ""}`}>
                        {messageActions(handoff ? { ...message, body: displayBody } : message, canQuote ? displayBody : undefined, true)}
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
                    </div>
                  </article>
                </div>
              );
            }

            const isSystem = authorLower === "system";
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
                <div key={entry.id} data-entry-id={entry.id} className="proof-entry">
                  <div className="folio-num proof-folio" aria-hidden="true">
                    {folioText}
                  </div>
                  <article className="message left msg-system-wrap">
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
                      <AgentReply body={message.body} readingKey={readerScope + ":" + entry.id} />
                      {message.attachments.length > 0 && (
                        <div className="attach-row">
                          <Attachments key={JSON.stringify([workspaceKey, viewer, conversationId, message.id])}
                            files={message.attachments} read={readAttachment} />
                        </div>
                      )}
                    </div>
                    <div className={`msg-action-bar left${copyResult?.id === message.id ? " is-visible" : ""}`}>
                      {copyAction(message)}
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
                </div>
              );
            }

            const toneIndex = message.roleId ? roleToneIndex(message.roleId, roles) : undefined;
            const submission = isFileSubmission(message.body);
            const canQuote = allowQuote && !submission && !!message.body.trim();

            let isGroupedContinuation = false;
            if (entryIndex > 0) {
              const prevEntry = entries[entryIndex - 1];
              if (prevEntry?.kind === "message") {
                const prevMsg = prevEntry.data;
                const prevAuthorLower = prevMsg.author.toLowerCase();
                const prevIsMine = prevAuthorLower === "user" || prevAuthorLower === "owner";
                const prevIsSystem = prevAuthorLower === "system";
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
                  if (sameSender && previousTask === binding?.taskId &&
                      (prevMsg.audience ?? []).join(",") === (message.audience ?? []).join(",")) {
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
              <div
                key={entry.id} data-entry-id={entry.id}
                className={`proof-entry${isGroupedContinuation ? " is-grouped-entry" : ""}`}
              >
                <div className="folio-num proof-folio" aria-hidden="true">
                  {isGroupedContinuation ? "" : folioText}
                </div>
                <article
                  className={`message left msg-agent-row${toneIndex === undefined ? "" : " role-tone-" + toneIndex}${isGroupedContinuation ? " is-grouped" : ""}`}
                  data-role-tone={toneIndex}
                >
                <div className="msg-agent-col">
                  {!isGroupedContinuation && (
                    <div className="msg-agent-meta">
                      <strong className="msg-agent-name role-identity"><MemberMark kind={role?.kind} />{displayAuthor}</strong>
                      {taskName}
                      {kindLabel && displayAuthor !== kindLabel && (
                        <span className="role-kind-pill tinted">{kindLabel}</span>
                      )}
                      {role?.model && <span className="role-model-pill" title={role.model}>{role.model}</span>}
                      {!role && message.roleId && <span className="role-kind-pill muted">成员已移除</span>}
                      {timeLabel && (
                        <time className="msg-time" dateTime={message.createdAt}>
                          {timeLabel}
                        </time>
                      )}
                    </div>
                  )}
                  <div className="bubble msg-agent-card msg-agent-body" data-can-quote={canQuote || undefined}>
                    <CodeQuote.Provider value={canQuote ? quote : undefined}>
                      {entry.planReview && !submission
                        ? <PlanReviewReply raw={entry.planReview.body} canQuote={!!canQuote} />
                        : <AgentReply body={message.body} submission={submission} readingKey={readerScope + ":" + entry.id} />}
                    </CodeQuote.Provider>
                    {message.attachments.length > 0 && (
                      <div className="attach-row">
                        <Attachments key={JSON.stringify([workspaceKey, viewer, conversationId, message.id])}
                          files={message.attachments} read={readAttachment} />
                      </div>
                    )}
                  </div>
                  <div className={`msg-action-bar left${copyResult?.id === message.id ? " is-visible" : ""}`}>
                    {messageActions(message, canQuote ? (entry.planReview ?? message).body : undefined, false, entry.planReview)}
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
              </div>
            );
          }

          if (entry.kind === "discussion") {
            const d = entry.data;
            const isTerminal = d.state === "completed" || d.state === "cancelled";
            if (isTerminal && (!showTechnicalDetails || !showHistory)) return null;
            const names = d.participantRoleIds.map(rid =>
              roles.find(r => r.id === rid)?.name ?? `未知成员#${rid.slice(0, 6)}`);
            const participantNames = names.join("、");
            const participants = d.participantRoleIds.map((id, i) => (
              <Fragment key={id}>{i > 0 && "、"}{memberName(id, names[i])}</Fragment>
            ));
            if (isTerminal) {
              return (
                <div key={entry.id} data-entry-id={entry.id} className="proof-entry proof-entry-meta">
                  <div className="folio-num proof-folio" aria-hidden="true">
                    {folioText}
                  </div>
                  <details className="flow-fold" data-testid="discussion-card">
                    <summary>
                      <span className="fold-summary-left">
                        <span className={`tag ${d.state === "completed" ? "ok" : "muted"}`}>
                          {discussionStateLabel(d.state)}
                        </span>
                        <span>
                          {participants} · 已完成 {d.completedTurns}/{d.maxTurns} 轮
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
                </div>
              );
            }

            const isReview = plans.some(plan => isPlanReview(plan, d));
            const subject = isReview ? "方案审核" : "讨论";
            const cancelLabel = isReview ? "取消审核" : "取消讨论";
            const isActive = d.state === "running" || d.state === "prepared";
            if (isActive) {
              const current = signals?.get(entry.id);
              const author = current?.roleId && roles.find(role => role.id === current.roleId);
              const label = current?.phase === "running" ? current.label :
                subject + (current?.label ?? (d.state === "prepared" ? "等待启动" : "等待回复"));
              return (
                <div key={entry.id} data-entry-id={entry.id} tabIndex={-1} {...signalProps(entry)}
                  className="proof-entry proof-entry-meta">
                  <div className="folio-num proof-folio" aria-hidden="true">
                    {folioText}
                  </div>
                  <div
                    className="disc-inline-strip tone-running"
                    data-testid="discussion-card"
                  >
                    <div className="disc-inline-main" role="status" aria-atomic="true">
                      <span className="sig-running" aria-hidden="true" />
                      <span className="disc-inline-who">{author ? memberName(author.id, author.name) : participants}</span>
                      <span className="disc-inline-msg">{label}</span>
                    </div>
                    <div className="disc-inline-actions">
                      {d.state === "prepared" && (
                        <button
                          type="button"
                          className="disc-inline-btn primary"
                          disabled={readOnly || viewer !== "owner" || busy}
                          onClick={() => void onStartDiscussion(d)}
                        >
                          开始
                        </button>
                      )}
                      <button
                        type="button"
                        className="disc-inline-btn"
                        disabled={readOnly || viewer !== "owner" || busy}
                        onClick={() => void onCancelDiscussion(d)}
                      >
                        {cancelLabel}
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
                </div>
              );
            }

            if (dismissedDiscussionIds[d.id]) return null;
            const isErrorTone = d.state === "failed" || d.state === "unknown" || d.state === "budget_exhausted";
            const paused = d.state === "paused" || d.state === "blocked";
            const canCancelOnBackend = paused && !readOnly && viewer === "owner";
            const rawDetail = d.state === "blocked" ? d.blockedReason || d.lastError : d.lastError || d.blockedReason;
            const interrupted = d.state === "unknown" && !d.recovery;
            const interruptedStep = interrupted ? d.steps?.filter(step => step.state === "interrupted_unknown" && step.jobId).at(-1) : undefined;
            const prior = interruptedStep && queueJobs?.find(job => job.id === interruptedStep.jobId &&
              job.taskId === d.taskId && job.roundId === d.roundId && job.state === "interrupted_unknown");
            const needsCheck = interrupted && !(prior?.unknownLiveCleared && prior.unknownAcknowledged);
            const blocker = !d.recovery && ((d.state === "blocked" && isQueueBlock(rawDetail)) ||
              (needsCheck && prior && prior.id === queueBlocker?.id)) ? queueBlocker : undefined;
            const friendlyDetail = paused && !canCancelOnBackend ? "等待项目拥有者处理" :
              blocker?.state === "interrupted_unknown" ? "请先核对上次中断的任务" :
              interrupted ? (needsCheck ? "上次执行的结果尚未核实。" : "已确认中断，可换新会话继续。") :
              recoveryDetail(d) ?? (paused
                ? knownDiscussionError(rawDetail) ?? "任务暂时无法执行，请稍后重试"
                : formatDiscussionError(rawDetail));
            const isConfigIssue = !d.recovery && isBackendConfigError(rawDetail || friendlyDetail);
            const showErrorTone = isErrorTone && !isConfigIssue;
            const statusText = isConfigIssue ? "配置未就绪" :
              (paused || interrupted ? subject : "") + discussionStateLabel(d.state);
            const handleDismissOrCancel = () => {
              if (!canCancelOnBackend) {
                setDismissedDiscussionIds((prev) => ({ ...prev, [d.id]: true }));
                return;
              }
              void onCancelDiscussion(d).catch(() => {
                setDismissedDiscussionIds((prev) => ({ ...prev, [d.id]: true }));
              });
            };

            return (
              <div key={entry.id} data-entry-id={entry.id} className="proof-entry proof-entry-meta">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <div
                  className={`disc-inline-strip ${showErrorTone ? "tone-err" : "tone-warn"}`}
                  data-testid="discussion-card"
                  role="status"
                  aria-label={`${participantNames} ${statusText}`}
                >
                  <div className="disc-inline-main">
                    <span
                      className={showErrorTone ? "sig-fail" : "sig-unknown"}
                      aria-hidden="true"
                    />
                    <span className={`disc-inline-badge ${showErrorTone ? "err" : "warn"}`}>
                      {statusText}
                    </span>
                    <span className="disc-inline-who">{participants}</span>
                    <span className="disc-inline-sep" aria-hidden="true">·</span>
                    <span className="disc-inline-msg">{friendlyDetail}</span>
                  </div>
                  <div className="disc-inline-actions">
                    {onOpenMembersSettings && isConfigIssue && (
                      <button
                        type="button"
                        className="disc-inline-btn primary"
                        onClick={(e) => onOpenMembersSettings(e.currentTarget)}
                      >
                        去配置
                      </button>
                    )}
                    {blocker ? <button type="button" className="disc-inline-btn primary"
                      onClick={event => onOpenQueue(event.currentTarget)}>查看队列</button> :
                      viewer === "owner" && !readOnly && !needsCheck && <DiscussionRecovery discussion={d} inline review={isReview}
                      disabled={readOnly || busy || queueBusy} resume={onResumeDiscussion}
                      verify={onRecoverQueueJob} acknowledge={onAcknowledgeQueueJob} />}
                    <button
                      type="button"
                      className="disc-inline-btn"
                      disabled={canCancelOnBackend && busy}
                      onClick={handleDismissOrCancel}
                    >
                      {canCancelOnBackend ? cancelLabel : "关闭"}
                    </button>
                  </div>
                  {showTechnicalDetails && (
                    <details className="sub-fold disc-inline-tech">
                      <summary>技术详情</summary>
                      <div className="meta mono">
                        讨论 ID：{d.id} · 状态：{d.state} · 任务：{d.taskId} · 轮次：{d.roundId}
                        {rawDetail && !paused && !interrupted ? ` · 原始错误：${rawDetail}` : ""}
                      </div>
                    </details>
                  )}
                </div>
              </div>
            );
          }

          if (entry.kind === "plan") {
            const plan = entry.data;
            const viewerRole = viewer === "owner" ? null : roles.find((r) => r.id === viewer);
            const viewerName = viewer === "owner" ? "项目拥有者" : (viewerRole?.name ?? viewer);
            return (
              <div key={entry.id} data-entry-id={entry.id} tabIndex={-1} data-current-work={entry === focus} className="proof-entry proof-entry-card">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <PlanCard
                  plan={plan}
                  reviewHold={reviewHold(plan)}
                  reviewShownInChat={!!plan.reviewResultMessageId && entries.some(item =>
                    item.kind === "message" && item.planReview?.id === plan.reviewResultMessageId &&
                    item.planReview.body === plan.reviewBrief &&
                    (item.planReview.conversationId ?? "default") === (conversationId ?? "default"))}
                  pairLabel={pairLabel}
                  onConfigurePair={onOpenMembersSettings}
                  superseded={plans.some(p => p.planId === plan.planId && p.version > plan.version)}
                  viewer={viewer}
                  viewerDisplayName={viewerName}
                  readOnly={readOnly}
                  busy={busy}
                  showTechnicalDetails={showTechnicalDetails}
                  hasDevelopmentRound={developmentRounds.some(
                    (dr) => dr.planId === plan.planId && dr.planVersion === plan.version,
                  )}
                  onReview={onReviewPlan}
                  readiness={planReadiness}
                  session={planSession}
                  onDecide={onDecidePlan}
                  onFreezeAndDispatch={onFreezeAndDispatchPlan}
                />
              </div>
            );
          }

          if (entry.kind === "direct_build") {
            return (
              <div key={entry.id} data-entry-id={entry.id} tabIndex={-1} data-current-work={entry === focus} {...signalProps(entry)} className="proof-entry proof-entry-card">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <DirectBuildCard
                  build={entry.data}
                  liveState={signals?.get(entry.id)}
                  roles={roles}
                  readOnly={readOnly || viewer !== "owner"}
                  busy={busy || busyDirectBuildId === entry.data.id}
                  onRollback={onRollback}
                  onApply={onApplyDirectBuild}
                  onDiscard={onDiscardDirectBuild}
                  onFetchCandidateDiff={onFetchCandidateDiff}
                  onOpenMembersSettings={onOpenMembersSettings}
                />
              </div>
            );
          }

          const round = entry.data;
          const action = signals?.get(entry.id);
          const actor = action?.roleId && roles.find(role => role.id === action.roleId);
          return (
            <div key={entry.id} data-entry-id={entry.id} tabIndex={-1} data-current-work={entry === focus} {...signalProps(entry)} className="proof-entry proof-entry-card">
              <div className="folio-num proof-folio" aria-hidden="true">
                {folioText}
              </div>
              <DevelopmentRound
                planTitle={plans.find(p => p.planId === round.planId && p.version === round.planVersion)?.title}
                activity={action ? <span className="round-work">
                  {actor ? memberName(actor.id, actor.name) : round.state === "verifying" ? "审核人" : "实施人"}
                  <span>{action.label}</span>
                </span> : round.state === "verifying" && !round.reviewJobId ? "正在核对实施结果" : undefined}
                rejection={roundRejection(round, messages)}
                onReviewMessage={onReviewMessage}
                round={round}
                queueJobs={queueJobs}
                queueBusy={queueBusy}
                onRecoverQueueJob={onRecoverQueueJob}
                onAcknowledgeQueueJob={onAcknowledgeQueueJob}
                viewer={viewer}
                readOnly={readOnly}
                busy={busy}
                showTechnicalDetails={showTechnicalDetails}
                hasChildRetry={parentIdsWithRetry.has(round.id)}
                onCancelJob={onCancelJob}
                onDispatch={onDispatchRound}
                onVerify={onVerifyRound}
                onRetry={onRetryRound}
                onRollback={onRollback}
                onApply={onApplyRound}
                onClose={onCloseRound}
                onRecoverClosure={onRecoverRoundClosure}
                onFetchCandidateDiff={onFetchCandidateDiff}
              />
            </div>
          );
        }).flatMap((node, i) => entries[i].id === unread.entry ? [unread.marker, node] : node)}
        {showTechnicalDetails && finishedDiscussions > 0 && (
          <div className="proof-entry proof-entry-meta">
            <div className="folio-num proof-folio" aria-hidden="true" />
            <button
              type="button"
              className="btn btn-ghost history-toggle"
              onClick={() => setShowHistory(!showHistory)}
            >
              {showHistory ? "收起讨论记录" : `讨论记录 · ${finishedDiscussions}`}
            </button>
          </div>
        )}
        {chat && !paging?.after && (
          <div className={"proof-entry chat-work " + (responder ? roleToneClass(responder.id, roles) : "")}
            data-work-phase={chat.phase} role="status" aria-atomic="true">
            <span className="sig-running" aria-hidden="true"/>{chatText}
            {chat.queuedRoles && <span className="chat-waiting">
              <span aria-hidden="true">·</span>
              {nextMember ? memberName(nextMember.id, nextMember.name) : chat.queuedRoles.length + " 人"}
              <span>等待中</span>
            </span>}
          </div>
        )}
        {paging?.after && <div className="timeline-pages">
          <button type="button" className="btn btn-ghost" disabled={!!paging.busy} onClick={paging.after}>
            {paging.busy === "after" ? "加载中…" : "加载后续消息 ↓"}
          </button>
          {paging.error && <span role="alert">{paging.error}</span>}
        </div>}
        </div>
      </div>
      {quote && <QuoteSelection key={JSON.stringify([workspaceKey, conversationId])} stream={scrollRef} onQuote={quote} />}
    </div>
  );
}
