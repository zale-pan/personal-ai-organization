import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Lexer, type MarkedToken, type Token, type Tokens } from "marked";
import { CheckIcon, CopyIcon } from "./Icons.tsx";
import { SyntaxCode } from "./SyntaxCode.tsx";
import { CodeReader, WrapIcon } from "./CodeReader.tsx";
import { isDesktopPlatform } from "../platform.ts";
import "./MessageBody.css";

function diffLineClass(line: string): string {
  if (line.startsWith("@@")) return "diff-line diff-hunk";
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) {
    return "diff-line diff-meta";
  }
  if (line.startsWith("+")) return "diff-line diff-add";
  if (line.startsWith("-")) return "diff-line diff-del";
  return "diff-line";
}

export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  // Older WebViews may lack the Clipboard API. Restore the original focus even
  // when legacy copying fails, and never show a success message on failure.
  const previous = document.activeElement;
  const input = document.createElement("textarea");
  try {
    input.value = text;
    input.readOnly = true;
    input.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    (previous?.closest("dialog[open]") ?? document.body).appendChild(input);
    input.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    input.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

// Only the selected message needs to reveal matching code. The original
// expansion belongs to the reader and survives search navigation and exit.
const codePreviews = new WeakMap<HTMLElement, (query: string) => () => void>();
// Session-only, scoped by reader, message and fence ordinal. Never retain
// code, DOM nodes or search-driven positions in the remount cache.
type CodePosition = { opened: boolean; wrap: boolean; top: number; left: number };
const codePositions = new Map<string, CodePosition>();
export function revealMatchingCode(message: HTMLElement, query: string) {
  const restore = Array.from(message.querySelectorAll<HTMLElement>(".message-code"),
    el => codePreviews.get(el)?.(query.toLocaleLowerCase()));
  return () => restore.forEach(reset => reset?.());
}

export function CodeBlock({
  code,
  language,
  readingKey,
  collapseThreshold = 24,
  previewLines = 16,
}: {
  code: string;
  language?: string;
  readingKey?: string;
  collapseThreshold?: number;
  previewLines?: number;
}) {
  const lang = language?.trim().split(/\s+/)[0] || "code";
  const isDiff = /^(diff|patch)$/i.test(lang);
  const lines = code.split("\n");
  const isLong = lines.length > collapseThreshold;
  const figure = useRef<HTMLElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const saved = readingKey && isLong ? codePositions.get(readingKey) : undefined;
  const [opened, setOpened] = useState(saved?.opened ?? false);
  const [wrap, setWrap] = useState(saved?.wrap ?? true);
  const offset = useRef({ top: saved?.top ?? 0, left: saved?.left ?? 0 });
  const previewOffset = useRef<{ top: number; left: number } | null>(null);
  const [peek, setPeek] = useState(false);
  const expanded = opened || peek;
  useLayoutEffect(() => {
    const element = pre.current;
    if (!element || !readingKey || !isLong) return;
    if (!peek && !previewOffset.current) {
      element.scrollTop = offset.current.top;
      element.scrollLeft = offset.current.left;
    }
    return () => {
      if (!peek && !previewOffset.current) offset.current = { top: element.scrollTop, left: element.scrollLeft };
      codePositions.delete(readingKey);
      if (!opened && wrap && !offset.current.top && !offset.current.left) return;
      codePositions.set(readingKey, { opened, wrap, ...offset.current });
      if (codePositions.size > 96) codePositions.delete(codePositions.keys().next().value!);
    };
  }, [readingKey, isLong, opened, wrap, peek]);
  useLayoutEffect(() => {
    const element = figure.current;
    if (!element || !isLong) return;
    codePreviews.set(element, query => {
      const scroller = pre.current;
      if (!scroller || !code.toLocaleLowerCase().includes(query)) return () => {};
      // A hit in a manually opened block can scroll before React commits
      // peek, or even between batched open/close updates. Capture it now.
      const snapshot = previewOffset.current ? { ...previewOffset.current }
        : { top: scroller.scrollTop, left: scroller.scrollLeft };
      previewOffset.current = offset.current = snapshot;
      setPeek(true);
      return () => {
        if (previewOffset.current !== snapshot) return;
        previewOffset.current = null;
        if (pre.current) {
          pre.current.scrollTop = snapshot.top;
          pre.current.scrollLeft = snapshot.left;
        }
        setPeek(false);
      };
    });
    return () => { codePreviews.delete(element); };
  }, [code, isLong]);
  const [copyState, setCopyState] = useState<"idle" | "pending" | "copied" | "failed">("idle");
  const copySeq = useRef(0);
  const [reader, setReader] = useState<HTMLButtonElement | null>(null);
  const closeReader = useCallback(() => setReader(null), []);

  useEffect(() => {
    setCopyState("idle");
    return () => { copySeq.current++; };
  }, [code]);

  useEffect(() => {
    if (copyState !== "copied") return;
    const timer = setTimeout(() => setCopyState("idle"), 1800);
    return () => clearTimeout(timer);
  }, [copyState]);

  const handleCopy = async () => {
    const seq = ++copySeq.current;
    setCopyState("pending");
    const ok = await copyText(code);
    if (seq === copySeq.current) setCopyState(ok ? "copied" : "failed");
  };

  const visible = isLong && !expanded ? lines.slice(0, previewLines) : lines;
  return (
    <figure ref={figure} className={"message-code" + (isDiff ? " message-code-diff" : "")} data-wrap={wrap}
      data-expanded={isLong && expanded || undefined}>
      <figcaption className="message-code-header">
        <span className="message-code-lang" title={lang}>{lang}</span>
        <div className="message-code-actions">
          {isLong && (
            <button type="button" className="message-code-btn" aria-expanded={expanded}
              onClick={() => { setOpened(!expanded); setPeek(false); }}>
              {expanded ? "收起" : "展开全部（" + lines.length + " 行）"}
            </button>
          )}
          <button type="button" className="message-code-btn code-wrap-toggle" aria-label="自动换行"
            aria-pressed={wrap} title={wrap ? "取消自动换行" : "自动换行"} onClick={() => setWrap(value => !value)}>
            <WrapIcon />
          </button>
          <button type="button" className="message-code-btn" aria-label="放大阅读" aria-haspopup="dialog"
            title="放大阅读" onClick={event => setReader(event.currentTarget)}>
            <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor"
              strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3h5v5m0-5-6 6M3 12v5h5m-5 0 6-6" />
            </svg>
          </button>
          <button type="button" className="message-code-btn" disabled={copyState === "pending"}
            title="复制完整代码" onClick={() => void handleCopy()}>
            {copyState === "copied" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            <span aria-live="polite">{copyState === "copied" ? "已复制" : "复制"}</span>
          </button>
        </div>
      </figcaption>
      {reader && <CodeReader trigger={reader} source={code} language={lang} lineCount={lines.length}
        readingKey={readingKey} defaultWrap={wrap} onClose={closeReader}
        copyState={copyState} onCopy={handleCopy} copyText={copyText}>
        {isDiff ? lines.map((line, i) =>
          <span key={i} data-line={i + 1} className={diffLineClass(line)}>{line}{i < lines.length - 1 && "\n"}</span>)
          : <SyntaxCode source={code} language={lang} numbered />}
      </CodeReader>}
      {!reader && copyState === "failed" && <p role="alert" className="code-copy-error">复制失败，请选中代码手动复制。</p>}
      <pre ref={pre} className={isLong && expanded ? "is-expanded" : undefined} tabIndex={0} aria-label={lang + " 代码"}>
        <code>
          {isDiff
            ? visible.map((line, index) => <span key={index} className={diffLineClass(line)}>{line}</span>)
            : <SyntaxCode source={visible === lines ? code : visible.join("\n")} language={lang} />}
        </code>
      </pre>
      {isLong && !expanded && (
        <button type="button" className="code-expand-bar" onClick={() => setOpened(true)}>
          展开剩余 {lines.length - visible.length} 行
        </button>
      )}
    </figure>
  );
}

function webLink(value: string) {
  if (!/^https?:\/\//i.test(value) || /[\s\\\x00-\x1f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url.href;
  } catch {
    return null;
  }
}

function DesktopLink({ href, children }: { href: string; children: ReactNode }) {
  const [result, setResult] = useState<boolean | null>(null);
  useEffect(() => {
    if (result === null) return;
    const timer = setTimeout(() => setResult(null), 3000);
    return () => clearTimeout(timer);
  }, [result]);
  return (
    <span className="desktop-message-link">
      <span title={href}>{children}</span>{" "}
      <button type="button" title={href} onClick={async () => setResult(await copyText(href))}>
        <span aria-live="polite">{result === null ? "复制链接" : result ? "链接已复制" : "复制失败，重试"}</span>
      </button>
      {result === false && <span className="link-copy-source">{href}</span>}
    </span>
  );
}

// Only use the built-in lexer, never HTML output. The renderer owns all tags
// and attributes. Raw HTML stays text and remote images never auto-load.
function renderTokens(tokens: Token[], depth = 0, inLink = false, nextBlock?: () => string): ReactNode[] {
  if (depth > 16) return tokens.map(token => token.raw);
  const children = (items: Token[]) => renderTokens(items, depth + 1, inLink, nextBlock);
  return (tokens as MarkedToken[]).map((token, key) => {
    switch (token.type) {
      case "space":
      case "def": return null;
      case "text": return token.tokens ? <Fragment key={key}>{children(token.tokens)}</Fragment> : token.text;
      case "escape": return token.text;
      case "html": return token.block ? <pre className="md-literal" key={key}>{token.raw}</pre> : token.raw;
      case "br": return <br key={key} />;
      case "hr": return <hr key={key} />;
      case "codespan": return <code key={key}>{token.text}</code>;
      case "code": {
        const position = nextBlock?.();
        return <CodeBlock key={position ?? key} readingKey={position} language={token.lang} code={token.text} />;
      }
      case "strong": return <strong key={key}>{children(token.tokens)}</strong>;
      case "em": return <em key={key}>{children(token.tokens)}</em>;
      case "del": return <del key={key}>{children(token.tokens)}</del>;
      case "paragraph": return <p key={key}>{children(token.tokens)}</p>;
      case "blockquote": return <blockquote key={key}>{children(token.tokens)}</blockquote>;
      case "heading": {
        const Heading = (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[token.depth - 1];
        return <Heading key={key}>{children(token.tokens)}</Heading>;
      }
      case "link":
      case "image": {
        if (inLink) return token.text || token.raw;
        const href = webLink(token.href);
        if (!href) return token.raw;
        const label = token.type === "image" ? "图片 · " + (token.text || href) : renderTokens(token.tokens, depth + 1, true, nextBlock);
        if (isDesktopPlatform()) return <DesktopLink key={key + href} href={href}>{label}</DesktopLink>;
        return (
          <a key={key} className="msg-inline-link" href={href} target="_blank" rel="noopener noreferrer" title={href}>
            {label}
          </a>
        );
      }
      case "list": {
        const List = token.ordered ? "ol" : "ul";
        return (
          <List key={key} start={typeof token.start === "number" ? token.start : undefined}>
            {children(token.items)}
          </List>
        );
      }
      case "list_item": return <li key={key} className={token.task ? "md-task-item" : undefined}>{children(token.tokens)}</li>;
      case "checkbox": return (
        <span key={key} className={"md-task-box" + (token.checked ? " checked" : "")}
          role="img" aria-label={token.checked ? "已完成" : "未完成"}>
          {token.checked ? "✓" : ""}
        </span>
      );
      case "table": return (
        <div className="message-table-wrap" key={key} tabIndex={0} role="region" aria-label="消息表格">
          <table>
            <thead><tr>{token.header.map((cell, i) => (
              <th key={i} scope="col" style={{ textAlign: cell.align ?? undefined }}>{children(cell.tokens)}</th>
            ))}</tr></thead>
            <tbody>{token.rows.map((row, j) => (
              <tr key={j}>{row.map((cell, i) => (
                <td key={i} style={{ textAlign: cell.align ?? undefined }}>{children(cell.tokens)}</td>
              ))}</tr>
            ))}</tbody>
          </table>
        </div>
      );
    }
  });
}

function MessageOutline({ headings }: { headings: Tokens.Heading[] }) {
  return (
    <details className="timeline-outline">
      <summary>回复目录 · {headings.length} 节</summary>
      {headings.map((heading, index) => (
        <button key={index} type="button" onClick={event => {
          const outline = event.currentTarget.closest("details");
          const section = outline?.parentElement?.querySelectorAll<HTMLElement>(
            ":scope > :is(h1,h2,h3,h4,h5,h6)",
          )[index];
          if (!section || !outline) return;
          outline.open = false;
          section.tabIndex = -1;
          section.focus({ preventScroll: true });
          section.scrollIntoView({ block: "start" });
        }}>
          {heading.tokens.map(t => "text" in t ? t.text : t.raw).join("") || "第 " + (index + 1) + " 节"}
        </button>
      ))}
    </details>
  );
}

export const MessageBody = memo(function MessageBody({ body, outline = false, readingKey }: {
  body: string; outline?: boolean; readingKey?: string;
}) {
  try {
    const tokens = Lexer.lex(body, { gfm: true, breaks: true });
    const headings = outline && body.length >= 320
      ? tokens.filter((t): t is Tokens.Heading => t.type === "heading") : [];
    let block = 0;
    return <div className="message-rich-text md-reading">
      {headings.length >= 3 && <MessageOutline headings={headings} />}
      {renderTokens(tokens, 0, false, readingKey ? () => readingKey + ":" + block++ : undefined)}
    </div>;
  } catch {
    // A malformed or excessively nested reply should not take down the chat.
    return <div className="message-rich-text md-literal">{body}</div>;
  }
});
