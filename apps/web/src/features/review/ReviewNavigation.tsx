import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDownIcon, CloseIcon } from "../../components/Icons.tsx";
import type { DraftFlushResult } from "../../platform.ts";
import type { ReviewPageProps } from "./ReviewPage.tsx";
import type { ReviewChoice, ReviewQueueEntry } from "./reviewQueue.ts";

type Queue = NonNullable<ReviewPageProps["continuous"]>;
type Choice = ReviewChoice & { path?: string };
type Direction = "previous" | "next";
type Target = { entry: ReviewQueueEntry; path?: string; direction?: Direction };
export type ReviewCheckpoint = RefObject<(() => Promise<DraftFlushResult>) | undefined>;
export type Move = (target: Target, button: HTMLButtonElement) => void;

function busyDialog() {
  return document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], .rv-page .rollback-confirm');
}

function currentTarget(queue: Queue | undefined, target: Target) {
  if (target.direction) return queue?.[target.direction];
  return queue?.choices?.find(c => c.entry.key === target.entry.key)?.entry;
}

// All routes, including jumps over several tasks, wait for the very same
// checkpoint and revalidate the original destination against the latest queue.
export function useReviewMove(queue: Queue | undefined, blocked: boolean, focused: boolean, checkpoint: ReviewCheckpoint) {
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState("");
  const latest = useRef({ queue, blocked, focused });
  useLayoutEffect(() => { latest.current = { queue, blocked, focused }; });
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const move: Move = async (target, button) => {
    if (pending.current || moving || blocked || busyDialog()) return;
    const controller = new AbortController();
    pending.current = controller;
    setMoveError("");
    setMoving(true);
    const cancel = (event: Event) => {
      if (event.target instanceof Node && !button.contains(event.target)) controller.abort();
    };
    const options = { capture: true, signal: controller.signal };
    document.addEventListener("pointerdown", cancel, options);
    document.addEventListener("focusin", cancel, options);
    try {
      const result = await checkpoint.current?.();
      const current = latest.current;
      const entry = currentTarget(current.queue, target);
      if (controller.signal.aborted || !button.isConnected || current.blocked || busyDialog() ||
          entry?.key !== target.entry.key || entry.taskId !== target.entry.taskId ||
          entry.initialPath !== target.entry.initialPath) return;
      if (result && !result.ok) {
        setMoveError(result.error || "未能保存审阅批注，请重试。");
        return;
      }
      current.queue?.move(entry, current.focused, target.path);
    } finally {
      controller.abort();
      pending.current = null;
      setMoving(false);
    }
  };
  return { moving, move, moveError };
}

function TaskPicker({ choices, onChoose, onClose, title }: {
  choices: Choice[]; onChoose: (target: Choice) => void; onClose: () => void; title: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.querySelector<HTMLElement>("input, .rv-jumps button")?.focus();
    return () => node.close();
  }, []);
  const needle = query.trim().toLowerCase();
  const rows = choices.filter(({ entry, ordinal }) => !needle || String(ordinal) === needle ||
    entry.title.toLowerCase().includes(needle));
  const choose = (choice: Choice) => {
    dialog.current?.close();
    onChoose(choice);
  };
  return <dialog className="rv-dialog rv-jump-dialog" aria-label={title} ref={dialog}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation(); return; }
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" && event.target instanceof HTMLInputElement && rows.length === 1) {
        event.preventDefault();
        if (!event.repeat) choose(rows[0]);
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const list = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".rv-jumps button")];
      const index = list.findIndex(button => button === event.target);
      const next = index < 0 && event.key === "ArrowUp" ? list.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1);
      if (next < 0) event.currentTarget.querySelector("input")?.focus();
      else list[next]?.focus();
    }}>
    <div className="rv-row">
      <h2>{title}</h2>
      <button type="button" className="btn btn-ghost" aria-label="关闭任务选择" onClick={onClose}><CloseIcon /></button>
    </div>
    {(choices.length > 6 || query) && <input type="search" value={query} aria-label="筛选待审任务"
      placeholder="任务名或序号" onChange={event => setQuery(event.target.value)} />}
    <div className="rv-jumps">
      {rows.map(choice => <button type="button" key={choice.entry.key} onClick={() => choose(choice)}>
        <span>{choice.ordinal}</span><strong>{choice.entry.title}</strong>
        <span>{choice.entry.kind === "direct" ? "快速修改" : "按方案实施"}</span>
      </button>)}
      {!rows.length && <p role="status">没有匹配的任务</p>}
    </div>
  </dialog>;
}

