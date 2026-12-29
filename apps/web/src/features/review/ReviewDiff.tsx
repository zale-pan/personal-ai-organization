import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { ReviewComment, ReviewDiffLine, ReviewFile, ReviewFollowUpComment, ReviewSnapshot } from "../../../../../packages/contracts/review.ts";
import { CheckIcon, ChevronDownIcon, TrashIcon } from "../../components/Icons.tsx";
import { criterionLabel, PreviousComment } from "./ReviewEvidence.tsx";
import { useDiffFind } from "./useDiffFind.tsx";
import { reviewRows } from "./splitRows.ts";
import { locationLabel, SplitBlock } from "./SplitBlock.tsx";
import { ReviewReadingLine } from "./ReviewReadingLine.tsx";
import "./split.css";

type Side = ReviewComment["side"];
export interface ReviewCursor { change: number; anchor: string }

// Keep long diffs a single Tab stop. Arrow keys move between visible anchors.
function moveAnchor(event: KeyboardEvent<HTMLDivElement>) {
  const button = event.target;
  if (!(button instanceof HTMLButtonElement) || !button.matches(".rv-anchor")) return;
  const pair = button.closest(".rv-pair");
  if (pair && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    const side = event.key === "ArrowLeft" ? "old" : "new";
    pair.querySelector<HTMLButtonElement>('[data-side="' + side + '"] .rv-anchor:enabled')?.focus();
    event.preventDefault();
    return;
  }
  const offset = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
  if (!offset) return;
  const side = button.closest<HTMLElement>(".rv-line")?.dataset.side;
  const selector = side ? '[data-side="' + side + '"] .rv-anchor:enabled' : ".rv-anchor:enabled";
  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>(selector);
  const next = buttons[Array.prototype.indexOf.call(buttons, button) + offset];
  if (next) {
    event.preventDefault();
    next.focus();
  }
}

function showChange(area: HTMLElement, index: number, focus = false) {
  const row = area.querySelector<HTMLElement>('[data-diff-index="' + index + '"]');
  row?.scrollIntoView({ block: "center", inline: "nearest" });
  if (focus) row?.focus({ preventScroll: true });
}

function CommentEditor({ comment, lines, acceptance, disabled, onChange, onClose }: {
  comment: ReviewComment;
  lines: ReviewDiffLine[];
  acceptance: ReviewSnapshot["acceptance"];
  disabled: boolean;
  onChange: (comment: ReviewComment | null) => void;
  onClose: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const lastLine = useMemo(() => {
    const visible = new Set(lines.map(row => comment.side === "old" ? row.oldLine : row.newLine));
    let last = comment.line;
    while (visible.has(last + 1)) last++;
    return last;
  }, [comment.line, comment.side, lines]);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  // Typing the first character can wrap the mobile submit controls onto
  // another row. Keep the editor's actions visible after that reflow.
  const hasText = Boolean(comment.text.trim());
  useLayoutEffect(() => {
    input.current?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [hasText]);
  return (
    <div className="rv-editor" onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
      <div className="rv-row">
        {lastLine === comment.line ? <strong>{locationLabel(comment.side, comment.line)}</strong> :
          lastLine - comment.line > 250 ? <label className="rv-end-line">
            {locationLabel(comment.side, comment.line)} 至
            <input type="number" aria-label="批注结束行" disabled={disabled} min={comment.line} max={lastLine}
              defaultValue={comment.endLine ?? comment.line}
              onChange={event => {
                const end = event.target.valueAsNumber;
                if (Number.isInteger(end) && end >= comment.line && end <= lastLine) {
                  onChange({ ...comment, endLine: end > comment.line ? end : undefined });
                }
              }}
              onBlur={event => { event.target.value = String(comment.endLine ?? comment.line); }} /> 行
          </label> :
          <select className="rv-range" aria-label="批注结束行" value={comment.endLine ?? comment.line}
            disabled={disabled} onChange={event => {
              const last = Number(event.target.value);
              onChange({ ...comment, endLine: last > comment.line ? last : undefined });
            }}>
            {Array.from({ length: lastLine - comment.line + 1 }, (_, i) => (
              <option key={i} value={comment.line + i}>
                {comment.side === "old" ? "原文件" : "新文件"}第 {comment.line}{i ? "–" + (comment.line + i) : ""} 行
              </option>
            ))}
          </select>}
        <span className="rv-muted">{comment.text.length} / 1000</span>
      </div>
      <textarea ref={input} aria-label="行批注" rows={3} maxLength={1000} value={comment.text} disabled={disabled}
        placeholder="说明这行需要怎样修改…"
        onChange={event => onChange({ ...comment, text: event.target.value })}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }} />
      {acceptance.length > 0 && <select disabled={disabled} aria-label="关联验收条件"
        value={comment.acceptanceId ?? ""}
        onChange={event => onChange({ ...comment, acceptanceId: event.target.value || undefined })}>
        <option value="">关联验收条件（可选）</option>
        {acceptance.map(criterion => <option key={criterion.id} value={criterion.id}>
          {criterion.id} · {criterionLabel(criterion)}
        </option>)}
      </select>}
      <div className="rv-row">
        <button className="btn btn-ghost" type="button" onClick={() => onChange(null)} disabled={disabled}>
          <TrashIcon /> 删除批注
        </button>
        <button className="btn btn-line" type="button" disabled={disabled} onClick={onClose}>
          <CheckIcon /> {comment.text.trim() ? "完成批注" : "取消"}
        </button>
      </div>
    </div>
  );
}

