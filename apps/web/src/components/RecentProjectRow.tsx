import type { RecentProjectItem } from "../platform.ts";
import { CloseIcon, FolderIcon } from "./Icons.tsx";
import "./RecentProjectRow.css";

export function recentKey(item?: RecentProjectItem) {
  return item && JSON.stringify([item.path, item.projectId ?? null]);
}

function displayPath(item: RecentProjectItem, recent: RecentProjectItem[]) {
  const peers = recent.filter(p => p.path !== item.path && p.name === item.name);
  if (!peers.length) return item.path;
  const parts = item.path.split(/[\\/]/);
  const separator = item.path.includes("\\") ? "\\" : "/";
  for (let count = 2; count < parts.length; count++) {
    const suffix = parts.slice(-count).join(separator);
    if (peers.every(p => !p.path.toLowerCase().endsWith(separator + suffix.toLowerCase()))) return "…" + separator + suffix;
  }
  return item.path;
}

export function RecentProjectRow({ item, recent, welcome, active, busy, open, remove }: {
  item: RecentProjectItem;
  recent: RecentProjectItem[];
  welcome?: boolean;
  active?: boolean;
  busy: boolean;
  open: () => void;
  remove?: () => Promise<void>;
}) {
  const prefix = welcome ? "unbound-recent" : "nav-recent";
  const name = item.name?.trim() || item.path.split(/[\\/]/).filter(Boolean).pop() || item.path;
  return <div className="recent-project-row">
    <button type="button" className={welcome ? "unbound-recent-card" : "nav-recent-item" + (active ? " kbd-active" : "")}
      title={item.path} disabled={busy} onClick={open}>
      <FolderIcon size={welcome ? 15 : 14} className={prefix + "-icon"} />
      <span className={prefix + "-text"}>
        <span className={prefix + "-name"}>{name}</span>
        <span className={prefix + "-path mono"} title={item.path}>{displayPath(item, recent)}</span>
      </span>
    </button>
    {remove && <button type="button" className="recent-project-remove" disabled={busy}
      aria-label={"从最近移除 " + item.path} title="从最近移除，保留项目和草稿"
      onClick={event => {
        const row = event.currentTarget.parentElement!;
        const next = (row.nextElementSibling ?? row.previousElementSibling)?.querySelector("button")
          ?? row.closest("details")?.querySelector("summary") ?? row.closest(".workspace-welcome")?.querySelector("button");
        void remove().then(() => {
          requestAnimationFrame(() => { if (!row.isConnected && document.activeElement === document.body) next?.focus(); });
        });
      }}><CloseIcon size={14} /></button>}
  </div>;
}
