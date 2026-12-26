export interface Question {
  id: string;
  label: string;
  private: boolean;
}

// Shared between a page already open in the chat and older rows read from
// SQLite. Keep the owner's request, not the quoted message it responds to.
export function questionText(body: string): string {
  const text = body.trim();
  if (!text || /^\[方案评审\] .* \(v\d+\)\r?\n/.test(text) || /^【来自「.*」的会话流转】/.test(text)) return "";
  return text.replace(/^(?:> [^\n]*\n)+\s*/, "") || text;
}

export function questionLabel(body: string): string {
  const request = questionText(body);
  const title = request.slice(0, 360).replace(/^#{1,6}\s+/, "").replace(/\s+/g, " ").trim();
  return Array.from(title).slice(0, 80).join("");
}
