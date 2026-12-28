import { RollbackAction, type ApplyHistory, type RollbackHandler } from "./RollbackAction.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CodeBlock } from "./MessageBody.tsx";
import { ChangeSummary, receiptFiles } from "./ChangeSummary.tsx";
import { commandLabel } from "./reviewCriteria.ts";
import { checkSummary, missingEntryScript } from "./roundProgress.ts";
import { reviewDecision, reviewDecisionLabel, reviewFailureText } from "./reviewMessage.ts";
import type { QueueJob } from "./GroupSettings.tsx";
import { roundInterruption } from "../../../../packages/graph/work-summary.ts";
import "./DevelopmentRound.css";

export interface CandidateDiffFilePreview {
  path: string;
  status: "added" | "modified" | "deleted";
  binary: boolean;
  truncated: boolean;
  diff: string;
  unavailableReason?: string;
}

export interface CandidateDiffPreviewData {
  candidateId: string;
  summary: {
    added: number;
    modified: number;
    deleted: number;
  };
  truncated: boolean;
  files: CandidateDiffFilePreview[];
}

export interface DevelopmentCheckSummary {
  id: string;
  argv: string[];
  cwd: string;
  resolvedCwd?: string;
  fingerprint: string;
  startedAt: string;
  completedAt: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutSha256: string;
  stderrSha256: string;
  deduplicated?: boolean;
}

export interface DevelopmentConflictSummary {
  path: string;
  operation: "add" | "modify";
  reason: string;
}

export interface DevelopmentSubmissionSummary {
  runId: string;
  manifestHash: string;
  files: Array<{
    path: string;
    operation: "add" | "modify";
    sha256: string;
    bytes?: number;
  }>;
  success: boolean;
  projectId?: string;
  summary?: string;
}

export interface DevelopmentClosureSummary {
  status: "pending" | "blocked" | "complete";
  stage: "permission_closed" | "summary_committed" | "references_released" | "complete" | null;
  revision: number;
  operationId: string | null;
  lastError: { code: string; message: string } | null;
  summaryVersion: number | null;
  blockedResources: Array<{
    resourceId: string;
    path: string;
    consumerId: string;
    reason: string;
    releaseCondition: string;
  }>;
}

export interface DevelopmentRoundSummary {
  supersededByPlanId?: string;
  applyHistory?: ApplyHistory | null;
  id: string;
  projectId: string;
  parentRoundId: string | null;
  planId: string;
  version: number;
  planVersion: number;
  fingerprint: string;
  planFingerprint: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  revision: number;
  state:
    | "frozen"
    | "dispatched"
    | "running"
    | "submitted"
    | "verifying"
    | "verified"
    | "failed"
    | "applying"
    | "apply_conflict"
    | "applied"
    | "unknown";
  writePermission: boolean;
  manifestHash: string;
  manifest?: { implementationRoleId: string; reviewRoleId: string; reviewResultMessageId: string };
  jobId: string | null;
  jobState?: string | null;
  agentRequestId: string | null;
  reviewJobId: string | null;
  reviewSessionId: string | null;
  reviewResultMessageId?: string | null;
  implementationSessionId: string | null;
  submission: DevelopmentSubmissionSummary | null;
  checks: DevelopmentCheckSummary[];
  conflicts: DevelopmentConflictSummary[];
  appliedPaths: string[];
  summaryPath: string | null;
  failureReason: string | null;
  closure?: DevelopmentClosureSummary;
  createdAt: string;
  updatedAt: string;
}

export function ClosureNotice({ closure }: { closure?: DevelopmentClosureSummary }) {
  if (!closure?.lastError && !closure?.blockedResources?.length) return null;
  const { blockedResources: blocked, lastError } = closure;
  const message = lastError ? "收尾未完成，请查看详情后重试。"
    : blocked.some(item => item.reason === "UNAPPLIED_CANDIDATE") ? "副本中还有未采纳的改动，请先审查。"
    : blocked.some(item => item.consumerId.startsWith("agent-session:")) ? "成员会话仍在使用副本。会话结束后可恢复收尾。"
    : blocked.some(item => item.reason === "UNRESOLVED_FAILURE_INVESTIGATION") ? "故障排查还在使用这份副本，结束后可恢复收尾。"
    : "本轮资源仍在使用，解除占用后可恢复收尾。";
  return <div className="round-closure-notice">
    <span role={lastError ? "alert" : "status"}>{message}</span>
    <details className="sub-fold">
      <summary>收尾详情</summary>
      {lastError && <p>{lastError.code} · {lastError.message}</p>}
      {!!blocked.length && <ul>{blocked.map(item =>
        <li key={item.resourceId + ":" + item.consumerId}>{item.path} · {item.reason} · {item.consumerId}</li>
      )}</ul>}
    </details>
  </div>;
}

