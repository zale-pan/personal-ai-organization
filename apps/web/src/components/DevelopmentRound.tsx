import { useEffect, useRef, useState } from "react";
import { CodeBlock } from "./MessageBody.tsx";

export interface CandidateDiffFilePreview {
  path: string;
  status: "added" | "modified" | "deleted";
  binary: boolean;
  truncated: boolean;
  diff: string;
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
  jobId: string | null;
  jobState?: string | null;
  agentRequestId: string | null;
  reviewJobId: string | null;
  reviewSessionId: string | null;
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
      return "待下发实施";
    case "dispatched":
    case "running":
      return "实施中";
    case "submitted":
      return "已提交 · 待独立验收";
    case "verifying":
      return "独立验收中";
    case "verified":
      return "验收通过 · 待确认回写";
    case "failed":
      return "验收失败 · 需开启修正轮";
    case "applying":
      return "正在回写主工作区";
    case "apply_conflict":
      return "回写冲突 · 已拒绝覆盖";
    case "applied":
      return "已回写采用";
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

export function resolveDevRoundDisplayStatus(
  round: DevelopmentRoundSummary,
  queueJobs?: Array<{ id: string; state: string }>,
): DevRoundDisplayStatus {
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
        label: "实施已中断",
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
    label: developmentStateLabel(round.state),
    implementationLabel: implementationStatusText(round),
    isActivelyRunning,
    isDispatchedSucceeded: false,
    isDispatchedTerminalFailure: false,
    effectiveJobState,
  };
}

