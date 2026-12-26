import { labelFor, mentionPattern } from "../contracts/mentions.ts";

const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
const maxPrefix = 160;
const separators = /[\s，。；！？、：,.!?;:]/g;

function headline(text: string): string {
  // Dots inside paths, filenames and versions are part of the first sentence.
  const line = text.slice(0, 256).split(/[\r\n]/, 1)[0].trimEnd();
  const sentence = line.split(/[。！？]|[.!?](?=\s|$)/, 1)[0].trimEnd() || line;
  if (sentence.length <= 28) return sentence;
  let end = 0;
  let count = 0;
  for (const part of graphemes.segment(sentence)) {
    const next = part.index + part.segment.length;
    if (next === sentence.length && count < 28 && next <= 120) return sentence;
    if (count === 27 || next >= 120) break;
    end = next;
    count++;
  }
  const clipped = sentence.slice(0, end);
  const prefix = /[\w./\\@#-]/.test(sentence[end]) ? clipped.replace(/[\w./\\@#-]+$/, "") : clipped;
  return ((prefix.trimEnd() || clipped).replace(/[，、,：:；;]+$/, "").trimEnd() || clipped) + "…";
}

export function automaticTitle(body: string, mentions: string[], roles: { id: string; name: string }[]): string | null {
  const text = body.trimStart();
  const names = roles.filter(role => mentions.includes(role.id)).map(role => labelFor(role, roles))
    .sort((a, b) => b.length - a.length);
  let remaining = text;
  while (remaining.startsWith("@")) {
    const index = names.findIndex(name => mentionPattern(name).exec(remaining)?.index === 0);
    if (index < 0) break;
    const rest = remaining.slice(names[index].length + 1).replace(/^[，。；！？、：,.!?;:]+/, "").trimStart();
    if (!rest || text.length - rest.length > maxPrefix) break;
    names.splice(index, 1);
    remaining = rest;
  }
  return headline(remaining) || null;
}

// Used only for redaction. Pre-upgrade titles used the first 28 UTF-16 units.
// Messages store member IDs, not the original labels. Consider possible label
// boundaries in the same bounded prefix even after members are renamed/deleted.
export function hiddenTitles(body: string, mentioned = false): Set<string> {
  const text = body.trimStart();
  const titles = new Set([text.split(/\r?\n/, 1)[0].trimEnd().slice(0, 28), headline(text)]);
  if (mentioned && text.startsWith("@")) {
    for (const match of text.slice(0, maxPrefix).matchAll(separators)) {
      const start = match.index! + match[0].length;
      if (text[start] && !/\s/.test(text[start])) titles.add(headline(text.slice(start)));
    }
  }
  titles.delete("");
  return titles;
}
