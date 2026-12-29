import { Fragment, memo, type ReactNode } from "react";
import type { ReviewComment, ReviewDiffLine } from "../../../../../packages/contracts/review.ts";
import { SyntaxCode, syntaxParts } from "../../components/SyntaxCode.tsx";
import type { ReviewRow } from "./splitRows.ts";
import type { ChangeSpan } from "./inlineChanges.ts";

type Side = ReviewComment["side"];
export function locationLabel(side: Side, line: number) {
  return (side === "old" ? "原文件" : "新文件") + "第 " + line + " 行";
}

// Lex the original line once, then decorate ranges within each token. Lexing
// the pieces separately would lose string and comment colour after every edit.
function changedCode(text: string, edits: ChangeSpan[], language?: string) {
  const parts = language ? syntaxParts(text, language) : [];
  if (!parts.length) parts.push({ text });
  let offset = 0, edit = 0;
  return parts.map(({ text, kind }, index) => {
    const end = offset + text.length;
    const children: ReactNode[] = [];
    let at = 0;
    while (edit < edits.length && edits[edit].start < end) {
      const { start, end: stop } = edits[edit];
      const begin = Math.max(0, start - offset);
      if (begin > at) children.push(text.slice(at, begin));
      at = Math.min(end, stop) - offset;
      children.push(<span className="rv-inline" key={edit}>{text.slice(begin, at)}</span>);
      if (stop > end) break;
      edit++;
    }
    if (at < text.length) children.push(text.slice(at));
    offset = end;
    return kind ? <span key={index} className={"syntax-" + kind}>{children}</span> : children;
  });
}

export const SplitBlock = memo(function SplitBlock({ rows, lines, split, enabled, locked, limit, focusAnchor, inline, destination,
  notes, annotate, highlight, language }: {
  rows: ReviewRow[];
  lines: ReviewDiffLine[];
  split: boolean;
  enabled: boolean;
  locked: boolean;
  limit: boolean;
  focusAnchor?: string;
  inline: Map<number, ChangeSpan[]>;
  destination?: number;
  notes?: Map<string, ReviewComment>;
  annotate?: (side: Side, number?: number) => ReactNode;
  highlight?: (index: number, text: string, mirror: boolean) => ReactNode;
  language?: string;
}) {
  function gutter(side: Side, number?: number) {
    const anchor = side + number;
    if (!enabled || !number) return <span className="rv-num" data-anchor={number ? anchor : undefined}>{number}</span>;
    const noted = notes?.has(anchor) ?? false;
    return <button type="button" disabled={locked || (!noted && limit)}
      tabIndex={focusAnchor === anchor ? 0 : -1} data-anchor={anchor}
      className="rv-num rv-anchor" aria-label={"批注" + locationLabel(side, number)}
      aria-pressed={noted} title={split ? "点击批注，↑ ↓ 切换行号，← → 切换两栏" : "点击批注，按 ↑ ↓ 切换行号"}>
      {number}
    </button>;
  }

  function cell(index: number | undefined, side?: Side) {
    if (index === undefined) return <div className="rv-gap" aria-hidden="true" />;
    const line = lines[index];
    const text = line.text.slice(1);
    const content = highlight ? highlight(index, text, side === "old" && line.kind === "context") : text;
    // Avoid tokenizing both copies of thousands of unchanged lines.
    const color = typeof content === "string" && text.length < 1600 &&
      (lines.length <= 1200 || line.kind !== "context") ? language : undefined;
    const edits = typeof content === "string" && inline.get(index);
    return <div className={"rv-line rv-" + line.kind} tabIndex={-1} data-diff-index={index} data-side={side}
      data-destination={destination === index || undefined}>
      {side !== "new" && gutter("old", line.oldLine)}
      {side !== "old" && gutter("new", line.newLine)}
      <span className="rv-sign" aria-hidden="true">{line.text[0]}</span>
      <code>{edits ? changedCode(text, edits, color) : color ? <SyntaxCode source={text} language={color} /> : content}</code>
    </div>;
  }

  return <div className="rv-block" style={{ containIntrinsicBlockSize: "auto " + (rows.length * 26) + "px" }}>
    {rows.map((row, i) => {
      if (row.hunk !== undefined) return <div className="rv-hunk" key={i}>{lines[row.hunk].text}</div>;
      const oldNote = row.old !== undefined && annotate?.("old", lines[row.old].oldLine);
      const newNote = row.next !== undefined && annotate?.("new", lines[row.next].newLine);
      if (!split) return <Fragment key={i}>
        {cell(row.old ?? row.next)}
        {oldNote}
        {newNote}
      </Fragment>;
      return <div key={i} className="rv-pair">
        {cell(row.old, "old")}
        {cell(row.next, "new")}
        {oldNote && <div className="rv-old-note">{oldNote}</div>}
        {newNote && <div className="rv-new-note">{newNote}</div>}
      </div>;
    })}
  </div>;
});
