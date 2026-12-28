import { useEffect, useState } from "react";
import type { ExecutionPreview as Result } from "../../../../../packages/contracts/review.ts";
import type { State, WorkspaceBinding } from "../../types.ts";
import { roleToneClass } from "../../role-tone.ts";
import "./ExecutionPreview.css";

const access = {read:"只读",candidate:"写入副本",patch:"提交补丁",none:"没有权限"};
export type PreviewPost = <T>(path:string,payload:unknown)=>Promise<T>;

type PairPreview = { key: string; error: string; results: Result[] };

// One set of checks is shared by drafts in the timeline and the open editor.
// Tie every result to all three phases and to the exact current role versions.
export function usePlanReadiness(state: State | null, post: PreviewPost, enabled: boolean, settings: boolean) {
  const [result, setResult] = useState<PairPreview>();
  const [revision, setRevision] = useState(0);
  const pair = state?.collaboration?.config;
  const impl = state?.roles?.find(member => member.id === pair?.implementationRoleId);
  const review = state?.roles?.find(member => member.id === pair?.reviewRoleId);
  const configured = !!impl && !!review && impl.id !== review.id;
  const checks = ([
    ["plan_review", review], ["implementation", impl], ["verification", review],
  ] as const).map(([phase, member]) => ({
    workspaceBinding: state?.workspaceBinding, phase, roleId: member?.id,
    configVersion: member?.configVersion, viewerRoleId: "owner",
  }));
  const payload = JSON.stringify(checks);
  // Probing a CLI updates its transient provider status. Restarting this
  // preflight in response would disable Send again during a click.
  const key = JSON.stringify([payload, settings, revision, impl?.model, review?.model]);
  const check = enabled && configured && state?.workspaceBinding?.workspaceMode === "read-write";
  useEffect(() => {
    if (!check) { setResult(undefined); return; }
    let alive = true;
    setResult(undefined);
    void Promise.all(JSON.parse(payload).map((input: unknown) =>
      post<Result>("/api/execution/preview", input))).then(results => {
      if (alive) setResult({ key, results, error: "" });
    }, () => {
      if (alive) setResult({ key, results: [], error: "未能核对成员配置，请重新检查。" });
    });
    return () => { alive = false; };
  }, [check, key, payload, post]);
  const current = check && key === result?.key ? result : undefined;
  const checking = !!check && !current;
  let error = current?.error ?? "";
  if (current && !error) for (const [i, request] of checks.entries()) {
    const entry = current.results[i];
    const member = request.phase === "implementation" ? impl : review;
    if (!entry || !member || entry.phase !== request.phase || entry.roleId !== member.id ||
        entry.configVersion !== member.configVersion) {
      error = "成员配置已变化，请重新检查。";
    } else if (entry.modelMismatch || (member.model && entry.model !== member.model)) {
      error = member.name + " 的模型 " + (member.model ?? "") + " 不可用，请重新选择模型。";
    } else if (!entry.available || entry.reason || entry.access === "none") {
      const reason = entry.reason && !/[\x00-\x1f]|[\\/]/.test(entry.reason) && /[\u4e00-\u9fff]/.test(entry.reason)
        ? entry.reason : "请检查成员的模型和连接。";
      error = member.name + " 暂不可用。" + reason;
    }
    if (error) break;
  }
  return { roles: state?.roles, impl, review, configured, checking, error, ready: !!current && !error,
    refresh: () => setRevision(n => n + 1) };
}

export type PlanReadiness = ReturnType<typeof usePlanReadiness>;

type PlanMember = { id: string; name: string };
export function planAccessIssue(visibility: readonly string[] | undefined,
  pair: { impl?: PlanMember; review?: PlanMember }): string {
  if (!visibility?.length) return "";
  const missing = [pair.impl, pair.review].filter((member): member is PlanMember =>
    !!member && !visibility.includes(member.id));
  if (!missing.length) return "";
  const names = [...new Set(missing.map(member => member.name))].join("、");
  return names + " 无法查看这条消息。请从公开的原消息整理方案，或选择可见范围内的成员。";
}

export function ExecutionPreview({ status, onConfigure, accessIssue }: {
  accessIssue?: string;
  status: PlanReadiness; onConfigure: (opener: HTMLElement) => void;
}) {
  const { impl, review, roles = [], configured, checking, error } = status;
  const name = (member: typeof impl) => member && <b title={member.model ?? ""}>
    <span className={`role-identity ${roleToneClass(member.id, roles)}`}>{member.name}</span>
  </b>;
  return <section className="plan-check" aria-label="执行预检">
    <div role="status">
      {accessIssue ? <span className="at-warning">{accessIssue}</span> :
       !configured ? "送审前请选择两位成员，一位负责实施，另一位独立审核。" :
       checking ? "正在核对成员配置…" : error ? <span className="at-warning">{error}</span> :
       <>实施 {name(impl)}　独立审核 {name(review)}</>}
    </div>
    {error && !accessIssue && <button type="button" className="btn btn-ghost" onClick={status.refresh}>重新检查</button>}
    {!checking && <button type="button" className="btn btn-ghost" onClick={e => onConfigure(e.currentTarget)}>成员设置</button>}
  </section>;
}

