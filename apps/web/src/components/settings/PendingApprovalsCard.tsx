import { useLayoutEffect, useRef, useState } from "react";
import { roleToneClass } from "../../role-tone.ts";
import type { AgentApprovalSummary } from "../GroupSettings.tsx";
import { ChevronDownIcon, ShieldIcon } from "../Icons.tsx";
import { approvalSummary, type ApprovalRole } from "./approvalSummary.ts";
import "./PendingApprovalsCard.css";

function resolveApprovalRoleName(roles: readonly ApprovalRole[] | undefined, roleId: string): string {
  const found = roles?.find((r) => r.id === roleId);
  return found?.name ? found.name : `未知成员#${roleId.slice(0, 6)}`;
}

interface ApprovalProps {
  inbox?: boolean;
  approvals?: AgentApprovalSummary[];
  roles?: readonly ApprovalRole[];
  isRestoredReadOnly: boolean;
  busy: boolean;
  onDecideApproval?: (approval: AgentApprovalSummary, decision: "accept" | "decline" | "cancel") => Promise<void>;
}

function InboxApprovals({ approvals, roles, isRestoredReadOnly, busy, onDecideApproval }:
  ApprovalProps & { approvals: AgentApprovalSummary[] }) {
  const [open, setOpen] = useState<string>();
  const active = useRef<HTMLButtonElement>(null);
  const readOnly = isRestoredReadOnly || !onDecideApproval;
  const rows = approvals.map(approval => {
    const view = approvalSummary(approval, roles);
    const { id, roleId, threadId, turnId, attempt, itemId, kind } = approval;
    const key = JSON.stringify([id, roleId, threadId, turnId, attempt, itemId, kind, view.member, view.targets, view.canAccept, readOnly]);
    return { approval, key, ...view };
  });
  // Filtering or refreshing must never transfer a decision to another row.
  useLayoutEffect(() => {
    if (!open) return;
    if (!active.current) setOpen(undefined);
    else active.current.scrollIntoView({ block: "nearest" });
  }, [open, rows.some(row => row.key === open)]);

  return <section className="inbox-approvals" aria-label="待审批操作">
    <ul>
      {rows.map(({ approval, key, member, action, summary, targets, canAccept }, index) => {
        const expanded = key === open;
        const created = new Date(approval.createdAt);
        const permissions = approval.kind === "permissions";
        const decide = async (decision: "accept" | "decline" | "cancel") => {
          const trigger = active.current;
          if (!trigger || busy || readOnly || !expanded || (decision === "accept" && !canAccept)) return;
          const board = trigger.closest(".at-task-board");
          trigger.focus({ preventScroll: true });
          setOpen(undefined);
          await onDecideApproval(approval, decision);
          // Restore focus only if the request disappeared after refresh and
          // the user didn't move elsewhere while the server was responding.
          requestAnimationFrame(() => {
            if (trigger.isConnected || !board?.isConnected || document.activeElement !== document.body) return;
            const buttons = board.querySelectorAll<HTMLButtonElement>(".inbox-approval-toggle");
            (buttons[index] ?? buttons[index - 1] ?? board.querySelector<HTMLInputElement>("input[type=search]"))?.focus();
          });
        };
        return <li key={key} onKeyDown={event => {
          if (expanded && event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            active.current?.focus();
            setOpen(undefined);
          }
        }}>
          <button type="button" ref={expanded ? active : undefined} className="inbox-approval-toggle"
            aria-expanded={expanded} onClick={() => setOpen(expanded ? undefined : key)}>
            <ShieldIcon size={16} />
            <strong className={roles?.some(role => role.id === approval.roleId)
              ? "role-identity " + roleToneClass(approval.roleId, roles) : undefined}>{member}</strong>
            <span>{action}</span>
            <span className="inbox-approval-summary">{summary}</span>
            <span className="inbox-approval-link">{expanded ? "收起" : "查看请求"}<ChevronDownIcon size={14}/></span>
          </button>
          {expanded && <div className="inbox-approval-detail">
            {targets.length > 0 && <div className="inbox-approval-targets">
              {targets.map((target, index) => <code key={index}>{target}</code>)}
            </div>}
            {readOnly ? <p>当前为只读，无法处理审批。</p> : !canAccept && !permissions &&
              <p>请求信息不完整，请在应用设置中核对原始请求。</p>}
            <details>
              <summary>技术详情</summary>
              {Number.isFinite(created.getTime()) && <span>请求时间 {created.toLocaleString()}</span>}
              {Number.isInteger(approval.attempt) && <span>第 {approval.attempt} 次尝试</span>}
              {approval.kind === "file" && targets.length > 0 && <span>共 {targets.length} 项文件变更</span>}
            </details>
            {!readOnly && <div className="inbox-approval-actions">
              <button type="button" className="btn btn-danger-soft btn-xs" disabled={busy}
                onClick={() => decide("cancel")}>拒绝并中止</button>
              <button type="button" className="btn btn-soft btn-xs" disabled={busy}
                onClick={() => decide("decline")}>{permissions ? "拒绝扩权" : "拒绝本次"}</button>
              {canAccept && <button type="button" className="btn btn-primary btn-xs" disabled={busy}
                onClick={() => decide("accept")}>允许一次</button>}
            </div>}
          </div>}
        </li>;
      })}
    </ul>
  </section>;
}

export function PendingApprovalsCard(props: ApprovalProps) {
  const { approvals, roles, isRestoredReadOnly, busy, onDecideApproval } = props;
  const pendingApprovals = (approvals ?? []).filter((a) => a.state === "pending");
  if (!pendingApprovals.length) return null;
  if (props.inbox) return <InboxApprovals {...props} approvals={pendingApprovals} />;
  if (!onDecideApproval) return null;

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
