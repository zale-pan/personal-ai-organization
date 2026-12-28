import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TimelineMessage } from "./ChatTimeline.tsx";
import { CloseIcon, PlusIcon } from "./Icons.tsx";

import type { ReviewDraft } from "../../../../packages/contracts/review.ts";
import { missingCheckScripts, pastedPaths, projectFile, projectFiles } from "../features/workbench/projectFiles.ts";
import { planErrorMessage, type ChatPlanDraft, type PlanEdit, type PlanFields } from "../features/workbench/planEditing.ts";
import type { WorkspaceBinding } from "../types.ts";
import type { PreviewPost } from "../features/workbench/ExecutionPreview.tsx";

function restoreCriteria(draft?: ReviewDraft) {
  const manual: string[] = [];
  const checks: {executable:string;args:string;cwd:string}[] = [];
  for (const assertion of draft?.acceptance ?? []) {
    if (assertion.startsWith("{")) {
      try {
        const command=JSON.parse(assertion);
        if (Array.isArray(command.argv) && command.argv.length && command.argv.every((x:unknown)=>typeof x==="string" && !/[\r\n]/.test(x))) {
          checks.push({executable:command.argv[0], args:command.argv.slice(1).join("\n"), cwd:typeof command.cwd === "string" ? command.cwd : "."});
          continue;
        }
      } catch { /* Preserve a legacy free-text assertion. */ }
    }
    manual.push(assertion.replace(/^\[独立审查\]\s*/, ""));
  }
  return { manual:manual.join("\n"), checks };
}