export function developmentClosureLabel(closure?: DevelopmentClosureSummary): string {
  if (!closure) return "待收尾";
  switch (closure.status) {
    case "complete":
      return "已收尾";
    case "blocked":
      return "收尾阻断";
    case "pending":
      return "待收尾";
    default:
      return `未知状态（${String(closure.status)}）`;
  }
}

export function developmentStateLabel(state: DevelopmentRoundSummary["state"]): string {
  switch (state) {
    case "frozen":
      return "待开始实施";
    case "dispatched":
    case "running":
      return "实施中";
    case "submitted":
      return "已提交 · 待独立验收";
    case "verifying":
      return "独立验收中";
    case "verified":
      return "验收通过 · 待采纳改动";
    case "failed":
      return "本轮未完成";
    case "applying":
      return "正在回写主工作区";
    case "apply_conflict":
      return "采纳遇到冲突";
    case "applied":
      return "已采纳";
    case "unknown":
      return "状态未知 · 需人工处理";
    default:
      return `未知状态（${String(state)}）`;
  }
}

export interface DevRoundDisplayStatus {
  label: string;
  implementationLabel: string;
  isActivelyRunning: boolean;
  isDispatchedSucceeded: boolean;
  isDispatchedTerminalFailure: boolean;
  effectiveJobState: string | null;
}

function reviewStarted(round: DevelopmentRoundSummary) {
  return !!(round.submission || round.reviewJobId || round.reviewSessionId);
}

// Only the two bound verifier outcomes are verdicts. A failed job (including
// provider login/connection failures) supplies no evidence of a rejection.
function failedStage(round: DevelopmentRoundSummary, job: string | null) {
  if (!reviewStarted(round)) {
    if (job === "cancelled") return "实施已取消";
    if (job === "timed_out") return "实施超时";
    if (job === "interrupted_unknown" || round.state === "unknown") return "实施中断，结果待核对";
    return "实施未完成";
  }
  if (round.state === "unknown") return "验收中断，结果待核对";
  if (round.checks?.some(check => check.exitCode !== 0)) return "自动化检查未通过";
  const decision = round.reviewJobId && reviewDecision(round.failureReason);
  if (decision) return reviewDecisionLabel[decision];
  return "独立验收未完成";
}

