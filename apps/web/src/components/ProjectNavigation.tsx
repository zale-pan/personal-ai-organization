import { useEffect, useRef, useState } from "react";
import { isDesktopPlatform, pickNativeDirectory, type RecentProjectItem } from "../platform.ts";

interface RoleSummary {
  id: string;
  name: string;
  kind: string;
}

export function ProjectNavigation({
  open,
  currentName,
  currentRoot,
  currentMode,
  recentProjects,
  corruptWarning,
  viewer,
  roles,
  busy,
  onClose,
  onSwitchProject,
  onViewerChange,
  onOpenSettingsTab,
}: {
  open: boolean;
  currentName: string;
  currentRoot: string;
  currentMode: "read-write" | "restored-read-only" | null;
  recentProjects: RecentProjectItem[];
  corruptWarning: string | null;
  viewer: string;
  roles: RoleSummary[];
  busy: boolean;
  onClose: () => void;
  onSwitchProject: (projectPath: string, name?: string) => Promise<void>;
  onViewerChange: (viewer: string) => void;
  onOpenSettingsTab: (tab: "members" | "tasks" | "queue" | "storage") => void;
}) {
  const [manualPath, setManualPath] = useState("");
  const [manualName, setManualName] = useState("");
  const [navError, setNavError] = useState("");
  const [switching, setSwitching] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const desktop = isDesktopPlatform();

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleOpenPath = async (targetPath: string, name?: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) {
      setNavError("请输入或选择有效的项目目录路径");
      return;
    }
    if (busy) {
      setNavError("当前存在活动任务，已阻止切换项目，请先完成或取消当前任务。");
      return;
    }
    setNavError("");
    setSwitching(true);
    try {
      await onSwitchProject(trimmed, name?.trim() || undefined);
      setManualPath("");
      setManualName("");
      onClose();
    } catch (reason) {
      setNavError(reason instanceof Error ? reason.message : "切换项目失败");
    } finally {
      setSwitching(false);
    }
  };

  const handleNativePick = async () => {
    if (busy) {
      setNavError("当前存在活动任务，已阻止切换项目。");
      return;
    }
    setNavError("");
    const picked = await pickNativeDirectory("project");
    if (!picked.ok) {
      setNavError(picked.message || "目录选择失败");
      return;
    }
    if (picked.cancelled || !picked.path) {
      return;
    }
    await handleOpenPath(picked.path);
  };

  return (
    <>
      <div className="nav-backdrop" onClick={onClose} aria-hidden="true" />
      <aside className="float-nav-drawer" role="dialog" aria-modal="true" aria-label="项目与工作区导航">
        <div className="nav-section">
          <div className="nav-section-head">
            <span>Personal AI Organization</span>
            <button ref={closeRef} type="button" className="btn btn-ghost" onClick={onClose} aria-label="关闭项目导航">
              ✕
            </button>
          </div>
          <div className="nav-item active">
            <span>
              {currentName} {currentMode === "restored-read-only" ? "（恢复只读）" : ""}
            </span>
            <span className="nav-item-sub mono">{currentRoot}</span>
          </div>
          {corruptWarning && (
            <div className="error" role="alert">
              {corruptWarning}
            </div>
          )}
          {navError && (
            <div className="error" role="alert">
              {navError}
            </div>
          )}
        </div>

        <div className="nav-section">
          <div className="nav-section-head">
            <span>打开 / 切换项目</span>
            {desktop && (
              <button
                type="button"
                className="btn btn-soft"
                disabled={switching || busy}
                onClick={() => void handleNativePick()}
              >
                选择本地目录
              </button>
            )}
          </div>
          {recentProjects.length > 0 && (
            <div className="nav-recent-list" aria-label="最近项目列表">
              {recentProjects.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  className="nav-item"
                  disabled={switching}
                  onClick={() => void handleOpenPath(item.path, item.name)}
                >
                  <span>{item.name}</span>
                  <span className="nav-item-sub mono">{item.path}</span>
                </button>
              ))}
            </div>
          )}
          <div className="nav-manual-open">
            <input
              type="text"
              className="ctrl"
              aria-label="switch-project-path"
              placeholder="输入项目目录绝对路径"
              disabled={switching}
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
            />
            <input
              type="text"
              className="ctrl"
              aria-label="switch-project-name"
              placeholder="项目名称（可选）"
              disabled={switching}
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={switching || !manualPath.trim()}
              onClick={() => void handleOpenPath(manualPath, manualName)}
            >
              {switching ? "切换中…" : "打开或初始化目录"}
            </button>
          </div>
        </div>

        <div className="nav-section">
          <div className="nav-section-head">
            <span>消息视角</span>
          </div>
          <select
            className="ctrl"
            aria-label="viewer-nav"
            value={viewer}
            onChange={(e) => onViewerChange(e.target.value)}
          >
            <option value="owner">群主视角（全局可决策）</option>
            {roles.map((r) => (
              <option key={r.id} value={r.id}>
                角色视角：{r.name}
              </option>
            ))}
          </select>
        </div>

        <div className="nav-section">
          <div className="nav-section-head">
            <span>群设置分区</span>
          </div>
          <div className="chip-wrap">
            <button type="button" className="soft-chip" onClick={() => { onClose(); onOpenSettingsTab("members"); }}>
              成员与协作 ({roles.length})
            </button>
            <button type="button" className="soft-chip" onClick={() => { onClose(); onOpenSettingsTab("tasks"); }}>
              任务流程
            </button>
            <button type="button" className="soft-chip" onClick={() => { onClose(); onOpenSettingsTab("queue"); }}>
              执行与恢复
            </button>
            <button type="button" className="soft-chip" onClick={() => { onClose(); onOpenSettingsTab("storage"); }}>
              备份与空间
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
