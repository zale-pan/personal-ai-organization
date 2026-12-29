import { memo, type ReactNode } from "react";

const js = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else",
  "export", "extends", "finally", "for", "from", "function", "if", "import", "in", "instanceof", "let", "new",
  "of", "return", "static", "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "yield",
]);
const ts = new Set([...js, "abstract", "any", "as", "boolean", "declare", "enum", "implements", "interface",
  "keyof", "never", "number", "private", "protected", "public", "readonly", "satisfies", "string", "type", "unknown"]);
const python = new Set([
  "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del", "elif", "else",
  "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);
const json = new Set<string>();
const languages = new Map([
  ["javascript", js], ["js", js], ["jsx", js], ["typescript", ts], ["ts", ts], ["tsx", ts],
  ["python", python], ["python3", python], ["py", python], ["json", json], ["jsonc", json],
]);

// A small lexical pass, not an HTML renderer or parser. Consume unfinished
// literals once to the end of the preview instead of retrying from each quote.
export function syntaxParts(source: string, language: string) {
  const words = languages.get(language.toLowerCase());
  if (!words || source.length > 48_000) return [];
  const py = words === python;
  const tokens = py
    ? /#[^\n]*|'''|"""|['"]|[\p{ID_Start}_]\p{ID_Continue}*|0[xob][\da-f_]+|\d[\d_]*(?:\.[\d_]*)?(?:e[+-]?\d+)?/giu
    : /\/\/[^\n]*|\/\*|['"`]|[\p{ID_Start}_$][\p{ID_Continue}$]*|0[xob][\da-f_]+|\d[\d_]*(?:\.[\d_]*)?(?:e[+-]?\d+)?/giu;
  const parts: { text: string; kind?: string }[] = [];
  let plain = 0;
  for (let match; (match = tokens.exec(source));) {
    const [token] = match;
    let kind: string;
    if (token === "/*") {
      const close = source.indexOf("*/", tokens.lastIndex);
      tokens.lastIndex = close < 0 ? source.length : close + 2;
      kind = "comment";
    } else if (token.startsWith("//") || token.startsWith("#")) {
      kind = "comment";
    } else if (/^['"`]/.test(token)) {
      let end = tokens.lastIndex;
      while (end < source.length) {
        if (source.startsWith(token, end)) { end += token.length; break; }
        if (token.length === 1 && token !== "`" && source[end] === "\n") break;
        end += source[end] === "\\" && end + 1 < source.length ? 2 : 1;
      }
      tokens.lastIndex = end;
      kind = words === json && /^\s*:/.test(source.slice(end)) ? "key" : "string";
    } else if (words.has(token)) {
      kind = "keyword";
    } else if (/^\d/.test(token) || (py ? /^(True|False|None)$/ : /^(true|false|null|undefined)$/).test(token)) {
      kind = "value";
    } else if (words !== json && /^\s*\(/.test(source.slice(tokens.lastIndex))) {
      kind = "call";
    } else continue;

    // Cap DOM work as well as source length. The fallback keeps every byte
    // selectable and searchable, including minified or generated code.
    if (parts.length >= 1600) return [];
    if (plain < match.index) parts.push({ text: source.slice(plain, match.index) });
    plain = tokens.lastIndex;
    parts.push({ kind, text: source.slice(match.index, plain) });
  }
  if (plain < source.length) parts.push({ text: source.slice(plain) });
  return parts;
}

function paint(text: string, index: number, kind?: string) {
  return kind ? <span className={"syntax-" + kind} key={index}>{text}</span> : text;
}

export const SyntaxCode = memo(function SyntaxCode({ source, language, numbered }: {
  source: string; language: string; numbered?: boolean;
}) {
  const parts = syntaxParts(source, language);
  if (!numbered) return parts.length ? parts.map(({ text, kind }, i) => paint(text, i, kind)) : source;

  // Split after lexing so multiline strings and comments retain their colour.
  // Real newlines keep the original source selectable. CSS supplies the numbers.
  const lines: ReactNode[][] = [[]];
  if (!parts.length) parts.push({ text: source });
  parts.forEach(({ text, kind }, i) => {
    text.split("\n").forEach((piece, offset) => {
      if (offset) lines.push([]);
      if (piece) lines.at(-1)!.push(paint(piece, i, kind));
    });
  });
  return lines.map((line, i) => <span key={i} data-line={i + 1}>{line}{i < lines.length - 1 && "\n"}</span>);
});
