// The quote stays editable Markdown. Recognise only a complete excerpt
// at the end of a quote, so appending a new one always shows the latest.
export function codeQuote(lines: string, language: string, text: string) {
  // Keep nested Markdown fences inside the excerpt, even in a quoted reply.
  let width = 3;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = "`".repeat(width);
  const lang = /^[\w.+#-]{1,40}$/.test(language) ? language : "code";
  return lines + "\n" + fence + lang + "\n" + text + (text.endsWith("\n") ? "" : "\n") + fence;
}

export function codeQuotePreview(quote?: string) {
  if (!quote?.endsWith("```")) return;
  const end = quote.lastIndexOf("\n");
  const fence = quote.slice(end + 1);
  if (!/^`{3,}$/.test(fence)) return;
  const open = quote.lastIndexOf("\n" + fence, end - 1);
  if (open < 0) return;
  const title = quote.lastIndexOf("\n", open - 1) + 1;
  if (title && quote.slice(title - 2, title) !== "\n\n") return;
  const lines = quote.slice(title, open);
  const start = quote.indexOf("\n", open + 1) + 1;
  const language = quote.slice(open + 1 + fence.length, start - 1);
  if (!/^第 \d+(?:–\d+)? 行$/.test(lines) || !/^[\w.+#-]{1,40}$/.test(language)) return;
  const raw = quote.slice(start, end).trim();
  if (!raw) return;
  const summary = raw.slice(0, 300).replace(/\s+/g, " ") + (raw.length > 300 ? "…" : "");
  return { label: language + " · " + lines, summary, start, earlier: title > 0 };
}
