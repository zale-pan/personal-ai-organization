import { revealMatchingCode } from "../../components/MessageBody.tsx";

// A code fragment can cross any number of syntax spans. Map offsets in
// the visible source back to text nodes in one forward pass per block.
function collectMatches(nodes: Text[], pattern: RegExp, ranges: Range[]) {
  const text = nodes.length === 1 ? nodes[0].data : nodes.map(node => node.data).join("");
  let index = 0, base = 0;
  const locate = (offset: number) => {
    while (index + 1 < nodes.length && offset >= base + nodes[index].length) {
      base += nodes[index++].length;
    }
    return nodes[index];
  };
  for (const match of text.matchAll(pattern)) {
    const range = document.createRange();
    const start = locate(match.index);
    range.setStart(start, match.index - base);
    const end = match.index + match[0].length;
    const last = locate(end - 1);
    range.setEnd(last, end - base);
    ranges.push(range);
    if (ranges.length >= 300) break;
  }
}

// Work only with rendered message text. Toolbars, generated outlines, source
// markup, hidden URLs and copy controls are not visible matches.
function rangesIn(message: HTMLElement, pattern: RegExp) {
  const ranges: Range[] = [];
  const nodes = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  let block: Element | null = null;
  let parts: Text[] = [];
  for (let node = nodes.nextNode(); node && ranges.length < 300; node = nodes.nextNode()) {
    const parent = node.parentElement;
    if (!parent?.closest(".message-rich-text, .msg-handoff-tag, details[open]:not(.msg-tech-fold) > pre") ||
        parent.closest("button, summary, figcaption, .timeline-outline, .md-task-box, [role=alert], [hidden]")) continue;
    // Diff lines are separate block elements without intervening newlines.
    // Keep their searches independent to avoid matching across two rows.
    const code = parent.closest(".message-code:not(.message-code-diff) pre > code");
    if (block && block !== code) {
      collectMatches(parts, pattern, ranges);
      if (ranges.length >= 300) break;
      parts = [];
    }
    block = code;
    if (code) {
      parts.push(node as Text);
      continue;
    }
    collectMatches([node as Text], pattern, ranges);
  }
  if (block && ranges.length < 300) collectMatches(parts, pattern, ranges);
  return ranges;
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

export function highlightMessage(message: HTMLElement, query: string) {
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
  const paint = () => {
    if (cleared) return;
    const ranges = rangesIn(message, pattern);
    filename?.classList.remove("at-file-match");
    // Leave keyboard focus in the search field. Only reveal the matching
    // label, without opening a preview or requesting attachment bytes.
    if (!ranges.length) {
      const needle = query.toLocaleLowerCase();
      filename = [...message.querySelectorAll<HTMLElement>(".attach-row .attachment-name")]
        .find(el => el.textContent?.toLocaleLowerCase().includes(needle));
      if (filename?.firstChild instanceof Text) {
        filename.classList.add("at-file-match");
        collectMatches([filename.firstChild], pattern, ranges);
        if (!ranges.length) {
          const range = document.createRange();
          range.selectNodeContents(filename);
          ranges.push(range);
        }
      }
    }
    if (!ranges.length) {
      message.scrollIntoView({ block: "center" });
      return;
    }
    if (CSS.highlights && typeof Highlight !== "undefined") {
      CSS.highlights.set(name, new Highlight(...ranges));
      message.classList.add("at-highlighted");
    }
    reveal(ranges[0]);
  };
  // React mounts expanded previews after the search effect. Also handle
  // review requests, which mount their text on the native toggle.
  const observer = new MutationObserver(() => {
    observer.disconnect();
    paint();
  });
  if (request?.classList.contains("timeline-review-request") && !request.querySelector("pre")) {
    observer.observe(request, { childList: true });
  }
  for (const code of message.querySelectorAll(".message-code pre")) {
    observer.observe(code, { childList: true, subtree: true, characterData: true });
  }
  const frame = requestAnimationFrame(paint);
  return () => {
    cleared = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    CSS.highlights?.delete(name);
    filename?.classList.remove("at-file-match");
    message.classList.remove("at-found", "at-highlighted");
    restoreCode();
    if (expand) request.open = false;
  };
}
