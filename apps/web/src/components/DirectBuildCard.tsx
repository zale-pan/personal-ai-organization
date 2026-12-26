import { RollbackAction, type ApplyHistory, type RollbackHandler } from "./RollbackAction.tsx";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { roleToneClass } from "../role-tone.ts";
import { ChevronDownIcon, CodeIcon, TrashIcon } from "./Icons.tsx";
import "./DirectBuildCard.css";
import { formatDiscussionError, isBackendConfigError } from "../discussion-status.ts";
import { CodeBlock } from "./MessageBody.tsx";
import type { CandidateDiffPreviewData } from "./DevelopmentRound.tsx";

export interface DirectBuildFileStat {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  unavailableReason?: string;
}

export interface DirectBuildItem {
  supersededByPlanId?: string;
  applyHistory?: ApplyHistory | null;
  id: string;
  projectId: string;
  conversationId: string;
  messageId: string;
  roleId: string;
  roleName: string;
  candidateId: string;
  taskId: string;
  roundId: string;
  jobId: string | null;
  state: "running" | "ready" | "applied" | "discarded" | "failed";
  summaryMessageId: string | null;
  errorMessage: string | null;
  changedFilesCount: number;
  files: DirectBuildFileStat[];
  createdAt: string;
  updatedAt: string;
}

function statusBadgeLabel(status: DirectBuildFileStat["status"]): string {
  if (status === "added") return "新增";
  if (status === "deleted") return "删除";
  return "修改";
}

