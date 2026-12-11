import { useState } from "react";
import { MessageBody } from "./MessageBody.tsx";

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
      return "草稿（未独立审核）";
    case "review_pending":
      return "独立审核中";
    case "awaiting_user":
      return "审核通过 · 待你决策";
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
  viewer,
  viewerDisplayName,
  readOnly,
  busy,
  showTechnicalDetails = false,
  hasDevelopmentRound = false,
  onReview,
  onDecide,
  onFreezeAndDispatch,
}: {
  plan: PlanSummary;
  viewer: string;
  viewerDisplayName?: string;
  readOnly: boolean;
  busy: boolean;
  showTechnicalDetails?: boolean;
  hasDevelopmentRound?: boolean;
  onReview: (plan: PlanSummary) => Promise<void>;
  onDecide: (plan: PlanSummary, decision: "approve" | "reject", reason?: string) => Promise<void>;
  onFreezeAndDispatch?: (plan: PlanSummary) => Promise<void>;
}) {
  const [rejectReason, setRejectReason] = useState("");
  const isOwner = viewer === "owner";
  const formattedPaths = plan.paths
    .map((p) => (typeof p === "string" ? p : `${p.path} (${p.operation})`))
    .join(", ");
  const formattedAcceptance = plan.acceptance
    .map((a) => (typeof a === "string" ? a : `${a.id}: ${a.assertion}`))
    .join("；");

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
        ? "stamp stamp-adopted"
        : plan.state === "rejected"
          ? "stamp stamp-rejected"
          : "stamp stamp-plan";

  return (
    <article className={`plan-card flow-focus ${toneClass}`} data-testid="plan-card" aria-label={`方案 ${plan.title}`}>
      <div className="plan-card-header flow-head">
        <div>
          <strong className="flow-title">{plan.title}</strong>
          <div className="flow-sub">
            涉及 {plan.paths.length} 个路径 · {plan.acceptance.length} 条验收条款
          </div>
        </div>
        <span className={stampClass}>{planStateLabel(plan.state)}</span>
      </div>

      <MessageBody body={plan.body} />

      {showTechnicalDetails && (
        <details className="sub-fold">
          <summary>技术详情（范围、验收条款与指纹）</summary>
          <div className="meta" style={{ marginTop: "6px" }}>
            版本 v{plan.version} · 修订 rev {plan.revision} · 任务 {plan.taskId} · 轮次 {plan.roundId} · 指纹 {plan.fingerprint}
          </div>
          <div className="meta">
            路径范围：{formattedPaths || "无"} · 验收：{formattedAcceptance || "无"}
          </div>
        </details>
      )}

      {plan.state === "draft" && (
        <div className="button-row btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={readOnly || busy || !isOwner}
            onClick={() => void onReview(plan)}
          >
            提交独立审核
          </button>
        </div>
      )}
      {plan.state === "review_pending" && (
        <div className="status-box" role="status">
          独立审核执行中（review 角色只读规划上下文），完成后开放“批准方案 / 驳回方案”。
        </div>
      )}
      {plan.state === "awaiting_user" && (
        <>
          <div className="button-row btn-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={readOnly || busy || !isOwner}
              onClick={() => void onDecide(plan, "approve")}
            >
              批准方案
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
          </div>
          {!isOwner && <div className="meta">当前为角色视角（{viewerDisplayName || viewer}），仅群主可批准或驳回方案。</div>}
        </>
      )}
      {plan.state === "approved" && (
        <>
          <div className="status-box" role="status">
            {hasDevelopmentRound
              ? "方案已批准 · 已冻结开发轮次"
              : "方案已批准 · 待冻结派工至候选工作区"}
          </div>
          {!hasDevelopmentRound && onFreezeAndDispatch && (
            <div className="button-row btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={readOnly || busy || !isOwner}
                onClick={() => void onFreezeAndDispatch(plan)}
              >
                冻结派工
              </button>
            </div>
          )}
        </>
      )}
      {plan.state === "rejected" && (
        <div className="status-box" role="status">
          方案已驳回{plan.decisionReason ? `：${plan.decisionReason}` : ""}
        </div>
      )}
    </article>
  );
}
