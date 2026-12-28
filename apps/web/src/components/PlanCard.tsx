import { useState, type ReactNode } from "react";
import { MessageBody } from "./MessageBody.tsx";
import { groupCriteria } from "./reviewCriteria.ts";
import { planReviewDetails } from "./reviewMessage.ts";
import { reviewExcerpt } from "./PlanReviewReply.tsx";
import { planAccessIssue, type PlanReadiness } from "../features/workbench/ExecutionPreview.tsx";
import { PlanSupervision, samePlan, type PlanSession } from "../features/delegation/PlanSupervision.tsx";

export interface PlanPathItem {
  path: string;
  operation: "add" | "modify" | "delete";
}

export interface PlanInputItem {
  path: string;
  hash: string;
}

export interface PlanAcceptanceItem {
  id: string;
  assertion: string;
}

export interface PlanSummary {
  id: string;
  planId: string;
  projectId: string;
  version: number;
  revision: number;
  taskId: string;
  roundId: string;
  candidateId: string;
  title: string;
  body: string;
  paths: PlanPathItem[];
  inputs: PlanInputItem[];
  acceptance: PlanAcceptanceItem[];
  budget: {
    maxTurns: number;
    timeoutMs: number;
    totalTimeMs: number;
  };
  visibility: string[];
  state: "draft" | "review_pending" | "awaiting_user" | "approved" | "rejected";
  fingerprint: string;
  configRevision: number | null;
  reviewRequestId: string | null;
  reviewDiscussionId: string | null;
  reviewResultMessageId: string | null;
  reviewBrief?: string;
  sourceMessageId?: string | null;
  decision: "approve" | "reject" | null;
  decisionReason: string | null;
  decisionRequestId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function planStateLabel(state: PlanSummary["state"]): string {
  switch (state) {
    case "draft":
      return "方案草稿";
    case "review_pending":
      return "独立审核中";
    case "awaiting_user":
      return "审核结束 · 待你批准";
    case "approved":
      return "方案已批准";
    case "rejected":
      return "方案已驳回";
    default:
      return `未知状态（${String(state)}）`;
  }
}

export function PlanCard({
  plan,
  pairLabel, onConfigurePair, superseded, readiness, session,
  viewer,
  viewerDisplayName,
  readOnly,
  busy: workspaceBusy,
  showTechnicalDetails = false,
  hasDevelopmentRound = false,
  reviewShownInChat = false,
  reviewHold,
  onReview,
  onDecide,
  onFreezeAndDispatch,
}: {
  plan: PlanSummary;
  pairLabel?: ReactNode;
  readiness: PlanReadiness;
  session?: PlanSession;
  onConfigurePair?: (opener: HTMLElement) => void;
  superseded?: boolean;
  viewer: string;
  viewerDisplayName?: string;
  readOnly: boolean;
  busy: boolean;
  showTechnicalDetails?: boolean;
  hasDevelopmentRound?: boolean;
  reviewShownInChat?: boolean;
  reviewHold?: string;
  onReview: (plan: PlanSummary) => Promise<void>;
  onDecide: (plan: PlanSummary, decision: "approve" | "reject", reason?: string) => Promise<void>;
  onFreezeAndDispatch?: (plan: PlanSummary) => Promise<void>;
}) {
  const [discarding, setDiscarding] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const busy = workspaceBusy || submitting;
  const isOwner = viewer === "owner";
  const accessIssue = planAccessIssue(plan.visibility, readiness);
  const { manual: criteria, commands } = groupCriteria(plan.acceptance);
  const approvedRound = plan.state === "approved" && hasDevelopmentRound;
  const approvedByAssistant = approvedRound && plan.decidedBy === "watch";
  const scope = <>{plan.paths.length} 个文件{criteria.length > 0 && " · " + criteria.length + " 项验收条件"}
    {commands.length > 0 && " · " + commands.length + " 项自动化检查"}</>;
  const unsupported = plan.paths.some(p => p.operation === "delete")
    ? "暂不支持删除文件，请重新整理方案。"
    : criteria.some(c => c.kind === "invalid") || (!commands.length && (!criteria.length || criteria.some(c => c.kind !== "review")))
      ? "请从来源消息重新整理方案，选择独立审查或添加自动化检查。"
      : "";
  const attached = samePlan(session?.watch, plan) && session?.watch &&
    !["stopped","done"].includes(session.watch.status);
  const review = plan.reviewBrief ? planReviewDetails(plan.reviewBrief) : undefined;
  const compactReview = reviewShownInChat && review?.approved && !unsupported && !reviewExcerpt(review.content).expand;
  const managed = attached && session?.watch?.status === "watching";
  const eligible = pairLabel && !unsupported && !commands.length && !hasDevelopmentRound &&
    (plan.state === "review_pending" || plan.state === "awaiting_user");
  const approve = () => {
    if (unsupported || accessIssue) return;
    const commandList = commands.map(c => c.text).join("\n");
    if (commands.length && !window.confirm("允许在本机项目副本中运行以下检查吗？\n\n" + commandList)) return;
    void onDecide(plan, "approve");
  };
  const toneClass =
    plan.state === "awaiting_user"
      ? "tone-warn"
      : plan.state === "approved"
        ? "tone-ok"
        : plan.state === "rejected"
          ? "tone-err"
          : "";

  const stampClass =
    plan.state === "awaiting_user" || plan.state === "review_pending"
      ? "stamp stamp-review"
      : plan.state === "approved"
        ? approvedRound ? "signal" : "stamp stamp-adopted"
        : plan.state === "rejected"
          ? "stamp stamp-rejected"
          : "stamp stamp-plan";

  return (
    <article className={`plan-card flow-focus ${toneClass}`} data-testid="plan-card" aria-label={`方案 ${plan.title}`}>
      <div className="plan-card-header flow-head">
        {(!approvedRound || plan.title.trim() !== plan.body.trim()) && <div>
          <strong className="flow-title">{plan.title}</strong>
          {!approvedRound && <div className="flow-sub">{scope}</div>}
        </div>}
        <span className={stampClass} role={approvedByAssistant ? "status" : undefined}>
          {reviewHold ?? (approvedByAssistant ? "助手已代你批准。" :
            plan.state === "rejected" && !plan.reviewResultMessageId ? "已放弃" : planStateLabel(plan.state))}
        </span>
      </div>

      <MessageBody body={plan.body} />

      <details className="sub-fold" open={!superseded && plan.state === "awaiting_user"}>
        <summary>{approvedRound ? scope : "修改范围与验收条件"}</summary>
        <ul>{plan.paths.map(p => <li key={p.path}>{({add:"新增",delete:"删除",modify:"修改"})[p.operation]} <code>{p.path}</code></li>)}</ul>
        {!!criteria.length && <ol>{criteria.map(c => <li key={c.id}>{c.text}</li>)}</ol>}
        {!!commands.length && <><strong>自动化检查</strong>
          <ul>{commands.map(c => <li key={c.id}><code>{c.text}</code></li>)}</ul>
        </>}
        {!commands.length && !unsupported && <p className="meta">由审核人验收，不运行自动化检查。</p>}
        {showTechnicalDetails && <div className="meta mono">v{plan.version} · {plan.fingerprint}</div>}
      </details>

      {superseded ? <div className="meta">已有更新版本</div> : <>
      {unsupported && plan.state !== "rejected" && !hasDevelopmentRound &&
        <p className="status-box" role="status">{unsupported}</p>}
      {isOwner && accessIssue && !hasDevelopmentRound && plan.state !== "rejected" &&
        <p className="at-warning" role="status">{accessIssue}</p>}
      {plan.state === "draft" && (
        <>
          {pairLabel && <p className="meta">{pairLabel}</p>}
          {isOwner && !readOnly && pairLabel && !accessIssue && readiness.error &&
            <p className="at-warning" role="status">{readiness.error}</p>}
          <div className="button-row btn-row">
            {discarding ? <>
              <button type="button" className="btn btn-danger-soft" disabled={busy || readOnly || !isOwner}
                onClick={() => void onDecide(plan, "reject", "已放弃草稿")}>确认放弃草稿</button>
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setDiscarding(false)}>取消</button>
            </> : <>
              <button type="button" className="btn btn-primary" disabled={readOnly || busy || !isOwner || !!unsupported || readiness.checking}
                data-settings-section={!pairLabel ? "assignments" : undefined}
                onClick={e => pairLabel && readiness.ready && !accessIssue ? void onReview(plan) : onConfigurePair?.(e.currentTarget)}>
                {!pairLabel ? "设置实施人与审核人" : accessIssue ? "检查成员设置" : readiness.checking ? "正在核对成员…" : readiness.ready ? "提交独立审核" : "检查成员设置"}
              </button>
              {isOwner && !readOnly && !accessIssue && readiness.error && <button type="button" className="btn btn-ghost"
                disabled={busy} onClick={readiness.refresh}>重新检查</button>}
              <button type="button" className="btn btn-ghost" disabled={readOnly || busy || !isOwner} onClick={() => setDiscarding(true)}>放弃草稿</button>
            </>}
          </div>
        </>
      )}
      {plan.state === "review_pending" && !reviewHold && (
        <div className="status-box" role="status">
          审核人正在核对方案范围与验收条件。
        </div>
      )}
      {plan.state === "awaiting_user" && (
        <>
          {review && <details className="sub-fold plan-review-opinion" open={!compactReview}>
            <summary>{compactReview ? review.verdict : "审核意见"}</summary>
            <MessageBody body={compactReview ? review.content : review.text} />
          </details>}
          {!unsupported && !managed && <p className="meta">修改完成后由审核人验收，是否采纳由你决定。</p>}
          {!managed && <div className="button-row btn-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={readOnly || busy || !isOwner || !!unsupported || !!accessIssue}
              onClick={approve}
            >
              批准并开始实施
            </button>
            <input
              className="ctrl"
              style={{ maxWidth: "210px" }}
              aria-label={`plan-reject-reason-${plan.planId}`}
              disabled={readOnly || busy || !isOwner}
              value={rejectReason}
              onChange={(event) => setRejectReason(event.target.value)}
              placeholder="驳回原因（可选）"
            />
            <button
              type="button"
              className="btn btn-danger-soft"
              disabled={readOnly || busy || !isOwner}
              onClick={() => void onDecide(plan, "reject", rejectReason)}
            >
              驳回方案
            </button>
          </div>}
          {!isOwner && <div className="meta">当前为角色视角（{viewerDisplayName || viewer}），仅项目拥有者可批准或驳回方案。</div>}
        </>
      )}
      {plan.state === "approved" && (
        <>
          {!hasDevelopmentRound && <div className="status-box" role="status">
            {plan.decidedBy === "watch" && "助手已代你批准。"}
            可以开始实施了。
          </div>}
          {!managed && !hasDevelopmentRound && onFreezeAndDispatch && (
            <div className="button-row btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={readOnly || busy || !isOwner || !!unsupported || !!accessIssue}
                onClick={() => void onFreezeAndDispatch(plan)}
              >
                开始实施
              </button>
            </div>
          )}
        </>
      )}
      {plan.state === "rejected" && plan.decisionReason && plan.reviewResultMessageId && (
        <div className="status-box" role="status">
          驳回原因 · {plan.decisionReason}
        </div>
      )}
      {session && isOwner && !readOnly && !plan.visibility.length && session.binding.projectId === plan.projectId && (eligible || attached) &&
        <PlanSupervision key={plan.fingerprint} plan={plan} session={session} busy={busy}
          setPending={setSubmitting} onSettings={onConfigurePair}/>}
      </>}
    </article>
  );
}
