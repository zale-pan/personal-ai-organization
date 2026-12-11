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
    { label: "切换项目 / 对话", keys: [formatShortcut("K")] },
    { label: "新建对话", keys: [formatShortcut("N")] },
    { label: "切换 Plan / Build 模式", keys: [formatShortcut(".")] },
    { label: "打开工作台设置", keys: [formatShortcut(",")] },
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
            <p className="plan-dialog-subtitle">高效切换项目、对话与工作模式</p>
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
            <h3 className="plan-section-title">Plan 与 Build 模式</h3>
            <div className="shortcut-modes-grid">
              <div className="shortcut-mode-card">
                <strong>Plan 模式</strong>
                <p>只读讨论需求、拆解设计并整理正式方案，不直接改动项目代码。</p>
              </div>
              <div className="shortcut-mode-card">
                <strong>Build 模式</strong>
                <p>允许成员在隔离候选区实施修改与验收，确认后再回写主工作区。</p>
              </div>
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
}
