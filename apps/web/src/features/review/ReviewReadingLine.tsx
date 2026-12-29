import { Component, type RefObject } from "react";

type Layout = { area: RefObject<HTMLDivElement | null>; split: boolean; wrap: boolean };
type ReadingLine = { index: string; top: number };

// The old rows have already gone by the time a layout effect runs. Capture
// the line in view just before React replaces the columns or reflows the text.
// The component lives inside the keyed scroll pane so it never follows a file
// switch or transfers a position between a preview and the complete file.
export class ReviewReadingLine extends Component<Layout> {
  getSnapshotBeforeUpdate(previous: Layout): ReadingLine | null {
    const area = this.props.area.current;
    if (!area?.clientHeight || previous.split === this.props.split && previous.wrap === this.props.wrap) return null;
    const rect = area.getBoundingClientRect();
    const top = rect.top + area.clientTop;
    // Keep the first fully visible line at its old offset. The next row in
    // split view may be a gap on one side, or a comment stretching both.
    let clipped: ReadingLine | null = null;
    for (let y = top + 1; y < top + area.clientHeight; ) {
      let next = y + 24;
      for (const x of [0.75, 0.25]) {
        const line = document.elementFromPoint(rect.left + area.clientWidth * x, y)?.closest<HTMLElement>(".rv-line");
        if (!line?.dataset.diffIndex || !area.contains(line)) continue;
        const bounds = line.getBoundingClientRect();
        if (bounds.top >= top - 0.5) return { index: line.dataset.diffIndex, top: bounds.top - rect.top };
        clipped = { index: line.dataset.diffIndex, top: bounds.top - rect.top };
        next = Math.max(y + 1, bounds.bottom + 1);
        break;
      }
      y = next;
    }
    return clipped;
  }

  componentDidUpdate(_previous: Layout, _state: unknown, line: ReadingLine | null) {
    const area = this.props.area.current;
    if (!area || !line) return;
    const target = area.querySelector<HTMLElement>('[data-diff-index="' + line.index + '"]');
    if (target) {
      const bounds = target.getBoundingClientRect();
      // Leave the preceding row visibly clipped even after Chromium rounds
      // scrollTop to physical pixels on a fractionally scaled display.
      const row = target.closest(".rv-pair") ?? target;
      const previous = row.previousElementSibling ?? row.parentElement?.previousElementSibling?.lastElementChild;
      const limit = previous ? previous.getBoundingClientRect().height + area.clientTop - 3 : area.clientTop;
      const offset = Math.min(limit, Math.max(-bounds.height + 2, line.top));
      area.scrollTop += bounds.top - area.getBoundingClientRect().top - offset;
    }
  }

  render() { return null; }
}