interface PreviewMember {
  id: string;
  label: string;
  configVersion?: number;
  configValid?: boolean;
  providerStatus?: string;
}

type DirectStatus = {
  key: string;
  preview?: Result;
  error?: string;
};

export function useDirectExecution({
  enabled, owner, binding, conversationId, workTaskId, selected, members, invalidMention, post,
}: {
  enabled: boolean;
  owner: boolean;
  binding?: WorkspaceBinding | null;
  conversationId: string | null;
  workTaskId?: string;
  selected: string[];
  members: PreviewMember[];
  invalidMention: boolean;
  post?: PreviewPost;
}) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<DirectStatus | null>(null);
  const roleId = selected[0];
  const invalid = !owner ? "请返回我的视角后再快速修改"
    : selected.length > 1 ? "快速修改只能指定一位实施成员，请移除多余成员"
    : invalidMention ? "请从 @ 菜单重新选择一位实施成员"
    : !binding || !post ? "当前项目尚未就绪"
    : !members.length ? "添加实施成员后即可快速修改" : "";
  const chosen = members.find(r => r.id === roleId);
  const request = JSON.stringify({
    phase: "direct", workspaceBinding: binding, viewerRoleId: "owner", conversationId, workTaskId,
    roleId, configVersion: chosen?.configVersion,
  });
  // Recheck on member/configuration changes, never on ordinary keystrokes.
  const key = JSON.stringify([request, revision, members.map(r => [r.id, r.configVersion, r.configValid, r.providerStatus])]);
  useEffect(() => {
    if (!enabled || invalid || !post) {
      setResult(null);
      return;
    }
    let active = true;
    void post<Result>("/api/execution/preview", JSON.parse(request)).then(
      preview => { if (active) setResult({ key, preview }); },
      reason => {
        if (!active) return;
        setResult({ key, error: reason instanceof Error && !/failed to fetch|network/i.test(reason.message)
          ? reason.message : "无法核对成员状态，请检查连接" });
      },
    );
    return () => { active = false; };
  }, [enabled, invalid, post, key, request]);

  const current = result?.key === key ? result : null;
  const preview = current?.preview;
  const member = members.find(r => r.id === preview?.roleId);
  const error = invalid || current?.error || (!preview ? ""
    : !member || (roleId && roleId !== preview.roleId) || member.configVersion !== preview.configVersion
      ? "实施成员配置已变化，请刷新后重试" : preview.reason || (!preview.available ? "请检查成员配置" : ""));
  const directExecution = enabled && preview?.available && !error
    ? { roleId: preview.roleId, configVersion: preview.configVersion } : undefined;
  const assigned = member ?? chosen;
  return {
    directExecution, error, member: assigned?.label, memberTone: assigned && roleToneClass(assigned.id, members),
    preview, owner, needsMember: owner && !members.length,
    canRefresh: !invalid, refresh: () => setRevision(value => value + 1),
  };
}

export function DirectExecutionLine({ status, onSettings }: {
  status: ReturnType<typeof useDirectExecution>;
  onSettings?: (opener: HTMLElement) => void;
}) {
  const { error, member, preview, owner, canRefresh, refresh } = status;
  const backend = preview?.backend === "codex-app-server" ? "Codex"
    : preview?.backend === "deepseek-harness" ? "DeepSeek Harness" : preview?.backend;
  const title = preview && [member, backend, preview.model, access[preview.access]].filter(Boolean).join(" · ");
  return (
    <div className="direct-preview" role="status" aria-label="快速修改预检">
      {member && <strong title={title}>实施 · <span className={`role-identity ${status.memberTone}`}>{member}</span></strong>}
      {error ? <>
        <span className={status.needsMember ? undefined : "at-warning"}>{error}</span>
        {canRefresh && <button type="button" onClick={refresh}>重新检查</button>}
        {owner && onSettings && <button type="button" onClick={e => onSettings(e.currentTarget)}>成员设置</button>}
      </> : preview ? <>
        <span title={title}>{backend} · {preview.access === "patch" ? "隔离副本补丁" : "写入隔离副本"}</span>
        <span>下一条快速修改未经独立验收</span>
      </> : <span>正在核对实施成员…</span>}
    </div>
  );
}
