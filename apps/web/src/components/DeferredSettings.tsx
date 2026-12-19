import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import "./settings/MemberSettings.css";

type SettingsPanel = typeof import("./GroupSettings.tsx").GroupSettings;
// Cache only the component, never its props or a failed load. Reopening
// after success mounts the requested tab immediately with fresh state.
let loaded: SettingsPanel | undefined;

export function GroupSettings(props: ComponentProps<SettingsPanel>) {
  const [Panel, setPanel] = useState(() => loaded);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const message = useRef<HTMLParagraphElement>(null);

  // Immediately make the underlying editor inert, even on a slow first
  // request. Enter must neither submit its draft nor dismiss the dialog.
  useLayoutEffect(() => {
    const el = dialog.current;
    if (Panel || !el) return;
    el.showModal();
    message.current?.focus();
    return () => el.close();
  }, [Panel]);

  useEffect(() => {
    if (Panel || failed) return;
    let active = true;
    void import("./GroupSettings.tsx").then(module => {
      loaded = module.GroupSettings;
      if (active) setPanel(() => module.GroupSettings);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [Panel, failed]);

  if (Panel) return <Panel {...props} />;
  return (
    <dialog ref={dialog} className="plan-draft-dialog settings-load" aria-label="打开设置"
      onCancel={event => { event.preventDefault(); props.onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div>
        <p ref={message} role={failed ? "alert" : "status"} tabIndex={-1}>
          {failed ? "设置加载失败，请重试。" : "正在打开设置…"}
        </p>
        <div className="btn-row">
          <button type="button" className="btn btn-soft" onClick={props.onClose}>关闭</button>
          {failed && <button type="button" className="btn btn-primary" onClick={() => {
            message.current?.focus();
            setFailed(false);
          }}>重试</button>}
        </div>
      </div>
    </dialog>
  );
}
