import { useId, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon, CloseIcon, CodeIcon, PlanIcon, ShieldIcon } from "../../components/Icons.tsx";
import type { AwayItem } from "./awayItems.ts";
import "./AwaySummary.css";

type AwayProps = {
  items: AwayItem[];
  onOpen: (item: AwayItem, path?: string) => void;
  onDismiss: () => void;
  onOpenChange: (open: boolean) => void;
};

const categories = ["blocked", "review", "attention", "done"] as const;
const names = { blocked: "受阻", review: "待审", attention: "待处理", done: "已完成" };

function StatusIcon({ category }: { category: AwayItem["category"] }) {
  if (category === "review") return <ShieldIcon size={18}/>;
  if (category === "done") return <CheckIcon size={18}/>;
  if (category === "attention") return <PlanIcon size={18}/>;
  return <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M10 2 18 10 10 18 2 10Z M10 6.5V10.5 M10 13v.1"/>
  </svg>;
}

function Change({ item, onOpen }: { item: AwayItem; onOpen: AwayProps["onOpen"] }) {
  const description = useId();
  const { title, detail, label, paths, category } = item;
  const review = item.work.review && (item.work.kind === "direct" || item.work.kind === "round");
  const action = review ? "审查改动" : "查看";
  const fileButton = (path: string) => <button type="button" key={path} className="away-file"
    aria-label={"审查文件 " + path} title={path} onClick={() => onOpen(item, path)}>
    <CodeIcon size={15}/><bdi dir="ltr">{path}</bdi>
  </button>;
  return <li className="away-change" data-category={category}>
    <button type="button" className="away-entry" data-testid="away-item"
      aria-label={action + " " + title} aria-describedby={description} onClick={() => onOpen(item)}>
      <StatusIcon category={category}/>
      <strong>{title}</strong>
      <span className="away-action">{action} <span aria-hidden="true">→</span></span>
      <span id={description} className="away-description">
        <span>{label || names[category]}</span>
        {detail && detail !== label && detail !== title && <> · {detail}</>}
      </span>
    </button>
    {review && paths.length > 0 && <div className="away-files">
      {paths.slice(0, 2).map(fileButton)}
      {paths.length > 2 && <details>
        <summary>另有 {paths.length - 2} 个文件</summary>
        {paths.slice(2).map(fileButton)}
      </details>}
    </div>}
  </li>;
}

function SummaryControl({ items, onOpen, onDismiss, onOpenChange }: AwayProps) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useId();
  const counts = categories.flatMap(category => {
    const count = items.filter(item => item.category === category).length;
    return count ? [{ count, text: count + " 项" + names[category] }] : [];
  });
  const full = counts.map(part => part.text).join("，");
  const summary = "离开期间 · " + full;
  const brief = counts.length <= 3 ? full
    : counts.slice(0, 2).map(part => part.text).join("，") + "，另 " + (counts[2].count + counts[3].count) + " 项";
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node || !open) return;
    node.showModal();
    onOpenChange(true);
    return () => {
      node.close();
      onOpenChange(false);
    };
  }, [open, onOpenChange]);
  const close = () => {
    // Let the browser restore focus before handing it to a new destination.
    dialog.current?.close();
    setOpen(false);
  };
  const visit = (item: AwayItem, path?: string) => {
    close();
    onOpen(item, path);
  };
  return <>
    <button type="button" ref={trigger} className="away-trigger" data-testid="away-trigger"
      title={summary} aria-label={summary} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor"
        strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 7a7.5 7.5 0 1 1 .5 7 M2.5 3.5V8H7 M10 6v4l3 2"/>
      </svg>
      <span className="away-prefix">离开期间</span>
      <span className="away-counts">{brief}</span>
      <span className="away-total">{items.length > 99 ? "99+" : items.length}</span>
      <ChevronDownIcon className="away-chevron" size={14}/>
    </button>
    {open && <dialog ref={dialog} className="away-panel" aria-labelledby={heading}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right ||
            event.clientY < box.top || event.clientY > box.bottom) close();
      }}>
      <header>
        <h2 id={heading}>离开期间的变化</h2>
        <button type="button" className="away-close" aria-label="关闭变化摘要" onClick={close}><CloseIcon/></button>
      </header>
      <ul>{items.map(item => <Change key={item.key} item={item} onOpen={visit}/>)}</ul>
      <footer>
        <button type="button" className="btn btn-soft" onClick={() => {
          const next = trigger.current?.closest("header")?.querySelector<HTMLButtonElement>(".atelier-topbar-right button");
          close();
          onDismiss();
          next?.focus({ preventScroll: true });
        }}>知道了</button>
      </footer>
    </dialog>}
  </>;
}

export function AwaySummary(props: AwayProps) {
  return props.items.length ? <SummaryControl {...props}/> : null;
}
