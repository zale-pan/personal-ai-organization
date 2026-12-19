import { revealMatchingCode } from "../../components/MessageBody.tsx";

// Work only with rendered message text. Toolbars, generated outlines, source
// markup, hidden URLs and copy controls are not visible matches.
function rangesIn(message: HTMLElement, query: string) {
  const ranges: Range[] = [];
  const pattern = new RegExp(query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "giu");
  const nodes = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  for (let node = nodes.nextNode(); node && ranges.length < 300; node = nodes.nextNode()) {
    const parent = node.parentElement;
    if (!parent?.closest(".message-rich-text, .msg-handoff-tag, details[open]:not(.msg-tech-fold) > pre") ||
        parent.closest("button, summary, figcaption, .timeline-outline, .md-task-box, [role=alert], [hidden]")) continue;
    for (const match of (node.nodeValue ?? "").matchAll(pattern)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      ranges.push(range);
      if (ranges.length >= 300) break;
    }
  }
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
  const request = message.querySelector<HTMLDetailsElement>(
    ".timeline-review-request, .msg-agent-body > details, .msg-system-card > details",
  );
  const expand = request && !request.open;
  if (expand) request.open = true;
  const restoreCode = revealMatchingCode(message, query);
  const paint = () => {
    const ranges = rangesIn(message, query);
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
    cancelAnimationFrame(frame);
    observer.disconnect();
    CSS.highlights?.delete(name);
    message.classList.remove("at-found", "at-highlighted");
    restoreCode();
    if (expand) request.open = false;
  };
}
