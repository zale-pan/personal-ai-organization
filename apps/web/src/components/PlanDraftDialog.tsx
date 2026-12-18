import { useEffect, useRef, useState } from "react";
import type { TimelineMessage } from "./ChatTimeline.tsx";
import { CloseIcon, PlusIcon } from "./Icons.tsx";

import type { ReviewDraft } from "../../../../packages/contracts/review.ts";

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

export interface ChatPlanDraft {
  taskId?: string;
  reviewNow?: boolean;
  requestId: string;
  title: string;
  body: string;
  paths: Array<{ path: string; operation: "add" | "modify" | "delete" }>;
  references: string[];
  acceptance: string[];
  visibility: string[];
}

export function PlanDraftDialog({ message, revision, preview, tasks, suggestedTaskId, canReview = false, onClose, onSave }: {
  canReview?: boolean;
  revision?: ReviewDraft;
  preview?: React.ReactNode;
  tasks: {id: string; label: string}[];
  suggestedTaskId?: string;
  message: TimelineMessage;
  onClose: () => void;
  onSave: (draft: ChatPlanDraft) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const submitted = useRef<ChatPlanDraft | null>(null);
  const [taskId, setTaskId] = useState(() => revision?.taskId ?? tasks.find(t => t.id === suggestedTaskId)?.id ?? "");
  const [title, setTitle] = useState(() => revision?.title ?? message.body.trim().split(/\r?\n/)[0].slice(0, 60));
  const [body, setBody] = useState(message.body);
  const [paths, setPaths] = useState<ChatPlanDraft["paths"]>(revision?.paths ?? [{ path: "", operation: "modify" }]);
  const [references, setReferences] = useState(revision?.references.join("\n") ?? "");
  const [acceptance, setAcceptance] = useState(()=>restoreCriteria(revision).manual);
  const [checks, setChecks] = useState<Array<{ executable: string; args: string; cwd: string }>>(()=>restoreCriteria(revision).checks);
  const editCheck = (index: number, field: "executable" | "args" | "cwd", value: string) => {
    setChecks(checks.map((check, i) => i === index ? { ...check, [field]: value } : check));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => { previous?.focus(); };
  }, []);
  const save = async (reviewNow: boolean) => {
    if (busy) return;
    const lines = (value: string) => value.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
    const criteria = lines(acceptance);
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
      taskId: taskId || undefined, requestId: crypto.randomUUID(), title: title.trim(), body: body.trim(),
      paths: paths.map(p => ({ ...p, path: p.path.trim().replaceAll("\\", "/") })),
      references: lines(references),
      acceptance: [...criteria.map(text => "[独立审查] " + text), ...automation],
      visibility: message.audience ?? [],
    };
    if (submitted.current && JSON.stringify({ ...submitted.current, requestId: "" }) === JSON.stringify({ ...next, requestId: "" })) {
      next.requestId = submitted.current.requestId;
    }
    submitted.current = next;
    setBusy(true); setError("");
    try { await onSave({ ...submitted.current, reviewNow }); onClose(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "方案保存失败"); }
    finally { setBusy(false); }
  };
  return (
    <dialog
      ref={dialog}
      className="plan-draft-dialog"
      aria-labelledby="plan-draft-title"
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
      onClick={event => {
        if (event.target === dialog.current && !busy) {
          onClose();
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
            <h2 id="plan-draft-title">{revision ? "确认返修方案" : "整理为方案"}</h2>
            <p className="plan-dialog-subtitle">{revision ? "批注已合并。请复核范围和命令，保存后进入新轮次。" : "保存方案不会修改文件。送审前需指定两位 AI 成员，一位负责实施，另一位独立审核。"}</p>
          </div>
          <button
            type="button"
            className="btn btn-ghost plan-dialog-close"
            disabled={busy}
            onClick={onClose}
            aria-label="关闭"
            title="关闭 (Esc)"
          >
            <CloseIcon size={16} />
          </button>
        </header>

        <div className="plan-dialog-body">
          {preview}
          <fieldset className="plan-dialog-fieldset" disabled={busy}>
            <section className="plan-dialog-section">
              <h3 className="plan-section-title">基本信息</h3>
              {tasks.length > 0 && <label className="plan-field-label">
                <span>归属任务</span>
                <select className="ctrl" value={taskId} disabled={!!revision?.taskId} onChange={e => setTaskId(e.target.value)}>
                  {!revision?.taskId && <option value="">新建任务</option>}
                  {tasks.map(t => <option key={t.id} value={t.id}>追加轮次 · {t.label}</option>)}
                </select>
              </label>}
              <label className="plan-field-label">
                <span>目标</span>
                <input
                  autoFocus
                  required
                  className="ctrl"
                  value={title}
                  onChange={e => setTitle(e.target.value)}
                  placeholder="这次要完成什么？"
                />
              </label>
              <label className="plan-field-label">
                <span>方案内容</span>
                <textarea
                  required
                  className="ctrl"
                  rows={5}
                  value={body}
                  onChange={e => setBody(e.target.value)}
                />
              </label>
            </section>

            <section className="plan-dialog-section">
              <h3 className="plan-section-title">文件范围与参考</h3>
              <div className="draft-files">
                <div className="row-between">
                  <span className="plan-field-heading">文件范围</span>
                  <button
                    type="button"
                    className="btn btn-soft btn-xs"
                    onClick={() => setPaths([...paths, { path: "", operation: "modify" }])}
                  >
                    <PlusIcon size={13} />
                    <span>添加文件</span>
                  </button>
                </div>
                <div className="draft-file-list">
                  {paths.map((entry, index) => (
                    <div className="draft-file-row" key={index}>
                      <select
                        className="ctrl draft-op-select"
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
                        aria-label={`文件路径 ${index + 1}`}
                        placeholder="项目内的相对文件路径"
                        value={entry.path}
                        onChange={e =>
                          setPaths(paths.map((p, i) => (i === index ? { ...p, path: e.target.value } : p)))
                        }
                      />
                      <button
                        type="button"
                        className="btn btn-ghost draft-remove-btn"
                        disabled={paths.length === 1}
                        aria-label={`移除文件 ${index + 1}`}
                        title={`移除文件 ${index + 1}`}
                        onClick={() => setPaths(paths.filter((_, i) => i !== index))}
                      >
                        <CloseIcon size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
              <label className="plan-field-label">
                <span>
                  参考文件{paths.every(p => p.operation === "add") ? "（至少一个已有文件）" : "（可选）"}
                </span>
                <textarea
                  required={paths.every(p => p.operation === "add")}
                  className="ctrl mono"
                  rows={2}
                  placeholder="每行一个已有文件或目录"
                  value={references}
                  onChange={e => setReferences(e.target.value)}
                />
              </label>
            </section>

            <section className="plan-dialog-section">
              <h3 className="plan-section-title">验收条件</h3>
              <textarea
                required={!checks.length}
                aria-label="验收条件"
                className="ctrl"
                rows={3}
                placeholder="每行一个可检查的结果"
                value={acceptance}
                onChange={e => setAcceptance(e.target.value)}
              />
              <small className="meta">至少填写一项验收条件或添加一项自动化检查。审核人会独立复核结果。</small>
              {checks.map((check, index) => (
                <fieldset className="plan-dialog-fieldset" key={index}>
                  <legend>自动化检查 {index + 1}</legend>
                  <label className="plan-field-label">可执行程序
                    <input className="ctrl" required placeholder="例如 node" value={check.executable}
                      onChange={e => editCheck(index, "executable", e.target.value)} />
                  </label>
                  <label className="plan-field-label">参数（每行一个）
                    <textarea className="ctrl" rows={2} placeholder="例如 --test" value={check.args}
                      onChange={e => editCheck(index, "args", e.target.value)} />
                  </label>
                  <label className="plan-field-label">工作目录
                    <input className="ctrl" placeholder="默认使用副本根目录" value={check.cwd}
                      onChange={e => editCheck(index, "cwd", e.target.value)} />
                  </label>
                  <button type="button" className="btn btn-ghost"
                    onClick={() => setChecks(checks.filter((_, i) => i !== index))}>移除检查</button>
                </fieldset>
              ))}
              <button type="button" className="btn btn-soft"
                onClick={() => setChecks([...checks, { executable: "", args: "", cwd: "" }])}>
                添加自动化检查
              </button>
            </section>
          </fieldset>

          {error && (
            <div role="alert" className="error plan-dialog-error">
              {error}
              <p>已完成的步骤会保留，重试不会重复创建任务。</p>
            </div>
          )}
        </div>

        <footer className="plan-dialog-footer">
          <span className="muted">
            {message.audience?.length ? "保留原消息的可见范围" : "对项目成员可见"}
          </span>
          <div className="btn-row">
            <button type="button" className="btn btn-soft" disabled={busy} onClick={onClose}>
              取消
            </button>
            <button type="submit" className={canReview ? "btn btn-soft" : "btn btn-primary"} disabled={busy}>
              {busy ? "保存中…" : error ? "重试保存" : "保存方案"}
            </button>
            {canReview && <button type="submit" value="review" className="btn btn-primary" disabled={busy}>
              保存并送审
            </button>}
          </div>
        </footer>
      </form>
    </dialog>
  );
}
