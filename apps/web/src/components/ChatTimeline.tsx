import { MessageBody } from "./MessageBody.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import {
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
  resolveDevRoundDisplayStatus,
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
  conversationTitle,
  folioNumber = "P.01",
  workMode = "plan",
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
  conversationTitle?: string;
  folioNumber?: string;
  workMode?: "plan" | "build";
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
  const [proofingExpanded, setProofingExpanded] = useState(false);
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
    setProofingExpanded(false);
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

  const latestPlan = plans.length > 0 ? plans[plans.length - 1]! : null;
  const latestRound = developmentRounds.length > 0 ? developmentRounds[developmentRounds.length - 1]! : null;
  const latestRoundStatus = latestRound ? resolveDevRoundDisplayStatus(latestRound, queueJobs) : null;
  const readyDirectBuild = directBuilds.find((b) => b.state === "ready" && b.changedFilesCount > 0) ?? null;
  const latestMessageTime = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const formatted = formatMessageTime(messages[i]?.createdAt);
      if (formatted) return formatted;
    }
    return "";
  }, [messages]);

  const mastheadTitle = conversationTitle?.trim() || workspaceName;
  const mastheadStamp = useMemo(() => {
    if (latestRound) {
      if (latestRound.state === "applied") {
        return { label: "已采纳", cls: "stamp stamp-adopted" };
      }
      if (
        latestRound.state === "failed" ||
        latestRound.state === "apply_conflict" ||
        latestRoundStatus?.isDispatchedTerminalFailure
      ) {
        return { label: "未完成", cls: "stamp stamp-rejected" };
      }
      if (
        latestRound.state === "submitted" ||
        latestRound.state === "verifying" ||
        latestRound.state === "verified" ||
        latestRoundStatus?.isDispatchedSucceeded
      ) {
        return { label: "待验收", cls: "stamp stamp-review" };
      }
      if (latestRound.state === "dispatched" || latestRound.state === "running" || latestRound.state === "applying") {
        return { label: "实施", cls: "stamp stamp-build" };
      }
    }
    if (readyDirectBuild) {
      return { label: "待验收", cls: "stamp stamp-review" };
    }
    if (latestPlan) {
      if (latestPlan.state === "approved") {
        return { label: "已采纳", cls: "stamp stamp-adopted" };
      }
      if (latestPlan.state === "review_pending" || latestPlan.state === "awaiting_user") {
        return { label: "待验收", cls: "stamp stamp-review" };
      }
      if (latestPlan.state === "rejected") {
        return { label: "已驳回", cls: "stamp stamp-rejected" };
      }
    }
    return workMode === "build"
      ? { label: "实施", cls: "stamp stamp-build" }
      : { label: "方案", cls: "stamp stamp-plan" };
  }, [latestRound, latestRoundStatus, readyDirectBuild, latestPlan, workMode]);

  const sheetTimeline = useMemo(() => {
    if (latestRound && latestRoundStatus) {
      const isFailed =
        latestRound.state === "failed" ||
        latestRound.state === "apply_conflict" ||
        latestRoundStatus.isDispatchedTerminalFailure;
      const isSuccess =
        latestRound.state === "verified" ||
        latestRound.state === "applied" ||
        latestRoundStatus.isDispatchedSucceeded;
      const signalKind: "ok" | "running" | "fail" | "unknown" | "queued" = isFailed
        ? "fail"
        : latestRoundStatus.isActivelyRunning
          ? "running"
          : isSuccess
            ? "ok"
            : latestRound.state === "unknown"
              ? "unknown"
              : "queued";
      const implStamp =
        latestRound.state === "frozen"
          ? "stamp stamp-disabled"
          : latestRoundStatus.isDispatchedTerminalFailure || latestRound.state === "unknown"
            ? "stamp stamp-rejected"
            : "stamp stamp-build";
      const reviewStamp =
        latestRound.state === "failed"
          ? "stamp stamp-rejected"
          : latestRound.state === "submitted" ||
              latestRound.state === "verifying" ||
              latestRoundStatus.isDispatchedSucceeded
            ? "stamp stamp-review"
            : latestRound.state === "verified" ||
                latestRound.state === "applying" ||
                latestRound.state === "apply_conflict" ||
                latestRound.state === "applied"
              ? "stamp stamp-build"
              : "stamp stamp-disabled";
      const adoptStamp =
        latestRound.state === "applied"
          ? "stamp stamp-adopted"
          : latestRound.state === "apply_conflict"
            ? "stamp stamp-rejected"
            : latestRound.state === "verified"
              ? "stamp stamp-review"
              : latestRound.state === "applying"
                ? "stamp stamp-build"
                : "stamp stamp-disabled";
      return {
        gutter: `v${latestRound.version}`,
        heading: `校次进度 · v${latestRound.version}`,
        signalKind,
        signalText: signalKind === "ok" ? `✓ ${latestRoundStatus.label}` : latestRoundStatus.label,
        nodes: [
          { label: "起草", stamp: "stamp stamp-plan", cap: `方案 v${latestRound.planVersion ?? latestRound.version}` },
          { label: "实施", stamp: implStamp, cap: latestRoundStatus.implementationLabel },
          {
            label: "待验收",
            stamp: reviewStamp,
            cap:
              latestRound.state === "verified" || latestRound.state === "applied" || latestRound.state === "applying"
                ? "验收通过"
                : latestRound.state === "failed"
                  ? "未通过"
                  : latestRound.state === "submitted" || latestRoundStatus.isDispatchedSucceeded
                    ? "待验收"
                    : "未裁决",
          },
          {
            label: latestRound.state === "applied" ? "已采纳" : "采纳",
            stamp: adoptStamp,
            cap: latestRound.state === "applied" ? "已回写" : latestRound.state === "verified" ? "待确认" : "未采纳",
          },
        ],
      };
    }

    if (readyDirectBuild) {
      return {
        gutter: "B1",
        heading: "当前校次 · 直接实施",
        signalKind: "ok" as const,
        signalText: `✓ ${readyDirectBuild.changedFilesCount} 个文件待验收`,
        nodes: [
          { label: "起草", stamp: "stamp stamp-plan", cap: "已明确" },
          { label: "实施", stamp: "stamp stamp-build", cap: readyDirectBuild.roleName },
          { label: "待验收", stamp: "stamp stamp-review", cap: `${readyDirectBuild.changedFilesCount} 处改动` },
          { label: "采纳", stamp: "stamp stamp-disabled", cap: "待应用" },
        ],
      };
    }

    if (latestPlan) {
      const isApproved = latestPlan.state === "approved";
      const isReview = latestPlan.state === "review_pending" || latestPlan.state === "awaiting_user";
      const isRejected = latestPlan.state === "rejected";
      return {
        gutter: `v${latestPlan.version}`,
        heading: `校次进度 · 方案 v${latestPlan.version}`,
        signalKind: (isApproved ? "ok" : isReview ? "running" : isRejected ? "fail" : "queued") as
          | "ok"
          | "running"
          | "fail"
          | "unknown"
          | "queued",
        signalText: isApproved
          ? "✓ 方案已批准"
          : isReview
            ? "方案评审中"
            : isRejected
              ? "方案已驳回"
              : "方案起草中",
        nodes: [
          { label: "起草", stamp: isRejected ? "stamp stamp-rejected" : "stamp stamp-build", cap: `v${latestPlan.version}` },
          { label: "实施", stamp: isApproved ? "stamp stamp-plan" : "stamp stamp-disabled", cap: isApproved ? "待下发" : "未开始" },
          { label: "待验收", stamp: isReview ? "stamp stamp-review" : "stamp stamp-disabled", cap: isReview ? "评审中" : "未开始" },
          { label: "采纳", stamp: "stamp stamp-disabled", cap: "未采纳" },
        ],
      };
    }

    return {
      gutter: workMode === "build" ? "B0" : "P0",
      heading: "当前校次",
      signalKind: "queued" as const,
      signalText: workMode === "build" ? "实施模式就绪" : "方案起草中",
      nodes: [
        { label: "起草", stamp: workMode === "plan" ? "stamp stamp-plan" : "stamp stamp-build", cap: workMode === "plan" ? "进行中" : "已就绪" },
        { label: "实施", stamp: workMode === "build" ? "stamp stamp-build" : "stamp stamp-disabled", cap: workMode === "build" ? "待触发" : "未开始" },
        { label: "待验收", stamp: "stamp stamp-disabled", cap: "未开始" },
        { label: "采纳", stamp: "stamp stamp-disabled", cap: "未采纳" },
      ],
    };
  }, [latestRound, latestRoundStatus, readyDirectBuild, latestPlan, workMode]);

  const approvedPlanWithoutRound =
    !latestRound && latestPlan && latestPlan.state === "approved" ? latestPlan : null;
  const latestRoundHasChildRetry = Boolean(latestRound && parentIdsWithRetry.has(latestRound.id));
  const canActOnTimeline = !readOnly && viewer === "owner";

  const compactToggleLabel = hasActiveWork
    ? (activityLabel || sheetTimeline.signalText)
    : `${sheetTimeline.gutter} · ${sheetTimeline.signalText.replace(/^✓\s*/, "")}`;

  return (
    <div className={`proofing-stage-col ${hasBanner ? "has-banner" : ""}`}>
      <div className="proofing-pinned-head">
        <div className="proofing-pinned-inner">
          {/* Compact Context Header (~54–60px) */}
          <header className="proofing-masthead compact-context-header" aria-label="校样刊头">
            <div className="folio-num masthead-folio" aria-hidden="true">
              {folioNumber}
            </div>
            <div className="masthead-main">
              <h1 className="masthead-title" title={mastheadTitle}>
                {mastheadTitle}
              </h1>
              <p className="masthead-sub tabular-nums">
                {workspaceName} · {messages.length} 条 · {roles.length} 人
                {latestMessageTime ? ` · ${latestMessageTime}` : ""}
              </p>
            </div>
            <div className="masthead-right-col">
              <span className={mastheadStamp.cls}>{mastheadStamp.label}</span>
              <button
                type="button"
                className={`proofing-toggle-chip${hasActiveWork ? " is-active-work" : ""}${proofingExpanded ? " is-expanded" : ""}`}
                aria-expanded={proofingExpanded}
                aria-label={proofingExpanded ? "收起当前校次进度" : "展开当前校次进度"}
                onClick={() => setProofingExpanded((prev) => !prev)}
              >
                {hasActiveWork ? (
                  <span className="sig-running" aria-hidden="true" />
                ) : sheetTimeline.signalKind === "ok" ? (
                  <span className="sig-ok" aria-hidden="true" />
                ) : sheetTimeline.signalKind === "fail" ? (
                  <span className="sig-fail" aria-hidden="true" />
                ) : sheetTimeline.signalKind === "unknown" ? (
                  <span className="sig-unknown" aria-hidden="true" />
                ) : null}
                <span
                  className="proofing-toggle-text"
                  role={hasActiveWork ? "status" : undefined}
                  aria-live={hasActiveWork ? "polite" : undefined}
                >
                  {compactToggleLabel}
                </span>
                <span className="proofing-toggle-caret" aria-hidden="true">
                  {proofingExpanded ? "▴" : "▾"}
                </span>
              </button>
            </div>
          </header>

          {/* Collapsible Horizontal Proofing Timeline */}
          {proofingExpanded && (
            <section className="sheet-proofing-strip" aria-label="当前校次进度">
              <div className="folio-num sheet-proofing-gutter" aria-hidden="true">
                {sheetTimeline.gutter}
              </div>
              <div className="sheet-proofing-body">
                <span className="crop-mark" aria-hidden="true" />
                <div className="sheet-proofing-head">
                  <span className="sheet-proofing-label">{sheetTimeline.heading}</span>
                  <span
                    className={`signal ${
                      sheetTimeline.signalKind === "ok"
                        ? "signal-ok"
                        : sheetTimeline.signalKind === "fail"
                          ? "signal-danger"
                          : sheetTimeline.signalKind === "unknown"
                            ? "signal-warn"
                            : ""
                    }`}
                  >
                    <span
                      className={
                        sheetTimeline.signalKind === "ok"
                          ? "sig-ok"
                          : sheetTimeline.signalKind === "running"
                            ? "sig-running"
                            : sheetTimeline.signalKind === "fail"
                              ? "sig-fail"
                              : sheetTimeline.signalKind === "unknown"
                                ? "sig-unknown"
                                : "sig-queued"
                      }
                      aria-hidden="true"
                    />
                    <span>{sheetTimeline.signalText}</span>
                  </span>
                </div>

                <div className="proof-timeline sheet-proof-timeline">
                  {sheetTimeline.nodes.map((node) => (
                    <div key={node.label} className="proof-node">
                      <span className={node.stamp}>{node.label}</span>
                      <span className="proof-cap">{node.cap}</span>
                    </div>
                  ))}
                </div>

                {canActOnTimeline &&
                  (latestRound || approvedPlanWithoutRound || readyDirectBuild) && (
                    <div className="sheet-proofing-actions">
                      {approvedPlanWithoutRound && (
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={busy}
                          onClick={() => void onFreezeAndDispatchPlan(approvedPlanWithoutRound)}
                        >
                          下发实施
                        </button>
                      )}
                      {latestRound?.state === "frozen" && (
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={busy}
                          onClick={() => void onDispatchRound(latestRound)}
                        >
                          下发实施
                        </button>
                      )}
                      {latestRound &&
                        (latestRoundStatus?.isDispatchedSucceeded || latestRound.state === "submitted") && (
                          <button
                            type="button"
                            className="btn btn-primary btn-xs"
                            disabled={busy}
                            onClick={() => void onVerifyRound(latestRound)}
                          >
                            {busy ? "验收中…" : "开始验收"}
                          </button>
                        )}
                      {latestRound &&
                        (latestRound.state === "verified" || latestRound.state === "apply_conflict") && (
                          <button
                            type="button"
                            className="btn btn-primary btn-xs"
                            disabled={busy}
                            onClick={() => void onApplyRound(latestRound)}
                          >
                            {latestRound.state === "apply_conflict" ? "重新采纳改动" : "采纳改动"}
                          </button>
                        )}
                      {latestRound &&
                        (latestRound.state === "failed" || latestRound.state === "unknown") &&
                        !latestRoundHasChildRetry && (
                          <button
                            type="button"
                            className="btn btn-primary btn-xs"
                            disabled={busy}
                            onClick={() => void onRetryRound(latestRound)}
                          >
                            开启修正轮
                          </button>
                        )}
                      {!latestRound && readyDirectBuild && onApplyDirectBuild && (
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          disabled={busyDirectBuildId === readyDirectBuild.id}
                          onClick={() => void onApplyDirectBuild(readyDirectBuild)}
                        >
                          {busyDirectBuildId === readyDirectBuild.id ? "采纳中…" : "采纳改动"}
                        </button>
                      )}
                      {(latestRound?.taskId || approvedPlanWithoutRound?.taskId) && (
                        <button
                          type="button"
                          className="btn btn-soft btn-xs"
                          onClick={(e) =>
                            onOpenTaskFlow(e.currentTarget, {
                              taskId: latestRound?.taskId ?? approvedPlanWithoutRound?.taskId ?? "",
                              roundId: latestRound?.roundId ?? approvedPlanWithoutRound?.roundId,
                            })
                          }
                        >
                          查看任务图
                        </button>
                      )}
                    </div>
                  )}
              </div>
            </section>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
        className="messages stream-scroll"
        aria-label="messages"
        onScroll={handleScroll}
      >
        <div className={`stream-inner${conversationSwitching ? " switching" : ""}`}>
        {entries.length === 0 && (
          <div className="proof-entry proof-empty-entry">
            <div className="folio-num proof-folio" aria-hidden="true">
              00
            </div>
            <div className="empty center-blank proof-empty-sheet">
              <div className="onboarding-card studio-hero">
                <div className="onboarding-head studio-hero-head">
                  <div className="proof-reg-mark" aria-hidden="true">
                    <span className="proof-reg-cross">+</span>
                    <span className="proof-reg-line" />
                  </div>
                  <h2 className="onboarding-title">这张校样还没有批注</h2>
                  <p className="onboarding-tagline">
                    在下方批注台直接输入，或选取起草引子、点击右侧成员 @ 对话
                  </p>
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
                            <ScenarioIcon size={14} className="studio-scenario-icon" />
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
          </div>
        )}

        {entries.map((entry, entryIndex) => {
          const folioText = String(entryIndex + 1).padStart(2, "0");

          if (entry.kind === "pending_message") {
            const pm = entry.data;
            const timeLabel = formatMessageTime(pm.createdAt);
            return (
              <div key={entry.id} className="proof-entry">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <article
                  className={`message msg-annotation-wrap msg-pending ${pm.status === "failed" ? "msg-pending-failed" : "msg-pending-sending"}`}
                  data-testid="pending-message"
                >
                  <div className="msg-annotation">
                    <div className="msg-annotation-meta">
                      <span className="msg-annotation-label">批注 · 我</span>
                      {timeLabel && (
                        <time className="msg-time" dateTime={pm.createdAt}>
                          {timeLabel}
                        </time>
                      )}
                      {pm.status === "sending" && (
                        <span className="msg-pending-status" role="status">发送中…</span>
                      )}
                    </div>
                    <div className="msg-annotation-body">
                      <MessageBody body={pm.body} />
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
            const timeLabel = formatMessageTime(message.createdAt);

            if (mine) {
              const handoff = parseHandoffMessage(message.body);
              const planReview = handoff ? null : parsePlanReviewMessage(message.body);
              const displayBody = handoff ? handoff.content : planReview ? planReview.content : message.body;
              return (
                <div key={entry.id} className="proof-entry">
                  <div className="folio-num proof-folio" aria-hidden="true">
                    {folioText}
                  </div>
                  <article className="message msg-annotation-wrap">
                    <div className="msg-annotation">
                      <div className="msg-annotation-meta">
                        <span className="msg-annotation-label">批注 · 我</span>
                        {handoff && (
                          <span className="msg-handoff-tag">
                            <span className="msg-handoff-dot" aria-hidden="true" />
                            <span>会话流转 · 来自「{handoff.sourceTitle}」</span>
                          </span>
                        )}
                        {planReview && (
                          <span className="msg-handoff-tag">
                            <span className="msg-handoff-dot" aria-hidden="true" />
                            <span>方案评审</span>
                          </span>
                        )}
                        {timeLabel && (
                          <time className="msg-time" dateTime={message.createdAt}>
                            {timeLabel}
                          </time>
                        )}
                      </div>
                      <div className="msg-annotation-body">
                        <MessageBody body={displayBody} />
                      </div>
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
                      </div>
                    </div>
                  </article>
                </div>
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
                <div key={entry.id} className="proof-entry">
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
                </div>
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
              <div
                key={entry.id}
                className={`proof-entry${isGroupedContinuation ? " is-grouped-entry" : ""}`}
              >
                <div className="folio-num proof-folio" aria-hidden="true">
                  {isGroupedContinuation ? "" : folioText}
                </div>
                <article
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
              </div>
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
                <div key={entry.id} className="proof-entry proof-entry-meta">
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
                </div>
              );
            }

            const isActive = d.state === "running" || d.state === "prepared";
            if (isActive) {
              return (
                <div key={entry.id} className="proof-entry proof-entry-meta">
                  <div className="folio-num proof-folio" aria-hidden="true">
                    {folioText}
                  </div>
                  <div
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
              <div key={entry.id} className="proof-entry proof-entry-meta">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <div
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
              </div>
            );
          }

          if (entry.kind === "plan") {
            const plan = entry.data;
            const viewerRole = viewer === "owner" ? null : roles.find((r) => r.id === viewer);
            const viewerName = viewer === "owner" ? "群主" : (viewerRole?.name ?? viewer);
            return (
              <div key={entry.id} className="proof-entry proof-entry-card">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <PlanCard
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
              </div>
            );
          }

          if (entry.kind === "direct_build") {
            return (
              <div key={entry.id} className="proof-entry proof-entry-card">
                <div className="folio-num proof-folio" aria-hidden="true">
                  {folioText}
                </div>
                <DirectBuildCard
                  build={entry.data}
                  readOnly={readOnly}
                  busy={busyDirectBuildId === entry.data.id}
                  onApply={onApplyDirectBuild}
                  onDiscard={onDiscardDirectBuild}
                  onFetchCandidateDiff={onFetchCandidateDiff}
                  onOpenMembersSettings={onOpenMembersSettings}
                />
              </div>
            );
          }

          const round = entry.data;
          return (
            <div key={entry.id} className="proof-entry proof-entry-card">
              <div className="folio-num proof-folio" aria-hidden="true">
                {folioText}
              </div>
              <DevelopmentRound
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
            </div>
          );
        })}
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
      </div>

      {hasUnseenUpdates && (
        <button type="button" className="new-msg-pill" onClick={scrollToBottom}>
          ↓ 有新消息或状态更新
        </button>
      )}
      </div>
    </div>
  );
}
