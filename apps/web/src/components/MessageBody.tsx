import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { CheckIcon, CopyIcon } from "./Icons.tsx";

// Render text only: model HTML never becomes executable markup; only safe http(s) links are allowed.
const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*(?!\s)[^*\n]+?(?<!\s)\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/g;

function inline(text: string): ReactNode[] {
  return text.split(INLINE_TOKEN_RE).map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("~~") && part.endsWith("~~") && part.length >= 4) {
      return <del key={index}>{part.slice(2, -2)}</del>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length >= 3) {
      return <em key={index}>{part.slice(1, -1)}</em>;
    }
    const linkMatch = part.match(/^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (linkMatch) {
      const [, label, url] = linkMatch;
      if (/^https?:\/\//.test(url)) {
        return (
          <a
            key={index}
            className="msg-inline-link"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {label}
          </a>
        );
      }
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());
const tableDivider = (line: string) => line.includes("|") && cells(line).every(cell => /^:?-{3,}:?$/.test(cell));

const DEFAULT_COLLAPSE_THRESHOLD = 24;
const DEFAULT_PREVIEW_LINES = 16;

function diffLineClass(line: string): string {
  if (line.startsWith("@@")) return "diff-line diff-hunk";
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) {
    return "diff-line diff-meta";
  }
  if (line.startsWith("+")) return "diff-line diff-add";
  if (line.startsWith("-")) return "diff-line diff-del";
  return "diff-line";
}

async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea fallback
  }
  try {
    if (typeof document === "undefined") return false;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function CodeBlock({
  code,
  language,
  collapseThreshold = DEFAULT_COLLAPSE_THRESHOLD,
  previewLines = DEFAULT_PREVIEW_LINES,
}: {
  code: string;
  language?: string;
  collapseThreshold?: number;
  previewLines?: number;
}) {
  const normalizedLang = (language ?? "").trim();
  const displayLang = normalizedLang || "code";
  const isDiff = /^(diff|patch)$/i.test(normalizedLang);
  const lines = code.split("\n");
  const isLong = lines.length > collapseThreshold;

  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const visibleLines = isLong && !expanded ? lines.slice(0, previewLines) : lines;

  const handleCopy = async () => {
    await copyTextSafely(code);
    setCopied(true);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1500);
  };

  return (
    <figure className={`message-code${isDiff ? " message-code-diff" : ""}`}>
      <figcaption className="message-code-header">
        <span className="message-code-lang">{displayLang}</span>
        <div className="message-code-actions">
          {isLong && (
            <button
              type="button"
              className="message-code-btn"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? "收起" : `展开全部（${lines.length} 行）`}
            </button>
          )}
          <button
            type="button"
            className="message-code-btn"
            onClick={() => void handleCopy()}
          >
            {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </figcaption>
      <pre className={isLong && expanded ? "is-expanded" : undefined}>
        <code>
          {isDiff
            ? visibleLines.map((diffLine, idx) => (
                <span key={idx} className={diffLineClass(diffLine)}>
                  {diffLine}
                </span>
              ))
            : visibleLines.join("\n")}
        </code>
      </pre>
      {isLong && !expanded && (
        <button
          type="button"
          className="code-expand-bar"
          onClick={() => setExpanded(true)}
        >
          展开剩余 {lines.length - visibleLines.length} 行
        </button>
      )}
    </figure>
  );
}

export function MessageBody({ body }: { body: string }) {
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  const blocks: ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const start = index;
    const line = lines[index];
    if (!line.trim()) { index++; continue; }
    if (line.trim().startsWith("```")) {
      const language = line.trim().slice(3);
      const code: string[] = [];
      index++;
      while (index < lines.length && !lines[index].trim().startsWith("```")) code.push(lines[index++]);
      if (index < lines.length) index++;
      blocks.push(<CodeBlock key={start} code={code.join("\n")} language={language} />);
    } else if (line.includes("|") && index + 1 < lines.length && tableDivider(lines[index + 1])) {
      const headers = cells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) rows.push(cells(lines[index++]));
      blocks.push(<div className="message-table-wrap" key={start}><table><thead><tr>{headers.map((cell,i) => <th key={i} scope="col">{inline(cell)}</th>)}</tr></thead><tbody>{rows.map((row,i) => <tr key={i}>{headers.map((_,j) => <td key={j}>{inline(row[j] ?? "")}</td>)}</tr>)}</tbody></table></div>);
    } else if (/^(#{1,6})\s/.test(line)) {
      const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
      const level = headingMatch ? headingMatch[1].length : 3;
      const content = inline(headingMatch ? headingMatch[2] : line.replace(/^#{1,6}\s+/, ""));
      if (level === 1) blocks.push(<h1 key={start}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={start}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={start}>{content}</h3>);
      else blocks.push(<h4 key={start}>{content}</h4>);
      index++;
    } else if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push(<hr key={start} />);
      index++;
    } else if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) {
        quoteLines.push(lines[index++].replace(/^\s*>\s?/, ""));
      }
      blocks.push(
        <blockquote key={start}>
          <p>{inline(quoteLines.join("\n"))}</p>
        </blockquote>,
      );
    } else if (/^\s*[-*+]\s/.test(line) || /^\s*\d+[.)]\s/.test(line)) {
      const ordered = /^\s*\d+[.)]\s/.test(line);
      const pattern = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/;
      const items: ReactNode[] = [];
      while (index < lines.length && pattern.test(lines[index])) {
        const lineKey = index;
        const content = lines[index++].replace(pattern, "");
        if (!ordered) {
          const taskMatch = content.match(/^\[([ xX])\]\s+(.*)$/);
          if (taskMatch) {
            const checked = taskMatch[1].toLowerCase() === "x";
            items.push(
              <li key={lineKey} className="md-task-item">
                <span
                  className={`md-task-box${checked ? " checked" : ""}`}
                  role="img"
                  aria-label={checked ? "已完成" : "未完成"}
                >
                  {checked ? "✓" : ""}
                </span>
                <span>{inline(taskMatch[2])}</span>
              </li>,
            );
            continue;
          }
        }
        items.push(<li key={lineKey}>{inline(content)}</li>);
      }
      blocks.push(ordered ? <ol key={start}>{items}</ol> : <ul key={start}>{items}</ul>);
    } else {
      const paragraph = [line]; index++;
      while (index < lines.length && lines[index].trim() &&
        !/^(\s*```|#{1,6}\s|\s*(?:-{3,}|\*{3,})\s*$|\s*>\s?|\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[index]) &&
        !(lines[index].includes("|") && index + 1 < lines.length && tableDivider(lines[index+1]))) paragraph.push(lines[index++]);
      blocks.push(<p key={start}>{inline(paragraph.join("\n"))}</p>);
    }
  }
  return <div className="message-rich-text">{blocks}</div>;
}
