import { useEffect, useState } from "react";
import type { ExecutionPreview as Result, ExecutionPhase } from "../../../../../packages/contracts/review.ts";
import type { State, WorkspaceBinding } from "../../types.ts";
import "./ExecutionPreview.css";

const phases = {implementation:"实施", verification:"独立验收", plan_review:"方案审核", discussion:"讨论", direct:"快速修改"};
const access = {read:"只读",candidate:"写入副本",patch:"提交补丁",none:"没有权限"};
export type PreviewPost = <T>(path:string,payload:unknown)=>Promise<T>;
export function ExecutionPreview({ state, post }: {state:State;post:PreviewPost}) {
  const [results,setResults]=useState<Result[]>([]);
  const [error,setError]=useState("");
  const pair=state.collaboration?.config;
  const roleMap=new Map(state.roles?.map(r=>[r.id,r]));
  const checks: [ExecutionPhase,string | null | undefined][] = [
    ["plan_review",pair?.reviewRoleId],["implementation",pair?.implementationRoleId],["verification",pair?.reviewRoleId]
  ];
  const signature=JSON.stringify(checks.map(([phase,id])=>[phase,id,id && roleMap.get(id)?.configVersion]));
  const key=state.workspaceBinding?.instanceId;
  useEffect(()=>{
    let alive=true;
    setResults([]); setError("");
    if(checks.some(([,id])=>!id))return;
    void Promise.all(checks.map(([phase,roleId])=>post<Result>("/api/execution/preview",{
      phase,roleId,viewerRoleId:"owner",workspaceBinding:state.workspaceBinding,
      configVersion:roleMap.get(roleId!)?.configVersion,
    }))).then(values=>{if(alive)setResults(values);},e=>{if(alive)setError(e.message);});
    return ()=>{ alive=false; };
  },[signature,key,post]);
  return <section className="at-preflight" aria-label="执行预检">
    <strong>执行预检</strong>
    {checks.some(([,id])=>!id) ? <p>可以先保存草稿。送审前请在成员设置中指定实施人和审核人。</p> :
      error ? <p role="alert">{error}</p> : !results.length ? <p>正在核对成员配置…</p> :
      results.map(r=><div key={r.phase} className={r.available?"":"at-warning"}>
        <b>{phases[r.phase]} · {roleMap.get(r.roleId)?.name}</b>
        <span>{r.backend}{r.model && " / "+r.model} · {access[r.access]}</span>
        {!r.available && <p>{r.reason ?? "请检查成员配置"}。可在成员设置中重新探测。</p>}
      </div>)}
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
  return {
    directExecution, error, member: member?.label ?? chosen?.label, preview, owner, needsMember: owner && !members.length,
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
      {member && <strong title={title}>实施 · {member}</strong>}
      {error ? <>
        <span className={status.needsMember ? undefined : "at-warning"}>{error}</span>
        {canRefresh && <button type="button" onClick={refresh}>重新检查</button>}
        {owner && onSettings && <button type="button" onClick={e => onSettings(e.currentTarget)}>成员设置</button>}
      </> : preview ? <>
        <span title={title}>{backend} · {preview.access === "patch" ? "隔离副本补丁" : "写入隔离副本"}</span>
        <span>未经独立验收</span>
      </> : <span>正在核对实施成员…</span>}
    </div>
  );
}