export function DirectBuildCard({
  build,
  roles,
  readOnly,
  busy,
  onRollback,
  onApply,
  onDiscard,
  onFetchCandidateDiff,
  onOpenMembersSettings,
}: {
  build: DirectBuildItem;
  roles: readonly { id: string }[];
  readOnly: boolean;
  busy: boolean;
  onRollback?: RollbackHandler;
  onApply?: (build: DirectBuildItem) => Promise<void>;
  onDiscard?: (build: DirectBuildItem) => Promise<void>;
  onFetchCandidateDiff?: (candidateId: string) => Promise<CandidateDiffPreviewData>;
  onOpenMembersSettings?: (opener: HTMLElement | null) => void;
}) {
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<CandidateDiffPreviewData | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const member = roles.some(role => role.id === build.roleId)
    ? <span className={`role-identity ${roleToneClass(build.roleId, roles)}`}>{build.roleName}</span>
    : build.roleName;
  const previewId = useId();
  const card = useRef<HTMLElement>(null);
  const reveal = useRef<{ button: HTMLButtonElement; top: number; shifted?: number } | null>(null);
  useLayoutEffect(() => {
    const entry = reveal.current;
    if (!entry || !diffOpen || diffLoading || entry.shifted !== undefined) return;
    const { button, top } = entry;
    const stream = button.closest<HTMLElement>(".stream-scroll");
    // A slow read must not follow the reader to another message or view.
    if (!stream?.clientHeight || !card.current || Math.abs(stream.scrollTop - top) > 1 ||
        document.activeElement !== button || !diffData?.files.length) return;
    const bounds = stream.getBoundingClientRect();
    const toggle = button.getBoundingClientRect();
    if (toggle.bottom <= bounds.top || toggle.top >= bounds.bottom) return;
    // Include the card padding and trailing chat gutter so the newest preview
    // stays at the end of the stream, without a jump button covering the diff.
    const extra = card.current.getBoundingClientRect().bottom - bounds.bottom + 20;
    const shift = Math.min(extra, toggle.top - bounds.top - 8);
    if (shift > 1) {
      stream.scrollTop += shift;
      entry.shifted = stream.scrollTop;
    }
  }, [diffOpen, diffLoading, diffData]);
  const discard = useRef<HTMLButtonElement>(null);
  const cancelDiscard = () => {
    setConfirmDiscard(false);
    discard.current?.focus();
  };

  if (build.supersededByPlanId) {
    return <div className="direct-build-strip" data-testid="direct-build-card">
      <span className="direct-build-strip-text">{member} · 快速修改已转返修，原版本未写入项目</span>
      {onApply && !readOnly && <button type="button" className="btn btn-soft" disabled={busy}
        onClick={() => void onApply(build)}>查看原审查</button>}
    </div>;
  }

  if (build.state === "discarded" || (build.state === "ready" && build.changedFilesCount === 0)) {
    return null;
  }

  if (build.state === "running") {
    return (
      <div
        className="direct-build-strip direct-build-running"
        data-testid="direct-build-card"
        role="status"
        aria-live="polite"
      >
        <span className="sig-running" aria-hidden="true" />
        <span className="direct-build-strip-text">快速修改 · {member} 正在处理…</span>
      </div>
    );
  }

  if (build.applyHistory && build.applyHistory.status !== "available") {
    return <div className="direct-build-strip" data-testid="direct-build-card">
      {build.applyHistory.status === "partial" && <span>快速修改仅写入部分文件</span>}
      <RollbackAction kind="direct" id={build.id} history={build.applyHistory}
        disabled={readOnly || busy} onRollback={onRollback} />
    </div>;
  }

  if (build.state === "applied") {
    return (
      <div
        className="direct-build-strip direct-build-applied"
        data-testid="direct-build-card"
        role="status"
      >
        <span className="signal signal-ok">
          <span className="sig-ok" aria-hidden="true" />
          <span className="direct-build-applied-text">
            ✓ 已应用改动到项目（{build.changedFilesCount} 个文件）
          </span>
        </span>
        {build.applyHistory && <RollbackAction kind="direct" id={build.id} history={build.applyHistory}
          disabled={readOnly || busy} onRollback={onRollback} />}
      </div>
    );
  }

  if (build.state === "failed") {
    const friendlyError = formatDiscussionError(build.errorMessage);
    const handleDismiss = async () => {
      if (!onDiscard || actionBusy) return;
      setActionBusy(true);
      try {
        await onDiscard(build);
      } finally {
        setActionBusy(false);
      }
    };
    return (
      <div
        className="disc-inline-strip tone-err direct-build-failed"
        data-testid="direct-build-card"
        role="status"
      >
        <div className="disc-inline-main">
          <span className="sig-fail" aria-hidden="true" />
          <span className="disc-inline-badge err">快速修改失败</span>
          <span className="disc-inline-who">{member}</span>
          <span className="disc-inline-sep" aria-hidden="true">·</span>
          <span className="disc-inline-msg">{friendlyError}</span>
        </div>
        {(onOpenMembersSettings && isBackendConfigError(build.errorMessage || friendlyError)) ||
        (onDiscard && !readOnly) ? (
          <div className="disc-inline-actions">
            {onOpenMembersSettings && isBackendConfigError(build.errorMessage || friendlyError) && (
              <button
                type="button"
                className="disc-inline-btn primary"
                onClick={(e) => onOpenMembersSettings(e.currentTarget)}
              >
                去配置
              </button>
            )}
            {onDiscard && !readOnly && (
              <button
                type="button"
                className="disc-inline-btn"
                disabled={busy || actionBusy}
                onClick={() => void handleDismiss()}
              >
                关闭
              </button>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  const toggleDiff = async (button: HTMLButtonElement) => {
    const nextOpen = !diffOpen;
    const stream = button.closest<HTMLElement>(".stream-scroll");
    const previous = reveal.current;
    if (!nextOpen && stream && previous?.shifted !== undefined && Math.abs(stream.scrollTop - previous.shifted) <= 1) {
      stream.scrollTop = previous.top;
    }
    reveal.current = nextOpen && stream ? { button, top: stream.scrollTop } : null;
    setDiffOpen(nextOpen);
    if (nextOpen && !diffData && !diffLoading && onFetchCandidateDiff) {
      setDiffLoading(true);
      setDiffError(null);
      try {
        const preview = await onFetchCandidateDiff(build.candidateId);
        setDiffData(preview);
      } catch (err) {
        setDiffError(err instanceof Error ? err.message : "无法加载预览");
      } finally {
        setDiffLoading(false);
      }
    }
  };

  const handleApply = async () => {
    if (!onApply || actionBusy) return;
    setActionBusy(true);
    try {
      await onApply(build);
    } finally {
      setActionBusy(false);
    }
  };

  const handleDiscard = async () => {
    if (!onDiscard || actionBusy) return;
    setActionBusy(true);
    try {
      await onDiscard(build);
      setConfirmDiscard(false);
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <section
      ref={card}
      className="direct-build-card"
      data-testid="direct-build-card"
      aria-label={`${build.roleName} 快速修改完成`}
    >
      <header className="direct-build-head">
        <div className="direct-build-title-row">
          <span className="direct-build-title"><CodeIcon size={17} /><span>{member} 修改了 {build.changedFilesCount} 个文件</span></span>
          <span className="at-warning">未经独立验收</span>
        </div>
        <div className="direct-build-actions">
          {onDiscard && !readOnly && (
            <button ref={discard} type="button" className="btn btn-ghost direct-build-btn direct-discard"
              aria-label="放弃" title="放弃这次修改"
              disabled={busy || actionBusy} aria-expanded={confirmDiscard}
              onClick={() => setConfirmDiscard(!confirmDiscard)}>
              <TrashIcon size={15} />
            </button>
          )}
          {onFetchCandidateDiff && build.changedFilesCount > 0 && (
            <button
              type="button"
              className="btn btn-ghost direct-build-btn direct-preview-toggle"
              title={diffOpen ? "收起对话中的差异预览" : "在对话中快速预览差异"}
              aria-expanded={diffOpen}
              aria-controls={diffOpen ? previewId : undefined}
              onClick={event => void toggleDiff(event.currentTarget)}
            >
              <ChevronDownIcon size={14} />{diffOpen ? "收起预览" : "展开预览"}
            </button>
          )}
          {onApply && !readOnly && (
            <button
              type="button"
              className="btn btn-primary direct-build-btn"
              title="打开完整审查，查看文件并决定是否采纳"
              disabled={busy || actionBusy || confirmDiscard}
              onClick={() => void handleApply()}
            >
              审查改动
            </button>
          )}
        </div>
      </header>

      {confirmDiscard && onDiscard && !readOnly && (
        <div className="direct-discard-confirm" role="group" aria-label="放弃这次修改"
          onKeyDown={e => {
            if (e.key === "Escape" && !actionBusy) { e.stopPropagation(); cancelDiscard(); }
          }}>
          <span>放弃这次修改？项目文件保持不变。</span>
          <button type="button" autoFocus className="btn btn-soft" disabled={actionBusy} onClick={cancelDiscard}>取消</button>
          <button type="button" className="btn btn-danger-soft" disabled={busy || actionBusy}
            onClick={() => void handleDiscard()}>{actionBusy ? "放弃中…" : "确认放弃"}</button>
        </div>
      )}

      {(!onFetchCandidateDiff || (diffOpen && diffError)) && build.files.length > 0 && (
        <ul className="direct-build-files">
          {build.files.map((file) => (
            <li key={file.path} className="direct-build-file-row">
              <span className={`direct-build-file-status status-${file.status}`}>
                {statusBadgeLabel(file.status)}
              </span>
              <span className="direct-build-file-path mono">{file.path}</span>
              <span className="direct-build-file-stats mono">
                {file.unavailableReason ? <span title={file.unavailableReason}>无法核对</span> : <>
                  <span className="diff-stat-add">+{file.additions}</span>{" "}
                  <span className="diff-stat-del">-{file.deletions}</span>
                </>}
              </span>
            </li>
          ))}
        </ul>
      )}

      {diffOpen && (
        <div id={previewId} className="direct-build-diff-panel" aria-busy={diffLoading}>
          {diffLoading && <div className="meta">正在加载预览…</div>}
          {diffError && <div className="error" role="alert">{diffError}</div>}
          {!diffLoading && !diffError && diffData && (
            diffData.files.length === 0 ? (
              <div className="meta">候选区与当前工作区无差异</div>
            ) : (
              <div className="direct-build-diff-list">
                {diffData.files.map((file) => (
                  <div key={file.path} className="direct-build-diff-file">
                    <div className="direct-build-diff-file-head mono">
                      <span>{file.path}</span>
                      <span className="meta">
                        {statusBadgeLabel(file.status)}
                        {file.binary ? " · 二进制文件" : ""}
                        {file.truncated ? " · 已截断" : ""}
                      </span>
                    </div>
                    {file.unavailableReason && <p className="meta">{file.unavailableReason}</p>}
                    {!file.binary && file.diff && (
                      <CodeBlock language="diff" code={file.diff} />
                    )}
                  </div>
                ))}
              </div>
            )
          )}
        </div>
      )}
    </section>
  );
}
