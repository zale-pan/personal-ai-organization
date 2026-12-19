import { Fragment, memo, type ReactNode } from "react";
import type { ReviewComment, ReviewDiffLine } from "../../../../../packages/contracts/review.ts";
import { SyntaxCode } from "../../components/SyntaxCode.tsx";
import type { ReviewRow } from "./splitRows.ts";

type Side = ReviewComment["side"];
export function locationLabel(side: Side, line: number) {
  return (side === "old" ? "原文件" : "新文件") + "第 " + line + " 行";
}

export const SplitBlock = memo(function SplitBlock({ rows, lines, split, enabled, locked, limit, focusAnchor,
  notes, annotate, highlight, language }: {
  rows: ReviewRow[];
  lines: ReviewDiffLine[];
  split: boolean;
  enabled: boolean;
  locked: boolean;
  limit: boolean;
  focusAnchor?: string;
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
    const color = language && typeof content === "string" && text.length < 1600 &&
      (lines.length <= 1200 || line.kind !== "context");
    return <div className={"rv-line rv-" + line.kind} tabIndex={-1} data-diff-index={index} data-side={side}>
      {side !== "new" && gutter("old", line.oldLine)}
      {side !== "old" && gutter("new", line.newLine)}
      <span className="rv-sign" aria-hidden="true">{line.text[0]}</span>
      <code>{color ? <SyntaxCode source={text} language={language} /> : content}</code>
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
