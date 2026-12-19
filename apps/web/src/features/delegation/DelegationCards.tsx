import { useState } from "react";
import type { Delegation, DelegationProvider } from "../../../../../packages/contracts/delegation.ts";
import type { WorkspaceBinding } from "../../types.ts";
import { CloseIcon } from "../../components/Icons.tsx";
import { pastedPaths, projectFiles } from "../workbench/projectFiles.ts";
import { running, statusLabel, suggestedPaths, type Api, type Draft } from "./assistant.ts";

export type Control = "pause" | "resume" | "cancel";

export function Authorization({ api, binding, draft, conversationId, provider, disabled, pending,
  setPending, onStart, onBack, onSettings, reportError }: {
    api: Api; binding: WorkspaceBinding; draft: Draft; conversationId: string;
    provider?: DelegationProvider; disabled: boolean; pending: boolean;
    setPending: (value: boolean) => void; onStart: (item: Delegation) => void;
    onBack: () => void; onSettings: (node: HTMLElement) => void; reportError: (text: string) => void;
  }) {
  const [goal, setGoal] = useState(draft.goal);
  const [paths, setPaths] = useState(draft.paths);
  const [extra, setExtra] = useState("");
  const [adding, setAdding] = useState(!draft.paths.length);
  const [editing, setEditing] = useState(!draft.goal || draft.goal.length > 400);
  const [minutes, setMinutes] = useState(10);
  const [steps, setSteps] = useState(3);
  const [autoApply, setAutoApply] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [uncertain, setUncertain] = useState(false);
  const files = projectFiles(binding.root, extra);
  const all = Array.from(new Set([...paths, ...files.paths]));
  const invalid = all.some(path => path.split("/").some(p => !p || p.startsWith(".")) || path.includes(":"));
  const rule = files.error || (goal.trim().length > 400 ? "目标请精简至 400 字内。"
    : all.length > 6 ? "最多选择 6 个文件。" : invalid ? "请使用项目内的相对路径，跳过隐藏文件。"
    : !Number.isInteger(minutes) || minutes < 1 || minutes > 30 ? "时限为 1 至 30 分钟。" : "");
  const valid = !disabled && !rule && all.length > 0 && !!goal.trim() && provider?.available && provider.backendId !== "codex-cli";
  const suggestions = suggestedPaths(goal).filter(p => !all.includes(p));
  const start = async () => {
    if (!valid || pending || !provider || provider.backendId === "codex-cli") return;
    setPending(true);
    try {
      const item = await api.postJson<Delegation>("/api/delegations", {
        requestId, workspaceBinding: binding, viewerRoleId: "owner", confirmed: true,
        conversationId, backendId: provider.backendId, maxMinutes: minutes, maxSteps: steps,
        goal: goal.trim(), paths: all, autoApply, sourceMessageId: draft.sourceMessageId,
      });
      onStart(item);
    } catch (error) {
      const status = (error as {status?: number})?.status;
      if (!status || status >= 500) {
        setUncertain(true);
        reportError("未收到确认。请先查看托管记录，或用同一请求重试。");
      } else {
        setRequestId(crypto.randomUUID());
        reportError(status === 409 ? "项目或任务状态已变化，请刷新记录后再试。"
          : status === 403 ? "当前无权操作，请检查项目和模型接入。"
          : "未能启动。请核对路径、文件大小和模型配置，跳过隐藏文件及凭据。");
      }
    } finally { setPending(false); }
  };
  return <section className="da-auth" aria-label="核对托管范围">
    <div className="da-details">
    <h3>核对本次托管</h3>
    <p className="da-hint">助手将分工、执行并复核。请保持应用运行、电脑唤醒。</p>
    <fieldset disabled={pending || uncertain}>
      <div className="da-label">目标
        <button className="da-link" type="button" onClick={() => setEditing(!editing)}>
          {editing ? "完成编辑" : "编辑"}
        </button>
      </div>
      {editing ? <textarea aria-label="目标" value={goal} rows={2} onChange={e => setGoal(e.target.value)} placeholder="希望完成什么？"/>
        : <p className="da-auth-goal">{goal}</p>}
      <div className="da-label">允许读取和修改 · {all.length} / 6
        <button type="button" className="da-link" disabled={!!rule && adding} onClick={() => {
          if (adding) { setPaths(all); setExtra(""); }
          setAdding(!adding);
        }}>{adding ? "完成添加" : "＋ 添加文件"}</button>
      </div>
      {!!paths.length && <ul className="da-files">{paths.map(path => <li key={path}>
        <code>{path}</code>
        <button type="button" className="da-icon" aria-label={"移除 " + path} onClick={() => setPaths(paths.filter(p => path !== p))}>
          <CloseIcon size={14}/>
        </button></li>)}</ul>}
      {!!suggestions.length && <div className="da-chips">{suggestions.map(p =>
        <button type="button" key={p} onClick={() => setPaths([...paths, p])}>＋ {p}</button>)}</div>}
      {adding && <textarea aria-label="添加文件路径" value={extra} rows={2}
        onChange={e => setExtra(pastedPaths(binding.root,e.target.value,e.nativeEvent))}
        aria-invalid={!!files.error} onBlur={e => setExtra(projectFiles(binding.root,e.target.value).text)}
        placeholder="粘贴项目内的文件路径，每行一个"/>}
      <p className="da-hint">文本可新增 · 单个 ≤ 32 KiB，合计 ≤ 96 KiB。请勿包含密钥。</p>
      <details className="da-options">
        <summary>执行上限 · {steps} 个任务 · {minutes || "—"} 分钟</summary>
        <div className="da-inline">
          <label>任务数
            <select value={steps} onChange={e => setSteps(Number(e.target.value))}>
              {[1,2,3].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <label>时限（分钟）
            <input type="number" value={minutes || ""} min={1} max={30} step={1} onChange={e => setMinutes(Number(e.target.value))}/>
          </label>
        </div>
      </details>
    </fieldset>
    </div>
    <footer className="da-consent">
      <label className="da-check">
        <input type="checkbox" disabled={pending || uncertain} checked={autoApply} onChange={e => setAutoApply(e.target.checked)}/>
        仅本次允许复核通过后自动采纳
      </label>
      <p className={autoApply ? "da-important" : "da-hint"}>{autoApply
        ? "原文件未变时才写回上述文件。冲突交还给你，不提交 Git。"
        : "默认只修改副本。你审查并确认采纳后，才会写回项目。"}</p>
      <p className="da-hint">向 {provider?.model || "所选模型"} 发送目标和文件内容。最多 {steps + 2} 次调用，预算上限 $0.10，实际按服务商计费。</p>
    {rule && <p className="da-warn" role="alert">{rule}</p>}
    <div className="da-actions">
      <button className="da-link" type="button" onClick={onBack} disabled={pending}>返回对话</button>
      {!provider?.available ? <button type="button" className="da-primary" disabled={pending}
        onClick={e => onSettings(e.currentTarget)}>配置 API Key</button>
        : <button type="button" className="da-primary" disabled={!valid || pending} onClick={() => void start()}>
          {pending ? "正在交办…" : uncertain ? "重试原请求" : autoApply ? "确认托管并允许写回" : "确认托管"}
        </button>}
    </div>
    </footer>
  </section>;
}

function time(value: string) {
  return new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function Report({ item, disabled, providerReady, onControl, onReview, onRepeat, onBack, onSettings }: {
  item: Delegation; disabled: boolean; providerReady: boolean;
  onControl: (action: Control) => void; onReview: (id: string) => void; onRepeat: () => void;
  onBack: () => void; onSettings: (opener: HTMLElement) => void;
}) {
  const [cancel, setCancel] = useState(false);
  const active = running(item);
  const paused = item.status === "paused";
  const review = item.directBuildId && ["ready","applied","reverted","discarded"].includes(item.status);
  return <section className="da-report">
    <div className="da-inline"><h3 role="status">{statusLabel[item.status]}</h3><small>{time(item.updatedAt)}</small></div>
    <p className="da-goal">{item.goal}</p>
    <p>{item.summary}</p>
    {active && <p className="da-hint">可关闭助手。请保持应用开启、电脑唤醒。</p>}
    {paused && <p className="da-hint">继续后将由你手动采纳。已完成的步骤会保留。</p>}
    <div className="da-actions">
      {active && <button type="button" className="da-secondary" disabled={disabled}
        onClick={() => onControl("pause")}>完成本步后暂停</button>}
      {paused && (providerReady ? <button type="button" className="da-primary" disabled={disabled}
        onClick={() => onControl("resume")}>继续执行</button> :
        <button type="button" className="da-primary" disabled={disabled} onClick={e => onSettings(e.currentTarget)}>配置 API Key</button>)}
      {(active || paused) && <button className="da-link" type="button" disabled={disabled} onClick={() => setCancel(!cancel)}>
        {cancel ? "暂不取消" : "取消托管"}</button>}
      {(active || paused) && cancel && <button type="button" className="da-secondary" disabled={disabled}
        onClick={() => { setCancel(false); onControl("cancel"); }}>确认取消</button>}
      {review && <button type="button" className="da-primary" disabled={disabled} onClick={() => onReview(item.directBuildId!)}>
        {item.status === "ready" ? "审查改动" : item.status === "applied" ? "查看改动与回退" : "查看改动"}
      </button>}
      {!active && !paused && !review && <button type="button" className="da-secondary" disabled={disabled} onClick={onRepeat}>
        调整后重新交办
      </button>}
    </div>
    {item.steps.length > 0 && <>
      <h4>任务进度 · {item.completedSteps} / {item.steps.length}</h4>
      <ol className="da-tasks">{item.steps.map((step, i) => <li key={i}>
        <strong>{i + 1}. {step.title}</strong>
        <small>{step.role} · {i < item.completedSteps ? "已完成" : i === item.completedSteps && active ? "执行中" : "未完成"}</small>
        <p>{step.summary || step.acceptance}</p>
        <code>{step.paths.join(" · ")}</code>
      </li>)}</ol>
    </>}
    <h4>决策记录</h4>
    <ol className="da-log">{item.audit.map((event, i) => <li key={i}>
      <small>{time(event.at)} · {{owner:"你",delegate:"助手",system:"系统"}[event.actor]}</small>
      <p>{event.text}</p></li>)}</ol>
    <div className="da-boundary">
      <strong>{item.model} · {item.usage.requests} 次调用 · 估算 ${item.usage.estimatedCostUsd.toFixed(4)}</strong>
      <p>{item.maxMinutes} 分钟 · {item.autoApply ? "允许自动采纳" : "手动采纳"} · {item.paths.join(" · ")}</p>
    </div>
    <button type="button" className="da-link" onClick={onBack} disabled={disabled}>返回助手</button>
  </section>;
}
