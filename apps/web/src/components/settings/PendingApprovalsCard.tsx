import type { AgentApprovalSummary } from "../GroupSettings.tsx";

interface ApprovalRole {
  id: string;
  name: string;
}

function resolveApprovalRoleName(roles: readonly ApprovalRole[] | undefined, roleId: string): string {
  const found = roles?.find((r) => r.id === roleId);
  return found?.name ? found.name : `未知成员#${roleId.slice(0, 6)}`;
}

export function PendingApprovalsCard({
  approvals,
  roles,
  isRestoredReadOnly,
  busy,
  onDecideApproval,
}: {
  approvals?: AgentApprovalSummary[];
  roles?: readonly ApprovalRole[];
  isRestoredReadOnly: boolean;
  busy: boolean;
  onDecideApproval?: (approval: AgentApprovalSummary, decision: "accept" | "decline" | "cancel") => Promise<void>;
}) {
  const pendingApprovals = (approvals ?? []).filter((a) => a.state === "pending");
  if (pendingApprovals.length === 0 || !onDecideApproval) {
    return null;
  }

  return (
    <section className="soft-card approval-alert-card" aria-label="待审批操作">
      <div className="row-between">
        <h3>待你审批的操作</h3>
        <span className="tag warn">{pendingApprovals.length} 项待处理</span>
      </div>
      <ul className="space-resource-list">
        {pendingApprovals.map((approval) => {
          const approvalRoleName = resolveApprovalRoleName(roles, approval.roleId);
          const actionLabel =
            approval.kind === "command"
              ? "执行命令"
              : approval.kind === "file"
                ? "写入文件"
                : "扩展权限";
          return (
            <li key={approval.id} className="space-resource-item">
              <div className="row-between">
                <strong>{approvalRoleName} 请求：{actionLabel}</strong>
                <span className="tag warn">待审批</span>
              </div>
              <details className="sub-fold">
                <summary>查看技术参数与原始请求</summary>
                <div className="meta mono" style={{ marginTop: "4px" }}>
                  thread {approval.threadId} · turn {approval.turnId} · attempt {approval.attempt}
                </div>
                <div className="meta mono">{JSON.stringify(approval.payload)}</div>
              </details>
              <div className="button-row btn-row" style={{ marginTop: "6px" }}>
                {approval.kind !== "permissions" && (
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    disabled={isRestoredReadOnly || busy}
                    onClick={() => void onDecideApproval(approval, "accept")}
                  >
                    允许一次
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-soft btn-xs"
                  disabled={isRestoredReadOnly || busy}
                  onClick={() => void onDecideApproval(approval, "decline")}
                >
                  {approval.kind === "permissions" ? "拒绝扩权" : "拒绝继续"}
                </button>
                <button
                  type="button"
                  className="btn btn-danger-soft btn-xs"
                  disabled={isRestoredReadOnly || busy}
                  onClick={() => void onDecideApproval(approval, "cancel")}
                >
                  拒绝并中止
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
