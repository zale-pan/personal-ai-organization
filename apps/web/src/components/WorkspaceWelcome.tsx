import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { RecentProjectItem } from "../platform.ts";
import { FolderIcon } from "./Icons.tsx";
import { FoldedSheet } from "./StudioMarks.tsx";
import "./WorkspaceWelcome.css";
import { RecentProjectRow, recentKey } from "./RecentProjectRow.tsx";

export function WorkspaceWelcome({ desktop, busy, overlayOpen, recent, onChoose, onBind, onAssistant, onRemoveRecent, children }: {
  desktop: boolean;
  busy: boolean;
  overlayOpen: boolean;
  recent: RecentProjectItem[];
  onRemoveRecent?: (item: RecentProjectItem) => Promise<void>;
  onChoose: () => void;
  onBind: (path: string, name?: string, expectedProjectId?: string | null) => Promise<void>;
  onAssistant: () => void;
  children: ReactNode;
}) {
  const [dragging, setDragging] = useState(false);
  const [checking, setChecking] = useState(false);
  const [issue, setIssue] = useState("");
  const bind = useRef(onBind);
  useLayoutEffect(() => { bind.current = onBind; }, [onBind]);
  const canDrop = desktop && !!window.desktopAPI?.onProjectDrop;
  const accept = canDrop && !busy && !overlayOpen;
  const disabled = busy || checking;
  useEffect(() => {
    if (!desktop) return;
    // Suppress the browser's file navigation only on the desktop welcome page.
    const prevent = (event: DragEvent) => event.preventDefault();
    window.addEventListener("dragover", prevent);
    window.addEventListener("drop", prevent);
    return () => {
      window.removeEventListener("dragover", prevent);
      window.removeEventListener("drop", prevent);
    };
  }, [desktop]);
  useLayoutEffect(() => {
    if (!accept) {
      setChecking(false);
      setDragging(false);
      return;
    }
    return window.desktopAPI?.onProjectDrop?.(event => {
      setDragging(false);
      setIssue("");
      if ("checking" in event) { setChecking(true); return; }
      setChecking(false);
      if (!event.ok || !event.path) { setIssue(event.message || "请拖入一个本地项目文件夹。"); return; }
      void bind.current(event.path).catch(() => undefined);
    });
  }, [accept]);
  return <section className="workspace-welcome" data-project-drop={accept ? "" : undefined}
    data-dragging={dragging || undefined} aria-label="打开项目"
    onDragOver={event => {
      if (!accept || checking) return;
      event.preventDefault();
      const files = event.dataTransfer.types.includes("Files");
      event.dataTransfer.dropEffect = files ? "copy" : "none";
      setDragging(files);
    }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
    onDrop={() => setDragging(false)}>
    <div className="welcome-page" data-recent={recent.length > 0 || undefined}>
      <div className="unbound-brand">
        <div className="welcome-figure" aria-hidden="true"><FoldedSheet /></div>
        <h2 className="unbound-title">Atelier</h2>
        {!recent.length && <p>和 AI 在项目副本中协作，审阅后再采纳改动。</p>}
      </div>
      {desktop ? <div className="welcome-actions">
        <button type="button" className="btn btn-primary unbound-open-pill" disabled={disabled}
          onClick={() => { setIssue(""); onChoose(); }}>
          <FolderIcon size={16} />
          {busy ? "正在打开…" : "打开项目目录"}
        </button>
        <button type="button" className="btn btn-soft welcome-assistant" aria-haspopup="dialog"
          disabled={disabled} onClick={() => { setIssue(""); onAssistant(); }}>
          <span aria-hidden="true" className="da-orbit" />找助手
        </button>
      </div> : children}
      {canDrop && (issue ? <p className="welcome-note error" role="alert">{issue}</p> :
        <p className="welcome-note" role="status">
          {checking ? "正在检查文件夹…" : dragging ? "松开即可打开项目" : "也可以把项目文件夹拖到这里"}
        </p>)}
      {recent.length > 0 && <div className="unbound-recent" aria-label="最近项目">
        <h3 className="unbound-recent-label">最近打开</h3>
        <div className="unbound-recent-grid">
          {recent.slice(0, 4).map(item => <RecentProjectRow key={recentKey(item)} item={item} recent={recent}
            welcome busy={disabled} remove={onRemoveRecent && (() => onRemoveRecent(item))}
            open={() => { setIssue(""); void onBind(item.path, item.name, item.projectId ?? null).catch(() => undefined); }} />)}
        </div>
      </div>}
    </div>
  </section>;
}
