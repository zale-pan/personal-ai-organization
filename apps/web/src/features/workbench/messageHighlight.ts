import { revealMatchingCode } from "../../components/MessageBody.tsx";

// Keep plain offsets for navigation. A live Range per occurrence makes edits
// to code blocks expensive when even a single character has thousands of hits.
type Match = { first: Text; start: number; last: Text; end: number; file?: HTMLElement };

function asRange(hit: Match) {
  const range = document.createRange();
  range.setStart(hit.first, hit.start);
  range.setEnd(hit.last, hit.end);
  return range;
}

// A code fragment can cross any number of syntax spans. Map offsets in
// the visible source back to text nodes in one forward pass per block.
function collectMatches(nodes: Text[], pattern: RegExp, matches: Match[], file?: HTMLElement) {
  const text = nodes.length === 1 ? nodes[0].data : nodes.map(node => node.data).join("");
  let index = 0, base = 0;
  const locate = (offset: number) => {
    while (index + 1 < nodes.length && offset >= base + nodes[index].length) {
      base += nodes[index++].length;
    }
    return nodes[index];
  };
  for (const match of text.matchAll(pattern)) {
    const first = locate(match.index);
    const start = match.index - base;
    const end = match.index + match[0].length;
    const last = locate(end - 1);
    matches.push({ first, start, last, end: end - base, file });
  }
}

// Work only with rendered message text. Toolbars, generated outlines, source
// markup, hidden URLs and copy controls are not visible matches.
function matchesIn(message: HTMLElement, pattern: RegExp) {
  const matches: Match[] = [];
  const nodes = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  let block: Element | null = null;
  let parts: Text[] = [];
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const parent = node.parentElement;
    if (!parent?.closest(".message-rich-text, .msg-handoff-tag, details[open]:not(.msg-tech-fold) > pre") ||
        parent.closest("button, summary, figcaption, .timeline-outline, .md-task-box, [role=alert], [hidden]")) continue;
    // Diff lines are separate block elements without intervening newlines.
    // Keep their searches independent to avoid matching across two rows.
    const code = parent.closest(".message-code:not(.message-code-diff) pre > code");
    if (block && block !== code) {
      collectMatches(parts, pattern, matches);
      parts = [];
    }
    block = code;
    if (code) {
      parts.push(node as Text);
      continue;
    }
    collectMatches([node as Text], pattern, matches);
  }
  if (block) collectMatches(parts, pattern, matches);
  // A message can match both in its text and in several filenames. Never
  // open the preview or request any attachment bytes when traversing them.
  for (const file of message.querySelectorAll<HTMLElement>(".attach-row .attachment-name")) {
    if (file.firstChild instanceof Text) collectMatches([file.firstChild], pattern, matches, file);
  }
  return matches;
}

// A hit can be inside a tall code scroller, a horizontally scrolling table
// and the conversation viewport. Re-measure the line after each inner scroll.
function reveal(range: Range) {
  let element = range.startContainer.parentElement;
  while (element) {
    const viewport = element.classList.contains("stream-scroll");
    if (viewport || element.matches("pre, .message-table-wrap")) {
      const line = range.getClientRects()[0];
      if (!line) return;
      const box = element.getBoundingClientRect();
      if (element.scrollHeight > element.clientHeight) {
        element.scrollTop += line.top - box.top + (line.height - element.clientHeight) / 2;
      }
      if (element.scrollWidth > element.clientWidth && (line.left < box.left || line.right > box.right)) {
        element.scrollLeft += line.left - box.left - element.clientWidth / 4;
      }
      if (viewport) break;
    }
    element = element.parentElement;
  }
}

const name = "atelier-message";
const others = "atelier-message-others";

export function highlightMessage(message: HTMLElement, query: string) {
  return findInMessage(message, query).clear;
}

export function findInMessage(message: HTMLElement, query: string, fromEnd = false,
  onPosition?: (index: number, count: number) => void) {
  message.classList.add("at-found");
  // The outline can close and reopen independently. Keep just the row id
  // on its mounted stream, separate from the transient text highlight.
  const stream = message.closest<HTMLElement>(".stream-scroll");
  if (stream && message.dataset.entryId) stream.dataset.readingMatch = message.dataset.entryId;
  const request = message.querySelector<HTMLDetailsElement>(
    ".timeline-review-request, .msg-agent-body > details, .msg-system-card > details",
  );
  const expand = request && !request.open;
  if (expand) request.open = true;
  const restoreCode = revealMatchingCode(message, query);
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "giu");
  let filename: HTMLElement | undefined;
  let cleared = false;
  let matches: Match[] = [];
  let index = 0;
  let painted = -1;
  let moved = false;
  const select = (next: number) => {
    index = next;
    const hit = matches[index];
    if (filename !== hit?.file) {
      filename?.classList.remove("at-file-match");
      filename = hit?.file;
      filename?.classList.add("at-file-match");
    }
    onPosition?.(index, matches.length);
    if (!hit) return message.scrollIntoView({ block: "center" });
    const range = asRange(hit);
    if (CSS.highlights && typeof Highlight !== "undefined") {
      if (painted < 0 || Math.abs(painted - index) >= 100) {
        // Bound the secondary tint, never the number of reachable results.
        painted = index;
        const start = Math.max(0, Math.min(index - 150, matches.length - 300));
        if (matches.length > 1) CSS.highlights.set(others, new Highlight(...matches.slice(start, start + 300).map(asRange)));
      }
      const active = new Highlight(range);
      active.priority = 1;
      CSS.highlights.set(name, active);
      message.classList.add("at-highlighted");
    }
    reveal(range);
  };
  const paint = () => {
    if (cleared) return;
    matches = matchesIn(message, pattern);
    painted = -1;
    CSS.highlights?.delete(others);
    CSS.highlights?.delete(name);
    message.classList.remove("at-highlighted");
    const last = Math.max(0, matches.length - 1);
    select(moved ? Math.min(index, last) : fromEnd ? last : 0);
  };
  // React mounts expanded previews after the search effect. Also handle
  // review requests, which mount their text on the native toggle.
  const observer = new MutationObserver(paint);
  if (request?.classList.contains("timeline-review-request") && !request.querySelector("pre")) {
    observer.observe(request, { childList: true });
  }
  for (const code of message.querySelectorAll(".message-code pre")) {
    observer.observe(code, { childList: true, subtree: true, characterData: true });
  }
  const frame = requestAnimationFrame(paint);
  const clear = () => {
    cleared = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    CSS.highlights?.delete(others);
    CSS.highlights?.delete(name);
    filename?.classList.remove("at-file-match");
    message.classList.remove("at-found", "at-highlighted");
    restoreCode();
    if (expand) request.open = false;
  };
  const step = (direction: number, wrap: boolean) => {
    if (cleared) return false;
    if (painted < 0 || !matches[index]?.first.isConnected) paint();
    const next = index + direction;
    if (!matches.length || (!wrap && (next < 0 || next >= matches.length))) return false;
    moved = true;
    select((next + matches.length) % matches.length);
    return true;
  };
  return { step, clear };
}
