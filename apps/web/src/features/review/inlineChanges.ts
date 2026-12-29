export type ChangeSpan = { start: number; end: number };

const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
function units(text: string) {
  // Plain code, CJK ideographs and ordinary punctuation need no segmentation.
  // Never split an emoji, combining mark or ZWJ sequence across two spans.
  if (/^[\x00-\x7f\u3000-\u301f\u3400-\u9fff\uff01-\uff60]*$/.test(text)) return text.split("");
  return graphemes && Array.from(graphemes.segment(text), item => item.segment);
}

// Only compare already paired rows. Peel off the common edges first so a
// one-character edit on a long line has linear cost. Bound the middle diff
// both per pair and per file for generated code and large replacements.
export function inlineChanges() {
  let budget = 1_000_000;
  const spans = new Map<number, ChangeSpan[]>();
  function pair(old: number, next: number, before: string, after: string) {
    if (!before || !after || before === after || Math.max(before.length, after.length) > 2048) return;
    const a = units(before), b = units(after);
    if (!a || !b) return;
    let start = 0, left = a.length, right = b.length;
    while (start < left && start < right && a[start] === b[start]) start++;
    while (left > start && right > start && a[left - 1] === b[right - 1]) { left--; right--; }
    const width = right - start + 1;
    const cells = (left - start + 1) * width;
    let x = start, y = start;
    const removed: ChangeSpan[] = [], added: ChangeSpan[] = [];
    let shared = start + a.length - left;
    function gap(i: number, j: number) {
      if (x < i) removed.push({ start: x, end: i });
      if (y < j) added.push({ start: y, end: j });
    }
    if (left > start && right > start && cells <= Math.min(budget, 16_384)) {
      budget -= cells;
      const lengths = new Uint16Array(cells);
      for (let i = left - 1; i >= start; i--) {
        for (let j = right - 1; j >= start; j--) {
          const at = (i - start) * width + j - start;
          lengths[at] = a[i] === b[j] ? lengths[at + width + 1] + 1 :
            Math.max(lengths[at + width], lengths[at + 1]);
        }
      }
      let i = start, j = start;
      while (i < left && j < right) {
        const at = (i - start) * width + j - start;
        if (a[i] !== b[j]) {
          if (lengths[at + width] >= lengths[at + 1]) i++;
          else j++;
          continue;
        }
        const from = i, to = j;
        while (i < left && j < right && a[i] === b[j]) { i++; j++; }
        // A single shared letter or ideograph in two different words can
        // align in the wrong place. Preserve digits and emoji as units.
        if (i - from < 2 && /[\p{L}_]/u.test(a[from])) continue;
        gap(from, to);
        shared += i - from;
        x = i; y = j;
      }
    }
    gap(left, right);
    // Entirely unrelated rows are already distinguished by their line tint.
    if (shared * 3 < Math.max(a.length, b.length) || Math.max(removed.length, added.length) > 10) return;
    function record(index: number, ranges: ChangeSpan[], parts: string[], text: string) {
      if (!ranges.length) return;
      if (text.length !== parts.length) {
        const offsets = [0];
        for (const part of parts) offsets.push(offsets.at(-1)! + part.length);
        ranges = ranges.map(({ start, end }) => ({ start: offsets[start], end: offsets[end] }));
      }
      spans.set(index, ranges);
    }
    record(old, removed, a, before);
    record(next, added, b, after);
  }
  return { pair, spans };
}
