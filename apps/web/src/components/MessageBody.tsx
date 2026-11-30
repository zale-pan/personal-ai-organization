import { Fragment, type ReactNode } from "react";

// Render text only: model HTML and URLs never become executable markup.
function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, index) =>
    part.startsWith("**") && part.endsWith("**")
      ? <strong key={index}>{part.slice(2, -2)}</strong>
      : part.startsWith("`") && part.endsWith("`")
        ? <code key={index}>{part.slice(1, -1)}</code>
        : <Fragment key={index}>{part}</Fragment>);
}

const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());
const tableDivider = (line: string) => line.includes("|") && cells(line).every(cell => /^:?-{3,}:?$/.test(cell));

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
      blocks.push(<figure className="message-code" key={start}>{language && <figcaption>{language}</figcaption>}<pre><code>{code.join("\n")}</code></pre></figure>);
    } else if (line.includes("|") && index + 1 < lines.length && tableDivider(lines[index + 1])) {
      const headers = cells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) rows.push(cells(lines[index++]));
      blocks.push(<div className="message-table-wrap" key={start}><table><thead><tr>{headers.map((cell,i) => <th key={i} scope="col">{inline(cell)}</th>)}</tr></thead><tbody>{rows.map((row,i) => <tr key={i}>{headers.map((_,j) => <td key={j}>{inline(row[j] ?? "")}</td>)}</tr>)}</tbody></table></div>);
    } else if (/^#{1,6}\s/.test(line)) {
      blocks.push(<h3 key={start}>{inline(line.replace(/^#{1,6}\s+/, ""))}</h3>);
      index++;
    } else if (/^\s*[-*+]\s/.test(line) || /^\s*\d+[.)]\s/.test(line)) {
      const ordered = /^\s*\d+[.)]\s/.test(line);
      const pattern = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/;
      const items: ReactNode[] = [];
      while (index < lines.length && pattern.test(lines[index])) {
        items.push(<li key={index}>{inline(lines[index++].replace(pattern, ""))}</li>);
      }
      blocks.push(ordered ? <ol key={start}>{items}</ol> : <ul key={start}>{items}</ul>);
    } else {
      const paragraph = [line]; index++;
      while (index < lines.length && lines[index].trim() &&
        !/^(\s*```|#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[index]) &&
        !(lines[index].includes("|") && index + 1 < lines.length && tableDivider(lines[index+1]))) paragraph.push(lines[index++]);
      blocks.push(<p key={start}>{inline(paragraph.join("\n"))}</p>);
    }
  }
  return <div className="message-rich-text">{blocks}</div>;
}