export function ReviewDiff({ file, lines, comments, onComments, acceptance, enabled, locked, positions, positionReader, cursors, onProgress, previous,
  controls, choosing, onChoice, full = false, split = false, revision = false, recovery = false }: {
  file: ReviewFile;
  lines: ReviewDiffLine[];
  comments: ReviewComment[];
  onComments: (comments: ReviewComment[]) => void;
  acceptance: ReviewSnapshot["acceptance"];
  enabled: boolean;
  locked: boolean;
  positions: Map<string, number>;
  positionReader?: RefObject<(() => boolean) | null>;
  cursors?: Map<string, ReviewCursor>;
  onProgress?: () => void;
  previous?: ReviewFollowUpComment;
  controls: ReactNode;
  choosing: boolean;
  onChoice: () => void;
  full?: boolean;
  split?: boolean;
  revision?: boolean;
  recovery?: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const previousPanel = useRef<HTMLDetailsElement>(null);
  const [editing, setEditing] = useState("");
  const [wrap, setWrap] = useState(true);
  const layout = useMemo(() => reviewRows(lines, split, full), [lines, split, full]);
  const { changes } = layout;
  const positionKey = full ? file.path + "\0full" : file.path;
  const [selection, setSelection] = useState<{ key: string; cursor: ReviewCursor }>();
  const cursor = selection?.key === positionKey ? selection.cursor : cursors?.get(positionKey);
  const change = cursor && changes[cursor.change] !== undefined ? cursor.change : 0;
  const active = cursor?.anchor ?? "";
  function remember(change: number, anchor: string) {
    const cursor = { change, anchor };
    setSelection({ key: positionKey, cursor });
    cursors?.set(positionKey, cursor);
    onProgress?.();
  }
  const byAnchor = useMemo(() => new Map(comments
    .filter(comment => comment.path === file.path)
    .map(comment => [comment.side + comment.line, comment])), [comments, file.path]);

  // Detach the old scroll pane before a shorter preview can clamp its scrollTop.
  const bindScroll = useCallback((scroll: HTMLDivElement) => {
    container.current = scroll;
    function capture() {
      if (!scroll.isConnected || !scroll.clientHeight) return false;
      const top = scroll.scrollTop;
      if (positions.get(positionKey) === top) return false;
      positions.set(positionKey, top);
      return true;
    }
    if (positionReader) positionReader.current = capture;
    return () => {
      capture();
      if (positionReader?.current === capture) positionReader.current = null;
      container.current = null;
    };
  }, [positionKey, positions, positionReader]);

  useLayoutEffect(() => {
    const scroll = container.current!;
    const top = positions.get(positionKey);
    if (top !== undefined) scroll.scrollTop = top;
    else if (full && changes.length) showChange(scroll, changes[0]);
    else scroll.scrollTop = 0;
  }, [positionKey, positions, full, lines]);

  useLayoutEffect(() => {
    if (previousPanel.current) previousPanel.current.open = true;
  }, [previous]);

  useLayoutEffect(() => {
    if (!choosing || !container.current) return;
    setEditing("");
    if (previousPanel.current) previousPanel.current.open = false;
    const area = container.current;
    const top = area.getBoundingClientRect().top;
    const blocks = Array.from(area.querySelectorAll<HTMLElement>(".rv-block"));
    const startAt = Math.max(0, blocks.findIndex(block => block.getBoundingClientRect().bottom > top));
    const anchors = blocks.slice(startAt, startAt + 2).flatMap(block =>
      Array.from(block.querySelectorAll<HTMLButtonElement>(".rv-anchor:enabled")));
    const anchor = anchors.find(button => button.getBoundingClientRect().top >= top) ?? anchors.at(-1);
    anchor?.focus();
  }, [choosing]);

  function start(side: Side, line: number) {
    if (choosing) onChoice();
    if (previousPanel.current) previousPanel.current.open = false;
    const anchor = side + line;
    if (!byAnchor.has(anchor)) {
      onComments([...comments.filter(note => note.text.trim()), { path: file.path, line, side, text: "" }]);
    }
    setEditing(anchor);
  }

  const firstLine = lines.find(line => line.oldLine != null || line.newLine != null);
  const available = !!firstLine && !file.binary && !file.unavailableReason;
  const find = useDiffFind(container, lines, available, wrap, layout.order);
  const initial = (full || cursor ? lines[changes[change]] : undefined) ?? firstLine;
  const destination = cursor && !active ? changes[change] : undefined;
  const focusAnchor = layout.anchorBlock.has(active) ? active :
    initial?.oldLine != null ? "old" + initial.oldLine : "new" + initial?.newLine;
  const noteBlocks = new Set(Array.from(byAnchor.keys(), anchor => layout.anchorBlock.get(anchor)));
  const hitBlocks = new Set(Array.from(find.highlightedLines, index => layout.lineBlock.get(index)));

  function moveChange(delta: number, keyboard = false) {
    const next = (change + delta + changes.length) % changes.length;
    remember(next, "");
    if (container.current) showChange(container.current, changes[next], keyboard);
  }

  useLayoutEffect(() => {
    if (!available || !changes.length || choosing) return;
    function navigate(event: globalThis.KeyboardEvent) {
      if (event.key !== "F7" || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented ||
          event.isComposing || event.keyCode === 229) return;
      const target = event.target;
      const area = container.current;
      const page = area?.closest(".rv-page, .rv-revision");
      const modal = document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]');
      if (!area?.offsetWidth || !page || (modal && page !== modal) || !(target instanceof Element) ||
          (target !== document.body && !page.contains(target)) ||
          target.closest("input, textarea, select, [contenteditable], .rv-editor, .rv-find, .rollback-confirm")) return;
      event.preventDefault();
      moveChange(event.shiftKey ? -1 : 1, true);
    }
    document.addEventListener("keydown", navigate);
    return () => document.removeEventListener("keydown", navigate);
  });

  function inlineComment(side: Side, number?: number) {
    if (!number) return null;
    const anchor = side + number;
    const note = byAnchor.get(anchor);
    if (!note) return null;
    if (editing !== anchor || !enabled) {
      if (!note.text.trim()) return null;
      return <button type="button" className="rv-annotation" disabled={!enabled || locked}
        onClick={() => start(side, number)}>
        <strong>{locationLabel(side, number)}{note.endLine && " 至 " + note.endLine + " 行"}{note.acceptanceId && " · " + note.acceptanceId}</strong>
        <span>{note.text}</span>
      </button>;
    }
    const update = (replacement: ReviewComment | null) => {
      onComments(replacement ? comments.map(item => item === note ? replacement : item)
        : comments.filter(item => item !== note));
    };
    const close = () => {
      if (!note.text.trim()) update(null);
      setEditing("");
      container.current?.querySelector<HTMLButtonElement>('[data-anchor="' + anchor + '"]')?.focus();
    };
    return <CommentEditor key={anchor} comment={note} lines={lines} disabled={locked} acceptance={acceptance}
      onChange={next => { update(next); if (!next) setEditing(""); }} onClose={close} />;
  }

  return (
    <div className="rv-diff">
      <div className="rv-row rv-file-head">
        <code>{file.path}</code>
        {controls}
        {available && (full || changes.length > 1) && changes.length > 0 && <div className="rv-changes" role="group" aria-label="文件内改动">
          <button className="btn btn-ghost" type="button" aria-label="上一处改动" title="上一处改动（Shift+F7）" aria-keyshortcuts="Shift+F7"
            onClick={() => moveChange(-1)}><ChevronDownIcon style={{ transform: "rotate(180deg)" }} /></button>
          <span aria-live="polite">{change + 1} / {changes.length}</span>
          <button className="btn btn-ghost" type="button" aria-label="下一处改动" title="下一处改动（F7）" aria-keyshortcuts="F7"
            onClick={() => moveChange(1)}><ChevronDownIcon /></button>
        </div>}
        {firstLine && <button type="button" className="btn btn-ghost" aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}>自动换行</button>}
        {find.button}
      </div>
      {find.bar}
      {previous && <details ref={previousPanel} className="rv-previous-mobile">
        <summary>上轮批注</summary>
        <PreviousComment note={previous} />
      </details>}
      {recovery && available ? <div className="rv-split-head rv-conflict-head" aria-label="只读对比">
        <span>{!split && "− "}项目当前</span><span>{!split && "+ "}上次 AI 副本</span>
      </div> : split && available && <div className="rv-split-head">
        <span>{revision ? "返修前" : "原文件"}</span><span>{revision ? "返修后" : "修改后"}</span>
      </div>}
      <div className="rv-scroll" key={positionKey} ref={bindScroll} aria-label="文件差异" role="region" tabIndex={0}
        onScroll={event => {
          if (!event.currentTarget.clientHeight) return;
          positions.set(positionKey, event.currentTarget.scrollTop);
          onProgress?.();
        }}>
        <ReviewReadingLine area={container} split={split} wrap={wrap} />
        {file.unavailableReason ? <p className="rv-hint">{file.unavailableReason}</p>
          : file.binary ? <p className="rv-hint">二进制文件，无法预览文本差异。</p>
          : !firstLine ? <p className="rv-hint">没有可预览的文本行。</p> : (
          <div className={"rv-lines" + (split ? " rv-split" : "") + (wrap ? "" : " rv-nowrap") + (choosing ? " rv-picking" : "")}
            onKeyDown={moveAnchor}
            onFocus={event => {
              if (!event.target.matches(".rv-anchor")) return;
              const index = Number(event.target.closest<HTMLElement>(".rv-line")?.dataset.diffIndex);
              let low = 0, high = changes.length;
              while (low < high) {
                const mid = (low + high) >>> 1;
                if (changes[mid] <= index) low = mid + 1;
                else high = mid;
              }
              remember(Math.max(0, low - 1), event.target.dataset.anchor!);
            }}
            onClick={event => {
              if (locked || !enabled || !(event.target instanceof Element)) return;
              const row = event.target.closest(".rv-line");
              if (!row) return;
              const clicked = event.target.closest<HTMLButtonElement>(".rv-anchor");
              const button = clicked ?? (choosing && (row.querySelector<HTMLButtonElement>('[data-anchor^="new"]')
                ?? row.querySelector<HTMLButtonElement>(".rv-anchor")));
              if (!button || button.disabled || !button.dataset.anchor) return;
              const anchor = button.dataset.anchor;
              start(anchor.startsWith("old") ? "old" : "new", Number(anchor.slice(3)));
            }}>
            {layout.blocks.map((rows, index) => <SplitBlock key={index}
              rows={rows} lines={lines} split={split} locked={locked} enabled={enabled} limit={comments.length >= 50}
              inline={layout.inline}
              destination={destination !== undefined && layout.lineBlock.get(destination) === index ? destination : undefined}
              language={full ? file.path.split(".").at(-1) : undefined}
              focusAnchor={layout.anchorBlock.get(focusAnchor) === index ? focusAnchor : undefined}
              notes={noteBlocks.has(index) ? byAnchor : undefined}
              annotate={noteBlocks.has(index) ? inlineComment : undefined}
              highlight={hitBlocks.has(index) ? find.highlight : undefined} />)}
          </div>
        )}
        {!full && file.truncated && <p className="rv-hint">差异已截断，未显示的部分无法批注。</p>}
      </div>
    </div>
  );
}
