import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { RecentProjectItem } from "../platform.ts";
import { AtelierLogo, FolderIcon } from "./Icons.tsx";
import "./WorkspaceWelcome.css";

export function WorkspaceWelcome({ desktop, busy, overlayOpen, recent, onChoose, onBind, onAssistant, children }: {
  desktop: boolean;
  busy: boolean;
  overlayOpen: boolean;
  recent: RecentProjectItem[];
  onChoose: () => void;
  onBind: (path: string, name?: string) => Promise<void>;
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
    <div className="welcome-page">
      <div className="unbound-brand">
        <AtelierLogo size={36} />
        <h2 className="unbound-title">Atelier</h2>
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
        <span className="unbound-recent-label">最近打开</span>
        <div className="unbound-recent-grid">
          {recent.slice(0, 4).map(item => {
            const name = item.name?.trim() || item.path.split(/[\\/]/).filter(Boolean).pop() || item.path;
            return <button key={item.path} type="button" className="unbound-recent-card" disabled={disabled}
              title={item.path} onClick={() => { setIssue(""); void onBind(item.path, item.name).catch(() => undefined); }}>
              <FolderIcon size={15} className="unbound-recent-icon" />
              <span className="unbound-recent-text">
                <span className="unbound-recent-name">{name}</span>
                <span className="unbound-recent-path mono">{item.path}</span>
              </span>
            </button>;
          })}
        </div>
      </div>}
    </div>
  </section>;
}