// The title is an editable suggestion. Keep the full instruction, including
// code blocks and later paragraphs, in the body sent for review.
function suggestTitle(body: string) {
  const line = body.trim().split(/\r?\n/, 1)[0].replace(/^(?:#{1,6}|[-*+])\s+/, "");
  const [sentence] = line.split(/[。！？；]|[.!?;](?=\s|$)/u);
  const text = sentence.trim() || line;
  if (text.length <= 42) return text;
  const [clause] = text.split(/[，,、：]|:(?=\s)/u);
  if (clause.length >= 6 && clause.length <= 42) return clause;
  const segments = new Intl.Segmenter("zh-CN", {granularity:"word"}).segment(text);
  let title = "";
  for (const {segment} of segments) {
    if (title.length + segment.length > 42) break;
    title += segment;
  }
  return (title.trim() || Array.from(text).slice(0, 40).join("")) + "…";
}

export function PlanDraftDialog({ edit, message, revision, preview, tasks, suggestedTaskId, suspended, configured, canReview, projectRoot, onClose, onSave, onRefreshReview, binding, post }: {
  edit: PlanEdit;
  binding?: WorkspaceBinding | null;
  post: PreviewPost;
  projectRoot: string;
  suspended: boolean;
  configured: boolean;
  canReview: boolean;
  revision?: ReviewDraft;
  preview?: React.ReactNode;
  tasks: {id: string; label: string}[];
  suggestedTaskId?: string;
  message: TimelineMessage;
  onClose: (fields?: PlanFields, error?: string) => void;
  onSave: (draft: ChatPlanDraft) => Promise<void>;
  onRefreshReview?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const restored = edit.fields;
  const [taskId, setTaskId] = useState(() => restored?.taskId ?? revision?.taskId ?? tasks.find(t => t.id === suggestedTaskId)?.id ?? "");
  const [taskResult, setTaskResult] = useState<{ key: string; issue: string; failed?: boolean }>();
  const [retry, setRetry] = useState(0);
  // New drafts can be retargeted. A retry with an existing submission must
  // preserve its original identity and use the server's reconciliation path.
  const taskMissing = !!taskId && !edit.progress && !tasks.some(task => task.id === taskId);
  const accessInput = taskId && !taskMissing && !edit.progress?.unconfirmed ? JSON.stringify({
    workspaceBinding: binding, taskId, sourceMessageId: message.id || undefined, visibility: message.audience ?? [],
  }) : "";
  useEffect(() => {
    if (!accessInput) return;
    let active = true;
    setTaskResult(undefined);
    void post<{issue: string}>("/api/collaboration/plan-access", JSON.parse(accessInput))
      .then(result => {
        if (active) setTaskResult({ key: accessInput, issue: result.issue });
      }, () => {
        if (active) setTaskResult({ key: accessInput, issue: "暂时无法核对任务的可见范围。", failed: true });
      });
    return () => { active = false; };
  }, [post, accessInput, retry]);
  const taskCheck = accessInput && taskResult?.key === accessInput ? taskResult : undefined;
  const [title, setTitle] = useState(() => restored?.title ?? revision?.title ?? suggestTitle(message.body));
  const [body, setBody] = useState(restored?.body ?? message.body);
  const [paths, setPaths] = useState<ChatPlanDraft["paths"]>(restored?.paths ?? revision?.paths ?? [{ path: "", operation: "modify" }]);
  const [references, setReferences] = useState(restored?.references ?? revision?.references.join("\n") ?? "");
  const referenceInput = useRef<HTMLTextAreaElement>(null);
  const [addingReferences, setAddingReferences] = useState(restored?.addingReferences ?? !!revision?.references.length);
  const needsReferences = paths.every(p => p.operation === "add");
  const showReferences = addingReferences || needsReferences || !!references.trim();
  const files = paths.map(file => projectFile(projectRoot, file.path));
  const inputs = projectFiles(projectRoot, references);
  const invalid = taskMissing || files.some(file => file.error) || !!inputs.error || (!!accessInput && (!taskCheck || !!taskCheck.issue));
  const editFile = (index:number, path:string) => setPaths(old => old.map((entry,i) => index === i ? {...entry,path} : entry));
  const [acceptance, setAcceptance] = useState(()=>restored?.acceptance ?? restoreCriteria(revision).manual);
  const [checks, setChecks] = useState<PlanFields["checks"]>(()=>restored?.checks ?? restoreCriteria(revision).checks);
  const editCheck = (index: number, field: "executable" | "args" | "cwd", value: string) => {
    setChecks(checks.map((check, i) => i === index ? { ...check, [field]: value } : check));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(edit.error ?? "");
  const [dirty, setDirty] = useState(!!restored);
  const pending = !!edit.progress?.unconfirmed;
  const recovery = !!revision?.reviewSource.recoveryToken;
  const outdated = recovery && !pending && /刷新审查|本次审查已创建返修方案/.test(error);
  const scripts = binding?.workspaceMode === "read-write" && !recovery && !pending && !busy && !inputs.error
    ? missingCheckScripts(projectRoot, checks, files.filter(file => !file.error).map(file => file.path), inputs.paths)
    : [];
  const addScript = (path: string) => {
    setReferences(old => old.trimEnd() ? old.trimEnd() + "\n" + path : path);
    setAddingReferences(true);
    setDirty(true);
    setError("");
    requestAnimationFrame(() => {
      const field = referenceInput.current;
      if (!field) return;
      field.focus();
      field.setSelectionRange(field.value.length - path.length, field.value.length);
    });
  };
  const close = () => {
    if (busy) return;
    if (outdated) onRefreshReview?.();
    if (dirty || edit.progress) {
      // The project can return to this exact version later. Restore the
      // owner's edits then, without trapping them behind an old refresh error.
      onClose({ taskId, title, body, paths, references, addingReferences, checks, acceptance }, outdated ? "" : error);
    } else onClose();
  };
  // Keep this editor mounted while member settings temporarily has focus.
  useLayoutEffect(() => {
    const panel = dialog.current!;
    if (suspended) return;
    panel.showModal();
    return () => panel.close();
  }, [suspended]);
  useEffect(() => {
    if (error) dialog.current?.querySelector(".plan-dialog-error")?.scrollIntoView({ block:"nearest" });
  }, [error]);
  const save = async (reviewNow: boolean) => {
    if (busy || invalid || outdated) return;
    const lines = (value: string) => value.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
    const criteria = lines(acceptance);
    if (!title.trim() || !body.trim() || paths.some(p => !p.path.trim()) || (needsReferences && !lines(references).length)) {
      setError("请填写目标、方案内容和文件路径。");
      return;
    }
    if (!criteria.length && !checks.length) {
      setError("请填写可核对的验收条件");
      return;
    }
    if (paths.some(p => p.operation === "delete")) {
      setError("方案暂不支持删除文件，请移除该项或改为修改后再保存");
      return;
    }
    const automation: string[] = [];
    for (const check of checks) {
      const executable = check.executable.trim();
      const cwd = check.cwd.trim().replaceAll("\\", "/") || ".";
      if (!executable || (cwd !== "." && (/^[a-z]:/i.test(cwd) || /[*?]/.test(cwd) ||
          cwd.split("/").some(s => !s || s === "." || s === "..")))) {
        setError("请填写可执行程序和项目内的相对工作目录");
        return;
      }
      automation.push(JSON.stringify({ argv: [executable, ...check.args.split(/\r?\n/).filter(arg => arg.length > 0)], cwd }));
    }
    const next: ChatPlanDraft = {
      taskId: taskId || undefined, reviewNow: reviewNow && !pending, title: title.trim(), body: body.trim(),
      paths: paths.map((p,i) => ({ ...p, path: files[i].path })),
      references: inputs.paths,
      acceptance: [...criteria.map(text => "[独立审查] " + text), ...automation],
      visibility: message.audience ?? [],
    };
    setBusy(true); setError("");
    try { await onSave(next); onClose(); }
    catch (reason) { setError(planErrorMessage(reason)); }
    finally { setBusy(false); }
  };
  return (
    <dialog
      ref={dialog}
      className="plan-draft-dialog plan-editor"
      aria-labelledby="plan-draft-title"
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => {
        if (event.target === dialog.current && !busy) {
          close();
        }
      }}
    >
      <form className="plan-dialog-form" onSubmit={event => {
        event.preventDefault();
        const button = (event.nativeEvent as SubmitEvent).submitter;
        void save(canReview && button?.getAttribute("value") === "review");
      }}>
        <header className="plan-dialog-header">
          <div className="plan-dialog-head-text">
            <h2 id="plan-draft-title">{recovery ? "按最新版重做" : revision ? "确认返修方案" : "整理为方案"}</h2>
            {revision && <p className="plan-dialog-subtitle">{recovery
              ? "沿用原文件范围，从当前项目重新开始。保存后旧版将转入历史。"
              : "已合并批注。核对后保存为新一轮，原版本将无法再采纳。"}</p>}
          </div>
          <button
            type="button"
            className="btn btn-ghost plan-dialog-close"
            disabled={busy}
            onClick={close}
            aria-label="关闭"
            title="关闭 (Esc)"
          >
            <CloseIcon size={16} />
          </button>
        </header>

        <div className="plan-dialog-body">
          <fieldset className="plan-dialog-fieldset" disabled={busy || pending || outdated} onChange={() => { setDirty(true); setError(""); }}>
            <section className="plan-dialog-section">
              <div className="plan-target">
              <label className="plan-field-label">
                <span>目标</span>
                <input autoFocus required className="ctrl" value={title}
                  onChange={e => setTitle(e.target.value)} placeholder="这次要完成什么？" />
              </label>
              {(tasks.length > 0 || taskMissing) && <label className="plan-field-label">
                <span>归属任务</span>
                <select className="ctrl" value={taskId} disabled={!!revision?.taskId || !!edit.progress} onChange={e => setTaskId(e.target.value)}>
                  {taskMissing && <option value={taskId} disabled>原任务不可用</option>}
                  {!revision?.taskId && <option value="">{edit.progress?.taskId && !taskId ? "已关联 · " + edit.progress.title : "新建任务"}</option>}
                  {tasks.map(t => <option key={t.id} value={t.id}>{recovery
                    ? suggestTitle(t.label.replace(/^Direct Build(?::\s*|$)/i, "")) || "原任务"
                    : "追加轮次 · " + t.label}</option>)}
                </select>
              </label>}
              </div>
              {taskMissing && <div className="at-warning" role="alert">
                {revision?.taskId
                  ? "原任务已不可用，无法提交返修。请先复制要保留的内容，关闭后从项目任务检查原改动。"
                  : "这个任务已不可用，请重新选择归属任务。"}
              </div>}
              {taskCheck?.issue && <div className="at-warning" role="alert">
                {taskCheck.issue}
                {taskCheck.failed && <button type="button" className="btn btn-ghost btn-xs"
                  onClick={() => setRetry(n => n + 1)}>重新核对</button>}
              </div>}
              {edit.progress && !pending && !busy && !recovery && <span className="muted">
                {edit.progress.source?.id ? "已关联原消息，修改方案不会重发正文。" :
                  edit.progress.source ? "原消息尚未确认，重试将核对首次提交的正文。" :
                  "重试将沿用原任务。更换归属请放弃编辑后重新整理。"}
              </span>}
              <label className="plan-field-label">
                <textarea
                  aria-label="方案内容"
                  placeholder="补充想法和限制"
                  required
                  className={recovery ? "ctrl plan-recovery-content" : "ctrl"}
                  rows={recovery ? 9 : 3}
                  value={body}
                  onChange={e => setBody(e.target.value)}
                />
              </label>
            </section>

            <section className="plan-dialog-section">
              <div className="draft-files">
                <div className="row-between">
                  <span className="plan-field-heading">要改的文件</span>
                  {!recovery && <button
                    type="button"
                    className="btn btn-soft btn-xs"
                    onClick={() => { setDirty(true); setPaths([...paths, { path: "", operation: "modify" }]); }}
                  >
                    <PlusIcon size={13} />
                    <span>添加文件</span>
                  </button>}
                </div>
                <div className="draft-file-list">
                  {paths.map((entry, index) => (
                    <div key={index}>
                    <div className="draft-file-row">
                      <select
                        className="ctrl draft-op-select"
                        disabled={recovery}
                        aria-label={`文件操作 ${index + 1}`}
                        value={entry.operation}
                        onChange={e =>
                          setPaths(
                            paths.map((p, i) =>
                              i === index ? { ...p, operation: e.target.value as typeof p.operation } : p,
                            ),
                          )
                        }
                      >
                        <option value="modify">修改</option>
                        <option value="add">新增</option>
                        {entry.operation === "delete" && <option value="delete" disabled>删除（暂不支持）</option>}
                      </select>
                      <input
                        required
                        className="ctrl mono draft-path-input"
                        readOnly={recovery}
                        aria-label={`文件路径 ${index + 1}`}
                        placeholder="项目内的相对文件路径"
                        value={entry.path}
                        aria-invalid={!!files[index].error}
                        aria-describedby={files[index].error ? "file-error-" + index : undefined}
                        onChange={e => {
                          setError("");
                          editFile(index, pastedPaths(projectRoot, e.target.value, e.nativeEvent));
                        }}
                        onBlur={e => editFile(index, projectFile(projectRoot, e.target.value).path)}
                        onPaste={e => {
                          // Single-line inputs silently remove newlines during paste.
                          if (/[\r\n]/.test(e.clipboardData.getData("text/plain").trim())) {
                            e.preventDefault();
                            editFile(index, "");
                            setError("每行只能填写一个文件，请分别添加。");
                          }
                        }}
                      />
                      {!recovery && <button
                        type="button"
                        className="btn btn-ghost draft-remove-btn"
                        disabled={paths.length === 1}
                        aria-label={`移除文件 ${index + 1}`}
                        title={`移除文件 ${index + 1}`}
                        onClick={() => { setDirty(true); setPaths(paths.filter((_, i) => i !== index)); }}
                      >
                        <CloseIcon size={14} />
                      </button>}
                    </div>
                    {files[index].error && <p className="at-warning" role="alert" id={"file-error-" + index}>{files[index].error}</p>}
                    </div>
                  ))}
                </div>
              </div>
            </section>
            <section className="plan-dialog-section">
              <label className="plan-field-label">
                <span>验收条件</span>
                <textarea
                  required={!checks.length}
                  aria-label="验收条件"
                  className="ctrl"
                  rows={2}
                  placeholder="每行一个可检查的结果"
                  value={acceptance}
                  onChange={e => setAcceptance(e.target.value)}
                />
              </label>
              <div className="plan-extra">
                {!showReferences && !recovery && <button type="button" className="btn btn-ghost"
                  onClick={() => { setDirty(true); setAddingReferences(true); }}>添加参考文件</button>}
                <button type="button" className="btn btn-ghost"
                  onClick={() => { setDirty(true); setChecks([...checks, { executable: "", args: "", cwd: "" }]); }}>
                  添加自动化检查
                </button>
              </div>
              {showReferences && <label className="plan-field-label">
                <span>
                  参考文件{recovery ? "" : needsReferences ? "（至少一个已有文件）" : "（可选）"}
                </span>
                <textarea
                  ref={referenceInput}
                  readOnly={recovery}
                  required={needsReferences}
                  className="ctrl mono"
                  rows={2}
                  placeholder="每行一个已有文件或目录"
                  value={references}
                  aria-invalid={!!inputs.error}
                  onChange={e => setReferences(pastedPaths(projectRoot,e.target.value,e.nativeEvent))}
                  onBlur={e => setReferences(projectFiles(projectRoot, e.target.value).text)}
                />
                {inputs.error && <span className="at-warning" role="alert">{inputs.error}</span>}
              </label>}
              {checks.map((check, index) => (
                <fieldset className="plan-dialog-fieldset" key={index}>
                  <legend>自动化检查 {index + 1}</legend>
                  <label className="plan-field-label">可执行程序
                    <input className="ctrl" required placeholder="例如 node" value={check.executable}
                      onChange={e => editCheck(index, "executable", e.target.value)} />
                  </label>
                  <div className="plan-field-label">
                    <div className="plan-args-heading">
                      <label htmlFor={"check-args-" + index}>参数（每行一个）</label>
                      {scripts[index] && <div className="plan-script-hint">
                        <span className="at-warning" role="status" id={"check-hint-" + index}>
                          副本可能缺少 <b>{scripts[index]}</b>
                        </span>
                        <button type="button" className="btn btn-soft" onClick={() => addScript(scripts[index]!)}>
                          添加为只读参考
                        </button>
                      </div>}
                    </div>
                    <textarea id={"check-args-" + index} aria-describedby={scripts[index] ? "check-hint-" + index : undefined}
                      className="ctrl" rows={2} placeholder="例如 --test" value={check.args}
                      onChange={e => editCheck(index, "args", e.target.value)} />
                  </div>
                  <label className="plan-field-label">工作目录
                    <input className="ctrl" placeholder="默认使用副本根目录" value={check.cwd}
                      onChange={e => editCheck(index, "cwd", e.target.value)} />
                  </label>
                  <button type="button" className="btn btn-ghost"
                    onClick={() => { setDirty(true); setChecks(checks.filter((_, i) => i !== index)); }}>移除检查</button>
                </fieldset>
              ))}
            </section>
            {preview}
          </fieldset>

          {error && (
            <div role="alert" className="error plan-dialog-error">
              {error}
              {outdated && dirty && <p>刷新前请复制要保留的编辑内容。</p>}
              {pending && <p>暂未收到保存确认。重试将核对原方案，不会自动送审。</p>}
            </div>
          )}
        </div>

        <footer className="plan-dialog-footer">
          {message.audience?.length ? <span className="muted">保留原消息的可见范围</span> : null}
          {outdated ? <button type="button" className="btn btn-primary" onClick={close}>刷新审查</button> : <div className="btn-row">
            <button type="button" className="btn btn-soft" disabled={busy} onClick={() => pending ? close() : onClose()}>
              {pending ? "稍后处理" : dirty || edit.progress ? "放弃编辑" : "取消"}
            </button>
            <button type="submit" className={canReview ? "btn btn-soft" : "btn btn-primary"} disabled={busy || invalid}>
              {busy ? "保存中…" : error ? "重试保存" : "保存方案"}
            </button>
            {configured && !pending && <button type="submit" value="review" className="btn btn-primary" disabled={busy || invalid || !canReview}>
              保存并送审
            </button>}
          </div>}
        </footer>
      </form>
    </dialog>
  );
}
