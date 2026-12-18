import { useState } from "react";

export type ApplyHistory = { status: "available" | "partial" | "reverted"; paths: string[] };
export type RollbackHandler = (kind: "round" | "direct", id: string, paths: string[]) => Promise<void>;

export function RollbackAction({ history, id, kind, onRollback, disabled }: {
  history: ApplyHistory;
  id: string;
  kind: "round" | "direct";
  onRollback?: RollbackHandler;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (history.status === "reverted") return <span role="status">已回退 · {history.paths.length} 个文件</span>;
  if (!onRollback) return null;
  if (!open) return (
    <button className="btn btn-ghost" type="button" disabled={disabled} onClick={() => setOpen(true)}>
      {history.status === "partial" ? "回退已写入的文件" : "回退本次采纳"}
    </button>
  );
  return (
    <div className="rollback-confirm" role="group" aria-label="确认回退">
      <strong>恢复采纳前的内容？</strong>
      <p>本次新增的文件将被移除。采纳后另有修改时会停止回退。</p>
      <ul>{history.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
      <div className="btn-row">
        <button type="button" className="btn btn-danger-soft" disabled={disabled} onClick={async () => {
          setOpen(false);
          await onRollback(kind, id, history.paths);
        }}>确认回退</button>
        <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>取消</button>
      </div>
    </div>
  );
}
