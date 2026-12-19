// Render only replies linked to a review. Keep the original message and
// decision inputs untouched, including any markers quoted by the user.
export function planReviewDetails(raw: string) {
  const lines = raw.trimEnd().split(/\r?\n/);
  const marker = /^\s*(?:USER CONFIRMATION:\s*(?:NONE|REQUIRED)|PLAN REVIEW (?:APPROVED|BLOCKED))\s*$/i;
  if (!lines.some(line => marker.test(line))) return { approved: false, content: raw, text: raw, verdict: "" };
  const content = lines.filter(line => !marker.test(line)).join("\n").trimEnd();
  const clear = !!content.trim() && !lines.slice(0, -2).some(line =>
    /USER CONFIRMATION:|PLAN REVIEW|REVIEW REJECTED/i.test(line));
  const approved = clear && lines.at(-2) === "USER CONFIRMATION: NONE" && lines.at(-1) === "PLAN REVIEW APPROVED";
  const blocked = lines.at(-2) === "USER CONFIRMATION: REQUIRED" && lines.at(-1) === "PLAN REVIEW BLOCKED";
  const verdict = approved ? "审核人建议批准方案。" : blocked ? "请先确认审核人提出的问题。" : "审核结论不明确，请核对审核意见。";
  return { approved, content, verdict, text: content ? verdict + "\n\n" + content : verdict };
}

export function planReviewText(raw: string) {
  return planReviewDetails(raw).text;
}

export function reviewMessageText(
  message: { id: string; author: string; body: string; source?: { sessionId?: string } | null },
  plans: ReadonlySet<string>, sessions: ReadonlySet<string>,
) {
  if (/^(owner|user)$/i.test(message.author)) return message.body;
  if (plans.has(message.id)) return planReviewText(message.body);
  if (message.source?.sessionId && sessions.has(message.source.sessionId)) {
    const body = message.body.trim();
    if (body === "REVIEW APPROVED") return "这次修改已通过审核。";
    const reason = /^REVIEW REJECTED(?:\s*[:：]\s*([\s\S]*))?$/i.exec(body);
    if (reason) return "这次修改未通过审核。" + (reason[1] ? "\n\n" + reason[1] : "");
  }
  return message.body;
}

export function reviewFailureText(reason: string | null) {
  if (reason === "independent review explicitly rejected candidate (REVIEW REJECTED)") return "这次修改未通过审核。";
  if (reason === "independent review did not produce an explicit REVIEW APPROVED decision") return "审核人未给出明确结论。";
  return reason;
}
