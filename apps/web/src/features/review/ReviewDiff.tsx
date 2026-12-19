import { Fragment, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ReviewComment, ReviewDiffLine, ReviewFile, ReviewFollowUpComment, ReviewSnapshot } from "../../../../../packages/contracts/review.ts";
import { CheckIcon, TrashIcon } from "../../components/Icons.tsx";
import { criterionLabel, PreviousComment } from "./ReviewEvidence.tsx";
import { useDiffFind } from "./useDiffFind.tsx";

type Side = ReviewComment["side"];

function locationLabel(side: Side, line: number) {
  return (side === "old" ? "原文件" : "新文件") + "第 " + line + " 行";
}

// Keep long diffs a single Tab stop. Arrow keys move between visible anchors.
function moveAnchor(event: KeyboardEvent<HTMLButtonElement>) {
  const offset = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
  if (!offset) return;
  const buttons = event.currentTarget.closest(".rv-lines")!.querySelectorAll<HTMLButtonElement>(".rv-anchor");
  const next = buttons[Array.prototype.indexOf.call(buttons, event.currentTarget) + offset];
  if (next) {
    event.preventDefault();
    next.focus();
  }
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

export function ReviewDiff({ file, lines, comments, onComments, acceptance, enabled, locked, positions, previous,
  controls, choosing, onChoice }: {
  file: ReviewFile;
  lines: ReviewDiffLine[];
  comments: ReviewComment[];
  onComments: (comments: ReviewComment[]) => void;
  acceptance: ReviewSnapshot["acceptance"];
  enabled: boolean;
  locked: boolean;
  positions: Map<string, number>;
  previous?: ReviewFollowUpComment;
  controls: ReactNode;
  choosing: boolean;
  onChoice: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const previousPanel = useRef<HTMLDetailsElement>(null);
  const [editing, setEditing] = useState("");
  const [active, setActive] = useState("");
  const [wrap, setWrap] = useState(true);
  const byAnchor = useMemo(() => new Map(comments
    .filter(comment => comment.path === file.path)
    .map(comment => [comment.side + comment.line, comment])), [comments, file.path]);

  useLayoutEffect(() => {
    const scroll = container.current!;
    scroll.scrollTop = positions.get(file.path) ?? 0;
    return () => { positions.set(file.path, scroll.scrollTop); };
  }, [file.path, positions]);

  useLayoutEffect(() => {
    if (previousPanel.current) previousPanel.current.open = true;
  }, [previous]);

  useLayoutEffect(() => {
    if (!choosing || !container.current) return;
    setEditing("");
    if (previousPanel.current) previousPanel.current.open = false;
    const top = container.current.getBoundingClientRect().top;
    const anchors = Array.from(container.current.querySelectorAll<HTMLButtonElement>(".rv-anchor:enabled"));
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
  const find = useDiffFind(container, lines, !!firstLine && !file.binary && !file.unavailableReason, wrap);
  const focusAnchor = active || (firstLine?.oldLine != null ? "old" + firstLine.oldLine : "new" + firstLine?.newLine);

  function gutter(side: Side, number?: number) {
    const anchor = side + number;
    if (!enabled || !number) return <span className="rv-num">{number}</span>;
    return <button type="button" disabled={locked || (!byAnchor.has(anchor) && comments.length >= 50)}
      tabIndex={focusAnchor === anchor ? 0 : -1} data-anchor={anchor}
      className="rv-num rv-anchor" aria-label={"批注" + locationLabel(side, number)}
      aria-pressed={byAnchor.has(anchor)} title="点击批注，按 ↑ ↓ 切换行号"
      onFocus={() => setActive(anchor)} onKeyDown={moveAnchor}
      onClick={() => start(side, number)}>{number}</button>;
  }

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
        {firstLine && <button type="button" className="btn btn-ghost" aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}>自动换行</button>}
        {find.button}
      </div>
      {find.bar}
      {previous && <details ref={previousPanel} className="rv-previous-mobile">
        <summary>上轮批注</summary>
        <PreviousComment note={previous} />
      </details>}
      <div className="rv-scroll" ref={container} aria-label="文件差异" role="region" tabIndex={0}>
        {file.unavailableReason ? <p className="rv-hint">{file.unavailableReason}</p>
          : file.binary ? <p className="rv-hint">二进制文件，无法预览文本差异。</p>
          : !firstLine ? <p className="rv-hint">没有可预览的文本行。</p> : (
          <div className={"rv-lines" + (wrap ? "" : " rv-nowrap") + (choosing ? " rv-picking" : "")}>
            {lines.map((line, index) => {
              if (line.kind === "header" || line.kind === "notice") return null;
              if (line.kind === "hunk") return <div className="rv-hunk" key={index}>{line.text}</div>;
              return <Fragment key={index}>
                <div className={"rv-line rv-" + line.kind} onClick={choosing ? event => {
                  if ((event.target as HTMLElement).closest("button") || locked) return;
                  const side = line.newLine != null ? "new" : "old";
                  const number = line.newLine ?? line.oldLine;
                  if (number) start(side, number);
                } : undefined}>
                  {gutter("old", line.oldLine)}
                  {gutter("new", line.newLine)}
                  <span className="rv-sign">{line.text[0]}</span>
                  <code>{find.highlight(index, line.text.slice(1))}</code>
                </div>
                {inlineComment("old", line.oldLine)}
                {inlineComment("new", line.newLine)}
              </Fragment>;
            })}
          </div>
        )}
        {file.truncated && <p className="rv-hint">差异已截断，未显示的部分无法批注。</p>}
      </div>
    </div>
  );
}