function JumpButton({ choices, title, children, blocked, moving, move, peers }: {
  choices: Choice[]; title: string; children: ReactNode; blocked: boolean; moving: boolean; move: Move; peers?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const single = peers && choices.length === 1 ? choices[0] : undefined;
  const close = (target?: Choice) => {
    setOpen(false);
    const button = trigger.current;
    button?.focus({ preventScroll: true });
    if (button && target) move(target, button);
  };
  const label = single ? "查看同文件改动：" + single.entry.title : title;
  return <>
    <button type="button" ref={trigger} className={peers ? "rv-peers" : "rv-jump"}
      aria-label={label} title={label} aria-haspopup={single ? undefined : "dialog"}
      disabled={blocked} aria-disabled={moving || undefined}
      onKeyDown={event => {
        if ((event.repeat || event.nativeEvent.isComposing) && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      }}
      onClick={event => {
        if (event.detail > 1 || moving || busyDialog()) return;
        if (single) move(single, event.currentTarget);
        else setOpen(true);
      }}>{children}<ChevronDownIcon size={13} /></button>
    {open && trigger.current && createPortal(
      <TaskPicker title={title} choices={choices} onChoose={close} onClose={() => close()} />,
      trigger.current.closest(".rv-page")!)}
  </>;
}

export function SameFile({ count, choices, move, blocked }: {
  count: number; choices: Choice[]; move: Move; blocked: boolean;
}) {
  if (!choices.length) return <span className="rv-shared">另有 {count} 项也改了此文件</span>;
  return <JumpButton choices={choices} title="查看同文件改动" move={move} blocked={false} moving={blocked} peers>
    同文件 · {choices.length === count ? "另 " : "本组另 "}{choices.length} 项
  </JumpButton>;
}

export function ReviewNavigation({ queue, blocked, moving, move }: {
  queue: Queue; blocked: boolean; moving: boolean; move: Move;
}) {
  const action = (direction: Direction) => {
    const entry = queue[direction];
    const label = direction === "previous" ? "上一个任务" : "下一个任务";
    const title = entry ? label + "：" + entry.title : label;
    const icon = <ChevronDownIcon size={15} />;
    return <button type="button" disabled={!entry || blocked} aria-disabled={moving || undefined} aria-label={title} title={title}
      onKeyDown={event => {
        if ((event.repeat || event.nativeEvent.isComposing) && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      }}
      onClick={event => { if (entry && event.detail < 2) move({ direction, entry }, event.currentTarget); }}>
      {direction === "previous" && icon}<span>{label}</span>{direction === "next" && icon}
    </button>;
  };
  const hasNeighbor = Boolean(queue.previous || queue.next);
  const sequence = (queue.ordinal ?? queue.position) + " / " + (queue.size ?? queue.total);
  const ordinal = <><span className="rv-ordinal" aria-hidden="true">任务 </span>{sequence}</>;
  return <div className="rv-queue" role="group" aria-label="连续审查">
    {hasNeighbor && action("previous")}
    <span role="status" aria-label={"任务 " + sequence}>{queue.choices && queue.choices.length > 1
      ? <JumpButton title="切换待审任务" choices={queue.choices} blocked={blocked} moving={moving} move={move}>{ordinal}</JumpButton>
      : ordinal}</span>
    {hasNeighbor && action("next")}
  </div>;
}
