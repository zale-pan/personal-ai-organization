import { useEffect, useRef, useState } from "react";
import type { ConversationItem } from "../types.ts";
import { CloseIcon } from "./Icons.tsx";

export interface HandoffSubmitPayload {
  requestId: string;
  toConversationId?: string | null;
  targetTitle?: string;
  mode?: "plan" | "build";
  content: string;
  taskId?: string;
  sourceMessageIds?: string[];
}

interface HandoffDraft { content: string; sourceMessageIds?: string[] }

export function HandoffDialog({
  tasks,
  suggestedTaskId,
  digestForTask,
  fromConversation,
  otherConversations,
  initialContent,
  sourceMessageIds,
  onClose,
  onSubmit,
}: {
  tasks: { id: string; label: string }[];
  suggestedTaskId?: string;
  digestForTask: (id: string, signal: AbortSignal) => Promise<HandoffDraft>;
  fromConversation: ConversationItem;
  otherConversations: ConversationItem[];
  initialContent: string;
  sourceMessageIds?: string[];
  onClose: () => void;
  onSubmit: (payload: HandoffSubmitPayload) => Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const sourceId = useRef(fromConversation.id);
  const submitting = useRef(false);
  const attempts = useRef(new Map<string, string>());
  const defaultNewTitle = `${fromConversation.title}（续）`;
  const [targetKind, setTargetKind] = useState<"new" | "existing">("new");
  const [targetTitle, setTargetTitle] = useState(() => defaultNewTitle);
  const [targetMode, setTargetMode] = useState<"plan" | "build">(
    () => (suggestedTaskId || fromConversation.mode === "build" ? "plan" : "build"),
  );
  const [existingModeChoice, setExistingModeChoice] = useState<"keep" | "plan" | "build">("keep");
  const [selectedExistingId, setSelectedExistingId] = useState(
    () => otherConversations[0]?.id ?? "",
  );
  const [taskId, setTaskId] = useState(() => tasks.find(t => t.id === suggestedTaskId)?.id ?? "");
  const [drafts, setDrafts] = useState(() =>
    new Map<string, HandoffDraft>([["", {content: initialContent, sourceMessageIds}]]));
  const current = drafts.get(taskId);
  const content = current?.content ?? "";
  // Keep the source pinned to this dialog. A task may have no messages in the
  // current page, and a late response must never replace a draft being edited.
  const readDigest = useRef(digestForTask);
  const [loadFailure, setLoadFailure] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (current) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readDigest.current(taskId, signal).then(draft => {
      if (!signal.aborted) setDrafts(values => new Map(values).set(taskId, draft));
    }, () => {
      if (!signal.aborted) setLoadFailure("未能读取该任务的交接内容。");
    });
    return () => controller.abort();
  }, [taskId, current, retry]);
  const selectTask = (id: string) => {
    setLoadFailure("");
    setError("");
    setTaskId(id);
    if (id) setTargetMode("plan");
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const hasOtherConversations = otherConversations.length > 0;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.showModal();
    return () => {
      previous?.focus();
    };
  }, []);

  const handleSubmit = async () => {
    if (submitting.current || !current) return;
    if (sourceId.current !== fromConversation.id) {
      setError("当前对话已变更，请关闭后重新流转。");
      return;
    }
    const trimmedContent = content.trim();
    if (!trimmedContent) {
      setError("请输入要流转的内容");
      return;
    }
    if (targetKind === "existing" && !selectedExistingId) {
      setError("请选择目标对话");
      return;
    }

    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const payload: Omit<HandoffSubmitPayload, "requestId"> =
        targetKind === "existing"
          ? {
              toConversationId: selectedExistingId,
              ...(existingModeChoice !== "keep" ? { mode: existingModeChoice } : {}),
              content: trimmedContent,
              sourceMessageIds: current.sourceMessageIds,
            }
          : {
              toConversationId: null,
              targetTitle: targetTitle.trim() || defaultNewTitle,
              mode: targetMode,
              content: trimmedContent,
              sourceMessageIds: current.sourceMessageIds,
            };
      if (taskId) payload.taskId = taskId;
      // The first write may have committed even if its response was lost.
      // IDs live only for this open dialog and are keyed on the exact payload.
      const key = JSON.stringify(payload);
      const requestId = attempts.current.get(key) ?? crypto.randomUUID();
      attempts.current.set(key, requestId);
      await onSubmit({ ...payload, requestId });
      onClose();
    } catch (reason) {
      setError(reason instanceof TypeError
        ? "未能确认流转结果。保留原内容重试可避免重复发送。"
        : reason instanceof Error ? reason.message : "会话流转失败");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="plan-draft-dialog handoff-dialog"
      aria-labelledby="handoff-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current && !busy) {
          onClose();
        }
      }}
    >
      <form
        className="plan-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <header className="plan-dialog-header">
          <div className="plan-dialog-head-text">
            <h2 id="handoff-dialog-title">会话流转</h2>
            <p className="plan-dialog-subtitle">
              {current?.sourceMessageIds?.length
                ? `已带入 ${current.sourceMessageIds.length} 条消息，可编辑后转到其他对话。原对话会保留。`
                : "可以手写交接内容，也可以从消息下方点「流转」。原对话会保留。"}
            </p>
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
          <fieldset className="plan-dialog-fieldset" disabled={busy}>
            {tasks.length > 0 && (
              <label className="plan-field-label">
                <span>关联任务</span>
                <select className="ctrl" value={taskId} onChange={e => selectTask(e.target.value)}>
                  <option value="">只传递内容</option>
                  {tasks.map(t => <option key={t.id} value={t.id}>继续任务 · {t.label}</option>)}
                </select>
                {taskId && <small>两个对话共享同一任务和进度。流转不会启动实施。</small>}
              </label>
            )}
            <section className="plan-dialog-section">
              <h3 className="plan-section-title">流转目标</h3>
              <div className="mode-segmented handoff-segmented" role="radiogroup" aria-label="流转目标方式">
                <label className={`mode-seg-btn handoff-seg-radio ${targetKind === "new" ? "active" : ""}`}>
                  <input
                    type="radio"
                    name="handoff-target-kind"
                    value="new"
                    checked={targetKind === "new"}
                    onChange={() => setTargetKind("new")}
                  />
                  <span>新建对话</span>
                </label>
                <label
                  className={`mode-seg-btn handoff-seg-radio ${targetKind === "existing" ? "active" : ""} ${!hasOtherConversations ? "disabled" : ""}`}
                >
                  <input
                    type="radio"
                    name="handoff-target-kind"
                    value="existing"
                    disabled={!hasOtherConversations}
                    checked={targetKind === "existing"}
                    onChange={() => setTargetKind("existing")}
                  />
                  <span>发送到已有对话</span>
                </label>
              </div>

              {targetKind === "new" ? (
                <div className="handoff-new-fields">
                  <label className="plan-field-label">
                    <span>新对话标题</span>
                    <input
                      type="text"
                      className="ctrl"
                      value={targetTitle}
                      onChange={(e) => setTargetTitle(e.target.value)}
                      placeholder={defaultNewTitle}
                    />
                  </label>
                  <div className="plan-field-label">
                    <span>目标模式</span>
                    <div className="mode-segmented handoff-segmented" role="radiogroup" aria-label="目标对话模式">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={targetMode === "plan"}
                        className={`mode-seg-btn ${targetMode === "plan" ? "active" : ""}`}
                        onClick={() => setTargetMode("plan")}
                      >
                        讨论
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={targetMode === "build"}
                        className={`mode-seg-btn mode-build ${targetMode === "build" ? "active" : ""}`}
                        onClick={() => setTargetMode("build")}
                      >
                        快速修改
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="handoff-new-fields">
                  <label className="plan-field-label">
                    <span>选择已有对话</span>
                    <select
                      className="ctrl"
                      value={selectedExistingId}
                      onChange={(e) => setSelectedExistingId(e.target.value)}
                      disabled={!hasOtherConversations}
                    >
                      {otherConversations.map((conv) => (
                        <option key={conv.id} value={conv.id}>
                          {conv.title} [{conv.mode === "build" ? "快速修改" : "讨论"}] · {conv.messageCount} 条
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="plan-field-label">
                    <span>目标模式</span>
                    <div className="mode-segmented handoff-segmented" role="radiogroup" aria-label="已有对话目标模式">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={existingModeChoice === "keep"}
                        className={`mode-seg-btn ${existingModeChoice === "keep" ? "active" : ""}`}
                        onClick={() => setExistingModeChoice("keep")}
                      >
                        保持目标原模式
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={existingModeChoice === "plan"}
                        className={`mode-seg-btn ${existingModeChoice === "plan" ? "active" : ""}`}
                        onClick={() => setExistingModeChoice("plan")}
                      >
                        切换为讨论
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={existingModeChoice === "build"}
                        className={`mode-seg-btn mode-build ${existingModeChoice === "build" ? "active" : ""}`}
                        onClick={() => setExistingModeChoice("build")}
                      >
                        切换为快速修改
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>

            <section className="plan-dialog-section">
              <div className="row-between">
                <label className="plan-section-title" htmlFor="handoff-content-textarea">
                  交接内容
                </label>
                <span className="muted handoff-editable-hint">{current ? "可编辑" : loadFailure ? "" : "读取中…"}</span>
              </div>
              {loadFailure && <div role="alert" className="error">
                {loadFailure}
                <button type="button" className="btn btn-soft" onClick={() => { setLoadFailure(""); setRetry(n => n + 1); }}>重试</button>
              </div>}
              <textarea
                id="handoff-content-textarea"
                required
                className="ctrl handoff-content-input"
                rows={8}
                value={content}
                disabled={!current}
                onChange={e => setDrafts(new Map(drafts).set(taskId, { ...current, content: e.target.value }))}
                placeholder="整理需要交给目标对话的定稿结论、约束与下一步任务…"
              />
            </section>
          </fieldset>

          {error && (
            <div role="alert" className="error plan-dialog-error">
              {error}
            </div>
          )}
        </div>

        <footer className="plan-dialog-footer">
          <span className="muted handoff-source-hint" title={fromConversation.title}>
            来源：{fromConversation.title}
          </span>
          <div className="btn-row">
            <button type="button" className="btn btn-soft" disabled={busy} onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy || !content.trim()}>
              {busy ? "流转中…" : "确认流转并切换"}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}