export function resolveDevRoundDisplayStatus(
  round: DevelopmentRoundSummary,
  queueJobs?: QueueJob[],
): DevRoundDisplayStatus {
  const interruption = roundInterruption(round, id => queueJobs?.find(job => job.id === id));
  const matchedQueueJobState =
    round.jobId && queueJobs
      ? queueJobs.find((job) => job.id === round.jobId)?.state ?? null
      : null;
  const effectiveJobState = matchedQueueJobState ?? round.jobState ?? null;

  if (round.state === "dispatched") {
    if (effectiveJobState === "succeeded") {
      return {
        label: "实施完成 · 待验收",
        implementationLabel: "实施已完成",
        isActivelyRunning: false,
        isDispatchedSucceeded: true,
        isDispatchedTerminalFailure: false,
        effectiveJobState,
      };
    }
    if (effectiveJobState === "failed") {
      return {
        label: "实施失败",
        implementationLabel: "实施失败",
        isActivelyRunning: false,
        isDispatchedSucceeded: false,
        isDispatchedTerminalFailure: true,
        effectiveJobState,
      };
    }
    if (effectiveJobState === "cancelled") {
      return {
        label: "实施已取消",
        implementationLabel: "实施已取消",
        isActivelyRunning: false,
        isDispatchedSucceeded: false,
        isDispatchedTerminalFailure: true,
        effectiveJobState,
      };
    }
    if (effectiveJobState === "timed_out") {
      return {
        label: "实施超时",
        implementationLabel: "实施超时",
        isActivelyRunning: false,
        isDispatchedSucceeded: false,
        isDispatchedTerminalFailure: true,
        effectiveJobState,
      };
    }
    if (effectiveJobState === "interrupted_unknown") {
      return {
        label: interruption?.cleared ? interruption.label : "实施已中断",
        implementationLabel: "实施已中断",
        isActivelyRunning: false,
        isDispatchedSucceeded: false,
        isDispatchedTerminalFailure: true,
        effectiveJobState,
      };
    }
    return {
      label: "实施中",
      implementationLabel: "实施中",
      isActivelyRunning: true,
      isDispatchedSucceeded: false,
      isDispatchedTerminalFailure: false,
      effectiveJobState,
    };
  }

  const isActivelyRunning =
    round.state === "running" ||
    round.state === "verifying" ||
    round.state === "applying";

  return {
    label: round.applyHistory?.status === "reverted" ? "已回退"
      : round.applyHistory?.status === "partial" ? "写入未完成"
      : round.closure?.status === "blocked" ? "收尾受阻"
      : round.supersededByPlanId ? "已转返修"
      : round.closure?.status === "complete" ? "已收尾"
      : interruption?.cleared ? interruption.label
      : round.state === "failed" || round.state === "unknown" ? failedStage(round, effectiveJobState)
      : developmentStateLabel(round.state),
    implementationLabel: implementationStatusText(round, effectiveJobState),
    isActivelyRunning,
    isDispatchedSucceeded: false,
    isDispatchedTerminalFailure: false,
    effectiveJobState,
  };
}

function implementationStatusText(round: DevelopmentRoundSummary, job: string | null): string {
  switch (round.state) {
    case "frozen":
      return round.jobId ? "已排队 · 待启动" : "未启动";
    case "dispatched":
    case "running":
      return "实施中";
    case "submitted":
    case "verifying":
    case "verified":
    case "applying":
    case "apply_conflict":
    case "applied":
      return "实施已提交";
    case "failed":
    case "unknown":
      return reviewStarted(round) ? (round.submission ? "已生成修改" : "请核对实施记录") : failedStage(round, job);
    default:
      return `未知（${String(round.state)}）`;
  }
}

function reviewVerdictText(
  round: DevelopmentRoundSummary,
  displayStatus?: DevRoundDisplayStatus,
): string {
  if (displayStatus?.isDispatchedSucceeded) {
    return "待独立验收";
  }
  switch (round.state) {
    case "failed":
    case "unknown":
      return reviewStarted(round) ? failedStage(round, displayStatus?.effectiveJobState ?? null) : "未开始验收";
    case "verified":
    case "applying":
    case "apply_conflict":
    case "applied":
      return "验收通过";
    case "verifying":
      return "独立验收中";
    case "submitted":
      return "待独立验收";
    default:
      return "未裁决";
  }
}

function adoptionStatusText(round: DevelopmentRoundSummary): string {
  if (round.supersededByPlanId) return "已转返修 · 未采纳";
  if (round.applyHistory?.status === "reverted") return "已回退";
  if (round.applyHistory?.status === "partial") return "仅部分文件已写入";
  switch (round.state) {
    case "applied":
      return "已采纳";
    case "apply_conflict":
      return round.appliedPaths?.length ? "发生冲突，部分文件已写入" : "发生冲突，未写入";
    case "applying":
      return "正在回写";
    case "frozen":
    case "dispatched":
    case "running":
    case "submitted":
    case "verifying":
    case "verified":
    case "failed":
      return "尚未采纳";
    case "unknown":
      return "采纳状态未知";
    default:
      return "采纳状态未提供";
  }
}

