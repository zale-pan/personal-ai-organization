import { useEffect, useRef } from "react";
import { CloseIcon } from "./Icons.tsx";
import { formatShortcut, isDesktopPlatform, isMacPlatform } from "../platform.ts";

export function ShortcutHelpDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.showModal();
    dialogRef.current?.focus();
    return () => {
      previous?.focus();
    };
  }, []);

  const shortcuts: Array<{ label: string; keys: string[] }> = [
    { label: "搜索对话、消息与任务", keys: [formatShortcut("K")] },
    { label: "切换最近访问的对话", keys: [isMacPlatform() ? "⌘⇧K" : "Ctrl+Shift+K"] },
    ...(isDesktopPlatform() ? [{ label: "预览最近对话，松开 Ctrl 切换", keys: ["Ctrl+Tab", "Ctrl+Shift+Tab"] }] : []),
    { label: "重命名左栏中聚焦的对话", keys: ["F2"] },
    { label: "输入框中暂存、继续或交换草稿", keys: [formatShortcut("S")] },
    { label: "在输入框复用提问", keys: [isMacPlatform() ? "⌥↑" : "Alt+↑"] },
    { label: "显示或隐藏左侧栏（桌面对话）", keys: [formatShortcut("B")] },
    { label: "查找当前对话、文件差异或代码 / 代码阅读时跳行", keys: [formatShortcut("F"), formatShortcut("G")] },
    { label: "查找时下一处 / 上一处", keys: ["Enter", "Shift+Enter"] },
    { label: "查找时下一条 / 上一条消息", keys: [formatShortcut("Enter"), isMacPlatform() ? "⌘⇧Enter" : "Ctrl+Shift+Enter"] },
    { label: "审阅时下一处 / 上一处改动", keys: ["F7", "Shift+F7"] },
    { label: "对话后退 / 前进", keys: ["Alt+←", "Alt+→"] },
    { label: "在当前对话中切换任务", keys: ["Alt+J"] },
    { label: "新建对话", keys: [formatShortcut("N")] },
    { label: "切换讨论与快速修改", keys: [formatShortcut(".")] },
    { label: "打开应用设置", keys: [formatShortcut(",")] },
    { label: "快捷键帮助", keys: [formatShortcut("/"), "?"] },
    { label: "发送消息 / 换行", keys: ["Enter", "Shift+Enter"] },
    { label: "展开编辑时换行 / 发送 / 收起", keys: ["Enter", formatShortcut("Enter"), "Esc"] },
    { label: "提及指定成员", keys: ["@"] },
  ];

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      className="plan-draft-dialog shortcut-help-dialog"
      aria-labelledby="shortcut-help-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div className="plan-dialog-form">
        <header className="plan-dialog-header">
          <div className="plan-dialog-head-text">
            <h2 id="shortcut-help-title">快捷键与模式说明</h2>
            <p className="plan-dialog-subtitle">搜索对话、查看任务和选择工作方式</p>
          </div>
          <button
            type="button"
            className="btn btn-ghost plan-dialog-close"
            onClick={onClose}
            aria-label="关闭"
            title="关闭 (Esc)"
          >
            <CloseIcon size={16} />
          </button>
        </header>

        <div className="plan-dialog-body">
          <section className="plan-dialog-section">
            <h3 className="plan-section-title">键盘快捷键</h3>
            <ul className="shortcut-list">
              {shortcuts.map((item) => (
                <li key={item.label} className="shortcut-row">
                  <span>{item.label}</span>
                  <span className="shortcut-keys">
                    {item.keys.map((key) => (
                      <kbd key={key} className="shortcut-key">
                        {key}
                      </kbd>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section className="plan-dialog-section">
            <h3 className="plan-section-title">工作方式</h3>
            <div className="shortcut-modes-grid">
              <div className="shortcut-mode-card">
                <strong>讨论</strong>
                <p>向成员提问或一起整理需求。讨论期间项目文件保持只读。</p>
              </div>
              <div className="shortcut-mode-card">
                <strong>快速修改</strong>
                <p>一位成员修改项目副本。结果未经独立验收，由你审查后决定是否采纳。</p>
              </div>
              <div className="shortcut-mode-card">
                <strong>会话流转</strong>
                <p>点击对话标题旁的「会话流转」，把结论和任务带到其他对话。也可以只流转一条消息。</p>
              </div>
            </div>
            <p className="muted">需要独立审核时，可在消息下方或草稿的「更多操作」中选择「整理为方案」。送审前要指定不同的实施人和审核人。</p>
          </section>
        </div>
      </div>
    </dialog>
  );
}
