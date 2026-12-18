import { useState } from "react";

export function TaskDraftTools({ tasks, createTask, createRound, taskId, onTask }: {
  tasks: { id: string; title: string; synthetic?: boolean }[];
  createTask: (title: string, dependsOn: string[]) => Promise<void>;
  createRound: (taskId: string, title: string) => Promise<void>;
  taskId: string;
  onTask: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const choices = tasks;
  const run = async (form: HTMLFormElement, isRound: boolean) => {
    if (busy) return;
    const values = new FormData(form);
    const title = String(values.get("title") ?? "").trim();
    if (!title) return;
    setBusy(true);
    setError("");
    try {
      if (isRound) await createRound(taskId, title);
      else await createTask(title, values.getAll("dependency").map(String));
      form.reset();
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
    } finally { setBusy(false); }
  };
  return <details className="soft-card soft-fold task-draft-tools">
    <summary>手动规划任务与依赖</summary>
    <div className="fold-body">
      <form onSubmit={e => { e.preventDefault(); void run(e.currentTarget, false); }}>
        <input required className="ctrl" aria-label="task-title" name="title" placeholder="任务名称" />
        {choices.length > 0 && <div className="dep-picker">前置任务（可选）
          {choices.map(t => <label key={t.id}><input type="checkbox" name="dependency" value={t.id} /> {t.title}</label>)}
        </div>}
        <button disabled={busy} className="btn btn-soft" type="submit">创建草稿任务</button>
      </form>
      {choices.length > 0 && <form onSubmit={e => { e.preventDefault(); void run(e.currentTarget, true); }}>
        <select className="ctrl" required aria-label="round-task" value={taskId} onChange={e => onTask(e.target.value)}>
          <option value="">选择归属任务</option>
          {choices.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
        <input required className="ctrl" name="title" aria-label="round-title" placeholder="轮次名称" />
        <button disabled={busy || !taskId} type="submit" className="btn btn-soft">创建轮次</button>
      </form>}
      <p className="meta">手动规划只登记任务和轮次。切换到「整个项目」查看全部任务。</p>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  </details>;
}
