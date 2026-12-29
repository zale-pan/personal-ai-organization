import type { AgentApprovalSummary } from "../GroupSettings.tsx";

export interface ApprovalRole {
  id: string;
  name: string;
}

const approvalActions = {
  command: "执行命令",
  file: "文件变更",
  permissions: "扩展权限",
};

function normalize(text: string) {
  return text.trim().toLowerCase().replaceAll("\\", "/");
}

// The inbox and its search index share one projection. Never index raw JSON,
// arbitrary reasons, diffs, session IDs, or the provider's working directory.
export function approvalSummary(approval: AgentApprovalSummary, roles: readonly ApprovalRole[] | undefined) {
  const name = roles?.find(role => role.id === approval.roleId)?.name?.trim();
  const member = name || "未知成员";
  const action = approvalActions[approval.kind] ?? "未知操作";
  const { targets, complete } = approvalTargets(approval);
  const summary = targets.length ? targets.join(" · ") :
    approval.kind === "permissions" ? "仅可拒绝此请求" :
    approval.kind === "command" ? "无法完整显示命令" : "无法确认完整文件范围";
  // A command or a list of paths cannot describe a wider grant.
  const payload = approval.payload;
  const extraScope = payload?.grantRoot != null || payload?.additionalPermissions != null ||
    payload?.networkApprovalContext != null || payload?.permissions != null;
  return { member, action, summary, targets, canAccept: !!name && complete && !extraScope };
}

export function matchingApprovals(
  approvals: AgentApprovalSummary[] | undefined,
  roles: readonly ApprovalRole[] | undefined,
  search: string,
): AgentApprovalSummary[] {
  const query = normalize(search);
  return (approvals ?? []).filter(approval => {
    if (approval.state !== "pending") return false;
    if (!query) return true;
    const { member, action, summary } = approvalSummary(approval, roles);
    return [member, action, summary, "待审批"].some(field => normalize(field).includes(query));
  });
}

function visibleText(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (/(?:token|password|passwd|secret|api[-_]?key|authorization|bearer|credential|\bsk-|\bgh[pousr]_|密钥|密码|令牌)/i.test(value)) return false;
  return !/(?:[a-z]:[\\/]|[\\/]{2}|(?:^|\s|["'=])[/~\\]|@|[a-z0-9_-]{32,})/i.test(value);
}

const operations = new Map([
  ["add", "新增"], ["create", "新增"], ["modify", "修改"], ["update", "修改"],
  ["delete", "删除"], ["remove", "删除"], ["move", "移动"], ["rename", "重命名"],
]);

function visiblePath(value: unknown): value is string {
  return visibleText(value) && value === value.trim() &&
    !/(?:^|[\\/])\.\.(?:[\\/]|$)|[?*]|[\\/]$/.test(value);
}

// The server also records item/started changes when the approval has no
// changes array. A move may be nested inside an update's kind object.
function fileTarget(change: Record<string, unknown>) {
  const kind = typeof change?.kind === "object" && change.kind ? change.kind as Record<string, unknown> : undefined;
  const path = change?.path;
  if (!visiblePath(path)) return;
  const labels = [change.operation, kind ? kind.type : change.kind, change.type]
    .filter(value => value !== undefined)
    .map(value => typeof value === "string" ? operations.get(value.toLowerCase()) : undefined);
  const label = labels[0];
  const moves = [change.movePath, change.move_path, kind?.movePath, kind?.move_path, change.newPath]
    .filter(value => value != null);
  const destination = moves[0];
  if (!label || !labels.every(token => token === label) || (change.oldPath != null && change.oldPath !== path)) {
    return { text: "操作未明 " + path, complete: false };
  }
  if (moves.length) {
    if (!visiblePath(destination) || !moves.every(value => value === destination) ||
      label === "新增" || label === "删除") return;
    return { text: (label === "修改" ? "修改并移动" : label) + " " + path + " → " + destination, complete: true };
  }
  return { text: label + " " + path, complete: label !== "移动" && label !== "重命名" };
}

function fileTargets(changes: unknown) {
  if (!Array.isArray(changes) || !changes.length) return;
  const targets: string[] = [];
  let complete = true;
  for (const change of changes) {
    const target = fileTarget(change);
    if (!target) return;
    targets.push(target.text);
    complete &&= target.complete;
  }
  return { targets, complete };
}

function approvalTargets({ kind, payload }: AgentApprovalSummary) {
  const unknown = { targets: [] as string[], complete: false };
  if (kind === "command") {
    const command = payload?.command;
    if (!visibleText(command) || /[=$|;&<>]|\s-[pHu]\s/.test(command)) return unknown;
    return { targets: [command], complete: true };
  }
  if (kind !== "file") return unknown;
  const files = fileTargets(payload?.changes ?? payload?.itemChanges);
  if (!files) return unknown;
  if (payload.changes != null && payload.itemChanges != null) {
    const alternate = fileTargets(payload.itemChanges);
    if (!alternate?.complete || alternate.targets.length !== files.targets.length ||
      alternate.targets.some((target, index) => target !== files.targets[index])) return unknown;
  }
  return files;
}