function implementationStatusText(round: DevelopmentRoundSummary): string {
  switch (round.state) {
    case "frozen":
      return round.jobId ? "已排队 · 待启动" : "未启动";
    case "dispatched":
    case "running":
      return "实施中";
    case "submitted":
    case "verifying":
    case "verified":
    case "failed":
    case "applying":
    case "apply_conflict":
    case "applied":
      return "实施已提交";
    case "unknown":
      return "状态未知";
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
      return "验收未通过";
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
  switch (round.state) {
    case "applied":
      return "已回写采用";
    case "apply_conflict":
      return "回写冲突（未覆盖）";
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
  round,
  queueJobs,
  viewer,
  readOnly,
  busy,
  showTechnicalDetails = false,
  hasChildRetry,
  onDispatch,
  onVerify,
  onRetry,
  onApply,
  onClose,
  onRecoverClosure,
  onFetchCandidateDiff,
}: {
  round: DevelopmentRoundSummary;
  queueJobs?: Array<{ id: string; state: string }>;
  viewer: string;
  readOnly: boolean;
  busy: boolean;
  showTechnicalDetails?: boolean;
  hasChildRetry: boolean;
  onDispatch: (round: DevelopmentRoundSummary) => Promise<void>;
  onVerify: (round: DevelopmentRoundSummary) => Promise<void>;
  onRetry: (round: DevelopmentRoundSummary) => Promise<void>;
  onApply: (round: DevelopmentRoundSummary) => Promise<void>;
  onClose?: (round: DevelopmentRoundSummary) => Promise<void>;
  onRecoverClosure?: (round: DevelopmentRoundSummary) => Promise<void>;
  onFetchCandidateDiff?: (candidateId: string) => Promise<CandidateDiffPreviewData>;
}) {
  const isOwner = viewer === "owner";
  const checks = round.checks ?? [];
  const conflicts = round.conflicts ?? [];
  const appliedPaths = round.appliedPaths ?? [];
  const conflictText = conflicts.map((c) => `${c.path} (${c.reason})`).join(", ");

  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffData, setDiffData] = useState<CandidateDiffPreviewData | null>(null);
  const [diffError, setDiffError] = useState("");
  const diffSeqRef = useRef(0);

  useEffect(() => {
    diffSeqRef.current += 1;
    setDiffOpen(false);
    setDiffLoading(false);
    setDiffData(null);
    setDiffError("");
  }, [round.candidateId]);

  const loadDiffPreview = async () => {
    if (!round.candidateId || !onFetchCandidateDiff) return;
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

  const isFailed =
    round.state === "failed" ||
    round.state === "apply_conflict" ||
    displayStatus.isDispatchedTerminalFailure;

  const isSuccess =
    round.state === "verified" ||
    round.state === "applied" ||
    displayStatus.isDispatchedSucceeded;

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

  const implStampClass =
    round.state === "frozen"
      ? "stamp stamp-disabled"
      : displayStatus.isDispatchedTerminalFailure || round.state === "unknown"
        ? "stamp stamp-rejected"
        : "stamp stamp-build";

  const reviewStampClass =
    round.state === "failed"
      ? "stamp stamp-rejected"
      : round.state === "submitted" || round.state === "verifying" || displayStatus.isDispatchedSucceeded
        ? "stamp stamp-review"
        : round.state === "verified" ||
            round.state === "applying" ||
            round.state === "apply_conflict" ||
            round.state === "applied"
          ? "stamp stamp-build"
          : "stamp stamp-disabled";

  const adoptStampClass =
    round.state === "applied"
      ? "stamp stamp-adopted"
      : round.state === "apply_conflict"
        ? "stamp stamp-rejected"
        : round.state === "verified"
          ? "stamp stamp-review"
          : round.state === "applying"
            ? "stamp stamp-build"
            : "stamp stamp-disabled";

  const toneClass = isFailed
    ? "tone-err"
    : round.state === "verified" || round.state === "applied"
      ? "tone-ok"
      : round.state === "unknown"
        ? "tone-warn"
        : "";

  return (
    <article
      className={`plan-card flow-focus proof-track-wrap ${toneClass}`}
      data-testid="development-round-card"
      aria-label={`开发轮次 ${round.id}`}
    >
      <span className="crop-mark" aria-hidden="true" />
      <div className="plan-card-header flow-head">
        <div>
          <strong className="flow-title">
            {round.parentRoundId ? "修正轮次" : "开发轮次"}
            <span className="proof-version-num" aria-hidden="true">
              {" "}· v{round.version}
            </span>
          </strong>
          <div className="flow-sub">
            写权限：{round.writePermission ? "候选区允许路径可写" : "已关闭（仅只读）"}
          </div>
        </div>
        <span
          className={`signal ${signalKind === "ok" ? "signal-ok" : signalKind === "fail" ? "signal-danger" : signalKind === "unknown" ? "signal-warn" : ""}`}
        >
          <span
            className={
              signalKind === "ok"
                ? "sig-ok"
                : signalKind === "running"
                  ? "sig-running"
                  : signalKind === "fail"
                    ? "sig-fail"
                    : signalKind === "unknown"
                      ? "sig-unknown"
                      : "sig-queued"
            }
            aria-hidden="true"
          />
          <span>
            {signalKind === "ok" ? `✓ ${displayStatus.label}` : displayStatus.label}
          </span>
        </span>
      </div>

      <div className="proof-timeline" data-testid="run-vs-verdict">
        <div className="proof-node">
          <span className="stamp stamp-plan">起草</span>
          <span className="proof-cap">方案 v{round.planVersion ?? round.version}</span>
        </div>
        <div className="proof-node">
          <span className={implStampClass}>实施</span>
          <span className="proof-cap">{displayStatus.implementationLabel}</span>
        </div>
        <div className="proof-node">
          <span className={reviewStampClass}>待验收</span>
          <span className="proof-cap">{reviewVerdictText(round, displayStatus)}</span>
        </div>
        <div className="proof-node" data-testid="closure-status">
          <span className={adoptStampClass}>{round.state === "applied" ? "已采纳" : "采纳"}</span>
          <span className="proof-cap">
            {adoptionStatusText(round)} · {developmentClosureLabel(round.closure)}
          </span>
        </div>
      </div>

      {round.failureReason && (
        <div className="error" role="alert">
          失败原因：{round.failureReason}
        </div>
      )}

      {(round.state === "apply_conflict" || conflicts.length > 0) && (
        <div className="error" role="alert">
          <div>回写冲突：{conflictText || "检测到目标工作区冲突"}</div>
          <div className="meta">
            已写范围：{appliedPaths.length > 0 ? appliedPaths.join(", ") : "无（未覆盖冲突文件）"}
          </div>
        </div>
      )}

      {round.state === "applied" && (
        <div className="status-box" role="status">
          已回写主工作区：{appliedPaths.join(", ") || "无文件"}
          {round.summaryPath ? ` · 总结 ${round.summaryPath}` : ""}
        </div>
      )}

      {round.state === "unknown" && (
        <div className="status-box warn" role="alert">
          异常恢复提示：{round.failureReason ?? "运行中断状态未知，需显式开启修正轮或处理，不会自动重放。"}
        </div>
      )}

      {round.closure?.lastError && (
        <div className="error" role="alert">
          收尾错误（{round.closure.lastError.code}）：{round.closure.lastError.message}
        </div>
      )}

      {round.closure && round.closure.blockedResources.length > 0 && (
        <div className="status-box" role="status">
          收尾阻断资源：
          {round.closure.blockedResources
            .map((b) => `${b.path} (${b.reason} / ${b.consumerId})`)
            .join("；")}
        </div>
      )}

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

      {diffOpen && (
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
                    {file.binary ? (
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

      <div className="button-row btn-row">
        {round.state === "frozen" && (
          <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner} onClick={() => void onDispatch(round)}>
            下发实施
          </button>
        )}
        {round.state === "submitted" && (
          <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner} onClick={() => void onVerify(round)}>
            执行独立验收
          </button>
        )}
        {(round.state === "failed" || round.state === "unknown") && !hasChildRetry && (
          <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner} onClick={() => void onRetry(round)}>
            开启修正轮
          </button>
        )}
        {(round.state === "verified" || round.state === "apply_conflict") && (
          <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner} onClick={() => void onApply(round)}>
            {round.state === "apply_conflict" ? "重新确认回写" : "确认回写"}
          </button>
        )}
        {round.candidateId && onFetchCandidateDiff && (
          <button
            type="button"
            className="btn btn-soft"
            onClick={() => void toggleDiffPreview()}
          >
            {diffOpen ? "收起改动预览" : "查看改动预览"}
          </button>
        )}
        {onClose &&
          ["applied", "failed", "unknown", "verified", "apply_conflict"].includes(round.state) &&
          round.closure?.status !== "complete" && (
            <button type="button" className="btn btn-ghost" disabled={readOnly || busy || !isOwner} onClick={() => void onClose(round)}>
              收尾关轮
            </button>
          )}
        {onRecoverClosure && round.closure?.operationId && round.closure.status !== "complete" && (
          <button type="button" className="btn btn-ghost" disabled={readOnly || busy || !isOwner} onClick={() => void onRecoverClosure(round)}>
            恢复收尾
          </button>
        )}
      </div>
    </article>
  );
}