export function DevelopmentRound({
  planTitle,
  activity,
  rejection,
  onReviewMessage,
  round,
  queueJobs,
  queueBusy,
  onRecoverQueueJob,
  onAcknowledgeQueueJob,
  viewer,
  readOnly,
  busy,
  showTechnicalDetails = false,
  hasChildRetry,
  onCancelJob,
  onDispatch,
  onVerify,
  onRetry,
  onRollback,
  onApply,
  onClose,
  onRecoverClosure,
  onFetchCandidateDiff,
}: {
  planTitle?: string;
  activity?: ReactNode;
  rejection?: { id?: string; reason?: string };
  onReviewMessage?: (id: string) => void;
  round: DevelopmentRoundSummary;
  queueJobs?: QueueJob[];
  queueBusy?: boolean;
  onRecoverQueueJob?: (id: string) => Promise<void>;
  onAcknowledgeQueueJob?: (id: string) => Promise<void>;
  viewer: string;
  readOnly: boolean;
  busy: boolean;
  showTechnicalDetails?: boolean;
  hasChildRetry: boolean;
  onCancelJob?: (id: string) => Promise<void>;
  onDispatch: (round: DevelopmentRoundSummary) => Promise<void>;
  onVerify: (round: DevelopmentRoundSummary) => Promise<void>;
  onRetry: (round: DevelopmentRoundSummary) => Promise<void>;
  onRollback?: RollbackHandler;
  onApply: (round: DevelopmentRoundSummary) => Promise<void>;
  onClose?: (round: DevelopmentRoundSummary) => Promise<void>;
  onRecoverClosure?: (round: DevelopmentRoundSummary) => Promise<void>;
  onFetchCandidateDiff?: (candidateId: string) => Promise<CandidateDiffPreviewData>;
}) {
  const isOwner = viewer === "owner";
  const checks = round.checks ?? [];
  const conflicts = round.conflicts ?? [];
  const appliedPaths = round.applyHistory?.paths ?? round.appliedPaths ?? [];
  const reverted = round.applyHistory?.status === "reverted";
  const partial = round.applyHistory?.status === "partial";

  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffData, setDiffData] = useState<CandidateDiffPreviewData | null>(null);
  const [diffError, setDiffError] = useState("");
  const diffSeqRef = useRef(0);
  const historical = !!round.supersededByPlanId || hasChildRetry;

  useEffect(() => {
    diffSeqRef.current += 1;
    setDiffOpen(false);
    setDiffLoading(false);
    setDiffData(null);
    setDiffError("");
  }, [round.candidateId, hasChildRetry]);

  const loadDiffPreview = async () => {
    if (hasChildRetry || !round.candidateId || !onFetchCandidateDiff) return;
    const seq = ++diffSeqRef.current;
    setDiffLoading(true);
    setDiffError("");
    try {
      const preview = await onFetchCandidateDiff(round.candidateId);
      if (diffSeqRef.current !== seq) return;
      setDiffData(preview);
    } catch (reason) {
      if (diffSeqRef.current !== seq) return;
      setDiffData(null);
      setDiffError(reason instanceof Error ? reason.message : "加载改动预览失败");
    } finally {
      if (diffSeqRef.current === seq) {
        setDiffLoading(false);
      }
    }
  };

  const toggleDiffPreview = async () => {
    if (diffOpen) {
      setDiffOpen(false);
      return;
    }
    setDiffOpen(true);
    await loadDiffPreview();
  };

  const statusBadge = (status: CandidateDiffFilePreview["status"]) => {
    if (status === "added") return { label: "+ 新增", tone: "ok" };
    if (status === "deleted") return { label: "- 删除", tone: "err" };
    return { label: "~ 修改", tone: "info" };
  };

  const displayStatus = resolveDevRoundDisplayStatus(round, queueJobs);
  const [checked, setChecked] = useState<string>();
  const [confirmId, setConfirmId] = useState<string>();
  const interrupted = historical ? undefined : roundInterruption(round, id => queueJobs?.find(job => job.id === id));
  const { cleared, settled } = interrupted ?? {};
  const canRecover = interrupted && isOwner && !readOnly && onRecoverQueueJob && onAcknowledgeQueueJob;

  const isFailed = !historical && !reverted && (
    partial ||
    round.state === "failed" ||
    round.state === "apply_conflict" ||
    displayStatus.isDispatchedTerminalFailure
  );

  const isSuccess = !historical && !reverted && !partial && round.closure?.status !== "blocked" && (
    round.state === "verified" ||
    round.state === "applied" ||
    displayStatus.isDispatchedSucceeded
  );

  const signalKind: "ok" | "running" | "fail" | "unknown" | "queued" =
    isFailed
      ? "fail"
      : displayStatus.isActivelyRunning
        ? "running"
        : isSuccess
          ? "ok"
          : round.state === "unknown"
            ? "unknown"
            : "queued";

  const files = round.submission?.files ?? [];
  const ready = !historical && round.state === "verified" && !round.applyHistory &&
    (!round.closure || (round.closure.status === "pending" && !round.closure.operationId));
  const showResult = !historical && !displayStatus.isActivelyRunning &&
    (!!round.submission || appliedPaths.length > 0 || ready || round.state === "apply_conflict");
  const pending = ready || (showResult && !reverted && round.closure?.status !== "complete" &&
    (round.state === "failed" || round.state === "apply_conflict" || round.state === "submitted" || partial));
  const submittedFiles = files.map(file => ({
    path: file.path, status: file.operation === "add" ? "added" as const : "modified" as const,
  }));
  const missingScript = pending && isOwner && !readOnly && round.state === "failed" &&
    !round.closure?.operationId && !round.applyHistory && files.length > 0 && missingEntryScript(checks);
  const written = appliedPaths.length > 0;
  const resultFiles = written ? receiptFiles(submittedFiles, appliedPaths) : submittedFiles;
  const priorStatus = rejection ? "上次验收未通过"
    : checks.some(c => c.exitCode !== 0) ? "上次检查未通过"
    : reviewStarted(round) ? "上次验收未完成" : "上次实施未完成";
  const status = hasChildRetry ? priorStatus + " · 已重试"
    : historical || round.closure?.status === "blocked" || round.closure?.status === "complete" ? displayStatus.label
    : interrupted ? (reviewStarted(round) ? "验收" : "实施") + (settled ? "中断已确认" : "中断")
    : ready ? "独立验收通过"
    : rejection ? "独立验收 · 未通过" : activity && !displayStatus.isDispatchedTerminalFailure && !displayStatus.isDispatchedSucceeded
      ? activity : displayStatus.label;
  const stage = ["applying", "applied", "apply_conflict", "verified"].includes(round.state) ? 3
    : displayStatus.isDispatchedSucceeded || reviewStarted(round) || ["verifying", "submitted"].includes(round.state) ? 2 : 1;
  const lastStage = round.applyHistory || ["applying", "applied", "apply_conflict"].includes(round.state)
    ? adoptionStatusText(round) : ready ? "待采纳" : "采纳";
  const closeWouldDiscard = round.state !== "applied";
  const confirmClosure = () => {
    if (historical || !onClose || readOnly || busy || !isOwner) return;
    const message = round.state === "apply_conflict" ? "已写入的文件不会自动撤回，剩余改动将不再采纳。确认结束本轮？"
      : settled ? "收尾将放弃本轮改动，之后可以重新开始。确认收尾？"
      : round.state === "unknown" ? "执行结果还未核实。收尾后将不能再采纳这次修改，确认结束本轮？"
      : "收尾后将不能再采纳这次修改。确认放弃本轮改动并保存摘要？";
    if (!closeWouldDiscard || window.confirm(message)) void onClose(round);
  };
  const title = <strong className="flow-title">
    {planTitle || "开发轮次"}{round.parentRoundId ? " · 修正" : ""}
    <span className="proof-version-num"> · v{round.version}</span>
  </strong>;
  const reviewResult = <>
    {rejection && <div className="round-rejection">
      {rejection.reason && <p>{rejection.reason}</p>}
      {rejection.id && onReviewMessage
        ? <button type="button" className="inspector-link-btn" onClick={() => onReviewMessage(rejection.id!)}>查看验收原文</button>
        : !rejection.reason && <span>未找到本轮验收原文。</span>}
    </div>}
    {checks.length > 0 && <div className="round-check-summary">{checkSummary(checks)}</div>}
    {missingScript && <div className="round-rejection"><p>
      副本缺少 <code>{missingScript}</code>。请在「审查改动」中提交返修，把脚本加入参考文件。
    </p></div>}
  </>;

  return (
    <article
      className={`plan-card flow-focus round-result${showResult ? " change-result" : ""}${pending ? " awaiting-decision" : ""}`}
      data-testid="development-round-card"
      aria-label={planTitle || "开发轮次"}
    >
      <div className="round-decision">
        <div className="round-heading">
          <div className="round-outcome" role={isFailed || signalKind === "unknown" ? "alert" : "status"}>
            <span className={`signal ${signalKind === "ok" ? "signal-ok" : signalKind === "fail" ? "signal-danger" : signalKind === "unknown" ? "signal-warn" : ""}`}>
              <span aria-hidden="true" className={signalKind === "ok" ? "sig-ok" : signalKind === "running" ? "sig-running"
                : signalKind === "fail" ? "sig-fail" : signalKind === "unknown" ? "sig-unknown" : "sig-queued"} />
              {status}
            </span>
            {ready && <span>尚未写入项目</span>}
            {!historical && !reverted && !partial && round.state === "applied" && <span>独立验收通过</span>}
            {!historical && !reverted && round.state === "verified" && !written &&
              round.closure?.status === "complete" && <span>未采纳</span>}
            {!historical && !reverted && round.state === "apply_conflict" && !written && <span>尚未写入项目</span>}
            {round.supersededByPlanId && <span>原版本未写入项目，请查看返修方案</span>}
            {!historical && round.writePermission && !activity && <span>仅在批准范围内修改副本</span>}
            {interrupted && !(settled && round.closure?.status === "blocked") ? <span>
              {settled ? "收尾后可开启新一轮" : cleared ? "进程已停止，执行结果未知" :
                checked === interrupted.id && !queueBusy ? "尚无法确认进程已停止，请稍后再核对" :
                "请先核对进程是否已停止"}
            </span> : !interrupted && !historical && round.state === "unknown" && round.closure?.status !== "complete" &&
              <span>请先核对运行记录</span>}
            {!historical && round.state === "failed" && status === "独立验收未完成" &&
              <span>请检查审核成员连接或运行记录</span>}
          </div>
          {!showResult && title}
        </div>
        <div className="button-row btn-row round-actions">
          {canRecover && !settled && (!cleared ?
            <button type="button" className="btn btn-primary" disabled={busy || queueBusy}
              onClick={async () => { await onRecoverQueueJob(interrupted.id); setChecked(interrupted.id); }}>
              {checked === interrupted.id ? "再次核对" : "核对中断"}
            </button> : confirmId !== interrupted.id ?
            <button type="button" className="btn btn-primary" disabled={busy || queueBusy}
              onClick={() => setConfirmId(interrupted.id)}>确认中断</button> :
            <>
              <span>不会重试本轮。</span>
              <button type="button" className="btn btn-primary" disabled={busy || queueBusy}
                onClick={() => { setConfirmId(undefined); void onAcknowledgeQueueJob(interrupted.id); }}>允许后续执行</button>
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmId(undefined)}>取消</button>
            </>)}
          {settled && onClose && isOwner && !readOnly && !round.closure?.operationId && round.state === "unknown" &&
            <button type="button" className="btn btn-soft" disabled={busy || queueBusy}
              onClick={confirmClosure}>放弃本轮并收尾</button>}
          {!historical && round.jobId && onCancelJob && isOwner && !readOnly &&
            (round.state === "dispatched" || round.state === "running") &&
            ["queued", "starting", "running"].includes(displayStatus.effectiveJobState ?? "") && (
              <button type="button" className="btn btn-ghost"
                onClick={() => { if (window.confirm("停止这次实施？已产生的改动将留在副本中。")) void onCancelJob(round.jobId!); }}>
                停止实施
              </button>
            )}
          {!historical && round.state === "frozen" && (
            <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner} onClick={() => void onDispatch(round)}>
              开始实施
            </button>
          )}
          {!historical && (round.state === "submitted" || displayStatus.isDispatchedSucceeded) && (
            <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner} onClick={() => void onVerify(round)}>
              开始独立验收
            </button>
          )}
          {!hasChildRetry && round.supersededByPlanId && isOwner && (
            <button type="button" className="btn btn-soft" disabled={busy} onClick={() => void onApply(round)}>
              查看原审查
            </button>
          )}
          {!historical && round.applyHistory?.status !== "reverted" &&
            (round.state === "verified" || round.state === "apply_conflict" || (round.state === "failed" && round.submission)) &&
            round.closure?.status !== "complete" && (
            <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner} onClick={() => void onApply(round)}>
              审查改动
            </button>
          )}
          {round.state === "failed" && !historical && !round.closure?.operationId && round.closure?.status !== "complete" && (
            <button type="button" className={round.submission ? "btn btn-soft" : "btn btn-primary"}
              disabled={readOnly || busy || !isOwner} onClick={() => void onRetry(round)}>
              修正并重验
            </button>
          )}
          {!historical && !reverted && round.applyHistory && <RollbackAction kind="round" id={round.id} history={round.applyHistory}
            disabled={readOnly || busy || !isOwner} onRollback={onRollback} />}
          {!historical && onRecoverClosure && round.closure?.operationId && round.closure.status !== "complete" && (
            <button type="button" className="btn btn-ghost" disabled={readOnly || busy || !isOwner} onClick={() => void onRecoverClosure(round)}>
              恢复收尾
            </button>
          )}
        </div>
        {showResult && (resultFiles.length ? <ChangeSummary files={resultFiles}
          label={reverted ? "回退前改动" : partial ? "写入记录" : written ? "已写入" : "提交"} />
          : round.submission && <span>没有提交文件</span>)}
      </div>

      {!historical && reviewResult}

      {!historical && !reverted && conflicts.length > 0 && (
        <div className="round-conflicts" role="alert">
          <strong>{conflicts.length} 个文件冲突</strong>
          <code title={conflicts[0].path}>{conflicts[0].path}</code>
        </div>
      )}

      <ClosureNotice closure={round.closure} />

      <details className="sub-fold round-log">
        <summary>{ready ? "验收记录" : "查看记录"}</summary>
        {showResult && <div className="round-record">{title}</div>}
        {conflicts.length > 0 && <ul>{conflicts.map(c =>
          <li key={c.path}>回写冲突：<code>{c.path}</code> · {c.reason}</li>)}</ul>}
        {written && <p>{reverted ? "已回退" : "写入记录"}：{appliedPaths.join("、")}</p>}
        {showTechnicalDetails && round.summaryPath && <p>总结 {round.summaryPath}</p>}
        {historical && reviewResult}
        <ol className="round-path" aria-label="执行阶段" data-testid="run-vs-verdict">
          <li>方案 v{round.planVersion ?? round.version}</li>
          <li aria-current={stage === 1 ? "step" : undefined} title={displayStatus.implementationLabel}>实施</li>
          <li aria-current={stage === 2 ? "step" : undefined} title={reviewVerdictText(round, displayStatus)}>独立验收</li>
          <li aria-current={stage === 3 ? "step" : undefined} data-testid="closure-status">{lastStage}
            {(stage === 3 || round.closure?.status !== "pending") && round.closure && " · " + developmentClosureLabel(round.closure)}
          </li>
        </ol>
        {round.submission && <>
          <p>{files.map(file => file.path).join("、") || "没有提交文件"}</p>
          {checks.length ? <ul>{checks.map(check =>
            <li key={check.id}><code>{commandLabel(check)}</code> · {check.exitCode === 0 ? "通过" : "未通过"}</li>
          )}</ul> : <p>未执行自动化检查</p>}
        </>}
        {round.failureReason && !rejection && <p>失败原因：{round.state === "unknown"
          ? (reviewStarted(round) ? "独立验收中断，没有收到可核实的结论。" : "实施中断，没有收到可核实的提交。")
          : reviewFailureText(round.failureReason)}</p>}
        {showTechnicalDetails && (
          <details className="sub-fold">
            <summary>
              技术详情（提交文件、检查 {checks.length} 项与指纹）
            </summary>
            <div className="meta" style={{ marginTop: "6px" }}>
              轮次 {round.id} · 方案 v{round.planVersion ?? round.version} · rev {round.revision}
              {round.parentRoundId ? ` · 父轮次 ${round.parentRoundId}` : ""}
              {round.jobId ? ` · 队列 ${round.jobId}` : ""}
              {round.closure?.stage ? ` · 收尾阶段 ${round.closure.stage}` : ""}
              {round.closure?.summaryVersion ? ` · 摘要 v${round.closure.summaryVersion}` : ""}
            </div>
            <div className="meta">
              任务 {round.taskId} · 候选 {round.candidateId} · Manifest {round.manifestHash}
            </div>
            {round.state === "unknown" && round.failureReason && <div className="meta">{round.failureReason}</div>}
            {round.submission && (
              <div className="meta">
                候选提交：{round.submission.files.map((p) => `${p.path} (${p.operation})`).join(", ") || "无变更"}
              </div>
            )}
            {checks.length > 0 && (
              <div className="meta">
                独立检查：
                {checks
                  .map((chk) => `${chk.id} exit=${chk.exitCode} (${chk.exitCode === 0 ? "通过" : "失败"})`)
                  .join("；")}
              </div>
            )}
          </details>
        )}
        <div className="button-row btn-row round-log-actions">
          {!hasChildRetry && round.candidateId && onFetchCandidateDiff && (
            <button
              type="button"
              className="btn btn-soft"
              onClick={() => void toggleDiffPreview()}
            >
              {diffOpen ? "收起改动预览" : "查看改动预览"}
            </button>
          )}
          {!settled && !historical && onClose && ["applied", "failed", "unknown", "verified", "apply_conflict"].includes(round.state) &&
            round.closure?.status !== "complete" && !round.closure?.operationId && (
              <button type="button" className={`btn btn-ghost${closeWouldDiscard ? " round-discard" : ""}`}
                disabled={readOnly || busy || !isOwner} onClick={confirmClosure}>
                {closeWouldDiscard ? "放弃本轮并收尾" : "收尾并保存摘要"}
              </button>
            )}
        </div>
        {!hasChildRetry && diffOpen && (
          <section
            className="diff-preview-panel"
            data-testid="candidate-diff-preview"
            aria-label="候选改动预览"
          >
            <div className="diff-preview-head">
              <div className="diff-preview-summary">
                <strong>改动预览</strong>
                {diffData && (
                  <>
                    <span className="tag ok">+ 新增 {diffData.summary.added}</span>
                    <span className="tag info">~ 修改 {diffData.summary.modified}</span>
                    <span className="tag err">- 删除 {diffData.summary.deleted}</span>
                    {diffData.truncated && <span className="tag warn">内容已截断</span>}
                  </>
                )}
              </div>
              <button
                type="button"
                className="message-code-btn"
                disabled={diffLoading}
                onClick={() => void loadDiffPreview()}
              >
                {diffLoading ? "刷新中…" : "刷新"}
              </button>
            </div>
            {diffLoading && !diffData && <div className="meta">正在加载改动预览…</div>}
            {diffError && (
              <div className="error" role="alert">
                改动预览加载失败：{diffError}
              </div>
            )}
            {!diffLoading && !diffError && diffData && diffData.files.length === 0 && (
              <div className="meta">候选工作区暂无文件改动</div>
            )}
            {diffData && diffData.files.length > 0 && (
              <div className="diff-file-list">
                {diffData.files.map((file) => {
                  const badge = statusBadge(file.status);
                  return (
                    <div key={file.path} className="diff-file-item">
                      <div className="diff-file-head">
                        <span className={`tag ${badge.tone}`}>{badge.label}</span>
                        <span className="diff-file-path mono">{file.path}</span>
                        {file.binary && <span className="tag muted">二进制文件</span>}
                        {file.truncated && <span className="tag warn">已截断</span>}
                      </div>
                      {file.unavailableReason ? <div className="meta">{file.unavailableReason}</div> : file.binary ? (
                        <div className="meta">二进制文件，已跳过文本内容预览。</div>
                      ) : file.diff ? (
                        <CodeBlock code={file.diff} language="diff" />
                      ) : (
                        <div className="meta">（无文本差异内容）</div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </details>
    </article>
  );
}
