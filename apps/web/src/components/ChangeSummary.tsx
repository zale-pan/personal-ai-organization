import { useState } from "react";
import "./ChangeSummary.css";

type FileChange = {
  path: string;
  status?: "added" | "modified" | "deleted";
  additions?: number;
  deletions?: number;
  unavailableReason?: string;
  truncated?: boolean;
  binary?: boolean;
};

const labels = { added: "新增", modified: "修改", deleted: "删除" };

// Receipts can cover a subset of the copy, or outlive its diff. Never
// attribute a change to the project just because it was proposed.
export function receiptFiles(files: FileChange[], paths: string[]): FileChange[] {
  const changes = new Map(files.map(file => [file.path, file]));
  return paths.map(path => changes.get(path) ?? { path });
}

function totals(files: FileChange[]) {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    if (file.unavailableReason || file.binary || file.truncated ||
        file.additions == null || file.deletions == null) return;
    added += file.additions;
    removed += file.deletions;
  }
  if (added || removed) return { added, removed };
}

function paths(files: FileChange[]) {
  return files.map(file => {
    const split = file.path.lastIndexOf("/") + 1;
    const note = file.unavailableReason ? "无法核对" : file.binary ? "二进制" : file.truncated ? "预览不全" : null;
    return <li key={file.path}>
      {file.status && <span className={`change-op ${file.status}`}>{labels[file.status]}</span>}
      <code title={file.path}>
        {split > 0 && <span className="change-folder">{file.path.slice(0, split)}</span>}
        <bdi>{file.path.slice(split)}</bdi>
      </code>
      {note && <span className="change-note" title={file.unavailableReason}>{note}</span>}
    </li>;
  });
}

export function ChangeSummary({ files, label, count = files.length }: {
  files: FileChange[];
  label: string;
  count?: number;
}) {
  const [showMore, setShowMore] = useState(false);
  if (!count) return null;
  const lines = files.length === count ? totals(files) : undefined;
  const limit = 3;
  return <div className="change-summary">
    <div className="change-totals">
      <strong>{label} {count} 个文件</strong>
      {lines && <span className="change-lines" aria-label={`新增 ${lines.added} 行，删除 ${lines.removed} 行`}>
        {!!lines.added && <span className="diff-stat-add">+{lines.added}</span>}
        {!!lines.removed && <span className="diff-stat-del">-{lines.removed}</span>}
      </span>}
    </div>
    {!!files.length && <div className="change-paths">
      <ul>{paths(files.slice(0, limit))}</ul>
      {files.length > limit && <details onToggle={event => setShowMore(event.currentTarget.open)}>
        <summary>另有 {files.length - limit} 个文件</summary>
        {showMore && <ul>{paths(files.slice(limit))}</ul>}
      </details>}
    </div>}
  </div>;
}
