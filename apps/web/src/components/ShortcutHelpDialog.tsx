import { useEffect, useRef } from "react";
import { CloseIcon } from "./Icons.tsx";
import { formatShortcut } from "../platform.ts";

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
    { label: "搜索对话与任务", keys: [formatShortcut("K")] },
    { label: "查找当前对话", keys: [formatShortcut("F")] },
    { label: "新建对话", keys: [formatShortcut("N")] },
    { label: "切换讨论与快速修改", keys: [formatShortcut(".")] },
    { label: "打开应用设置", keys: [formatShortcut(",")] },
    { label: "快捷键帮助", keys: [formatShortcut("/"), "?"] },
    { label: "发送消息 / 换行", keys: ["Enter", "Shift+Enter"] },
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
                <strong>双人协作</strong>
                <p>先整理方案，由你批准实施。独立审核人逐项验收后，你再决定是否采纳。</p>
              </div>
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
}
