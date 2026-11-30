import { useEffect, useRef, useState } from "react";
import type { TimelineMessage } from "./ChatTimeline.tsx";

export interface ChatPlanDraft {
  requestId: string;
  title: string;
  body: string;
  paths: Array<{ path: string; operation: "add" | "modify" | "delete" }>;
  references: string[];
  acceptance: string[];
  visibility: string[];
}

export function PlanDraftDialog({ message, onClose, onSave }: {
  message: TimelineMessage;
  onClose: () => void;
  onSave: (draft: ChatPlanDraft) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitted = useRef<ChatPlanDraft | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState(message.body);
  const [paths, setPaths] = useState<ChatPlanDraft["paths"]>([{ path: "", operation: "modify" }]);
  const [references, setReferences] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => { previous?.focus(); };
  }, []);
  const save = async () => {
    if (busy) return;
    const lines = (value: string) => value.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
    const next: ChatPlanDraft = {
      requestId: crypto.randomUUID(), title: title.trim(), body: body.trim(),
      paths: paths.map(p => ({ ...p, path: p.path.trim().replaceAll("\\", "/") })),
      references: lines(references), acceptance: lines(acceptance), visibility: message.audience ?? [],
    };
    if (submitted.current && JSON.stringify({ ...submitted.current, requestId: "" }) === JSON.stringify({ ...next, requestId: "" })) {
      next.requestId = submitted.current.requestId;
    }
    submitted.current = next;
    setBusy(true); setError("");
    try { await onSave(submitted.current); onClose(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "方案保存失败"); }
    finally { setBusy(false); }
  };
  return <dialog ref={dialog} className="plan-draft-dialog" aria-labelledby="plan-draft-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <header className="row-between"><h2 id="plan-draft-title">整理为方案</h2>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onClose}>关闭</button></header>
      <p className="muted">保存后可在聊天中审核和确认执行。</p>
      <fieldset disabled={busy}>
        <label>目标<input autoFocus required className="ctrl" value={title} onChange={e => setTitle(e.target.value)} placeholder="这次要完成什么？" /></label>
        <label>方案内容<textarea required className="ctrl" rows={5} value={body} onChange={e => setBody(e.target.value)} /></label>
        <div className="draft-files"><span>文件范围</span>
          {paths.map((entry, index) => <div className="draft-file-row" key={index}>
            <select className="ctrl" aria-label={`文件操作 ${index + 1}`} value={entry.operation} onChange={e => setPaths(paths.map((p,i) => i === index ? { ...p, operation: e.target.value as typeof p.operation } : p))}>
              <option value="modify">修改</option><option value="add">新增</option><option value="delete">删除</option>
            </select>
            <input required className="ctrl" aria-label={`文件路径 ${index + 1}`} placeholder="项目内的相对文件路径" value={entry.path} onChange={e => setPaths(paths.map((p,i) => i === index ? { ...p, path: e.target.value } : p))} />
            <button type="button" className="btn btn-ghost" disabled={paths.length === 1} aria-label={`移除文件 ${index + 1}`} onClick={() => setPaths(paths.filter((_,i) => i !== index))}>×</button>
          </div>)}
          <button type="button" className="btn btn-soft" onClick={() => setPaths([...paths, { path: "", operation: "modify" }])}>添加文件</button>
        </div>
        <label>参考文件{paths.every(p => p.operation === "add") ? "（至少一个已有文件）" : "（可选）"}
          <textarea required={paths.every(p => p.operation === "add")} className="ctrl" rows={2} placeholder="每行一个已有文件或目录" value={references} onChange={e => setReferences(e.target.value)} /></label>
        <label>验收条件<textarea required className="ctrl" rows={3} placeholder="每行一个可检查的结果" value={acceptance} onChange={e => setAcceptance(e.target.value)} /></label>
      </fieldset>
      {error && <div role="alert" className="error">{error}<p>已完成的步骤会保留，重试不会重复创建任务。</p></div>}
      <footer className="row-between"><span className="muted">{message.audience?.length ? "保留原消息的可见范围" : "对项目成员可见"}</span>
        <button className="btn btn-primary" disabled={busy}>{busy ? "保存中…" : error ? "重试保存" : "保存方案"}</button></footer>
    </form>
  </dialog>;
}
