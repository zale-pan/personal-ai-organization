import type { WorkSummary } from "../../../../packages/graph/work-summary.ts";
import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";

// Render only replies linked to a review. Keep the original message and
// decision inputs untouched, including any markers quoted by the user.
export function planReviewDetails(raw: string) {
  // Markdown hard breaks add two ASCII spaces before a newline. Tolerate
  // trailing spaces/CR only in the displayed footer, never in authorization.
  const lines = raw.replace(/[\r\n]+$/, "").split(/\r?\n/);
  const footer = lines.slice(-2).map(line => line.replace(/[ \r]+$/, ""));
  const marker = /^\s*(?:USER CONFIRMATION:\s*(?:NONE|REQUIRED)|PLAN REVIEW (?:APPROVED|BLOCKED))\s*$/i;
  if (!lines.some(line => marker.test(line))) return { approved: false, blocked: false, content: raw, text: raw, verdict: "" };
  const content = lines.filter(line => !marker.test(line)).join("\n").trimEnd();
  const clear = !!content.trim() && !lines.slice(0, -2).some(line =>
    /USER CONFIRMATION:|PLAN REVIEW|REVIEW REJECTED/i.test(line));
  const approved = clear && footer[0] === "USER CONFIRMATION: NONE" && footer[1] === "PLAN REVIEW APPROVED";
  const blocked = footer[0] === "USER CONFIRMATION: REQUIRED" && footer[1] === "PLAN REVIEW BLOCKED";
  const verdict = approved ? "审核人建议批准方案。" : blocked ? "请先确认审核人提出的问题。" : "审核结论不明确，请核对审核意见。";
  return { approved, blocked, content, verdict, text: content ? verdict + "\n\n" + content : verdict };
}

export function planReviewText(raw: string) {
  return planReviewDetails(raw).text;
}

export function reviewMessageText(
  message: { id: string; author: string; body: string; source?: { sessionId?: string } | null },
  plans: ReadonlySet<string>, verificationReplies: ReadonlySet<string>,
  attempt?: number,
) {
  if (/^(owner|user)$/i.test(message.author)) return message.body;
  if (plans.has(message.id)) return planReviewText(message.body);
  if (verificationReplies.has(message.id)) {
    const body = message.body.trim();
    if (body === "REVIEW APPROVED") return attempt ? `第 ${attempt} 次验收通过。` : "这次修改已通过审核。";
    const reason = /^REVIEW REJECTED(?:\s*[:：]\s*([\s\S]*))?$/i.exec(body);
    if (reason) return (attempt ? `第 ${attempt} 次验收未通过。` : "这次修改未通过审核。") +
      (reason[1] ? "\n\n" + reason[1] : "");
  }
  return message.body;
}

export function reviewDecision(reason: string | null) {
  if (reason === "independent review explicitly rejected candidate (REVIEW REJECTED)") return "rejected";
  if (reason === "independent review did not produce an explicit REVIEW APPROVED decision") return "ambiguous";
}

export const reviewDecisionLabel = { rejected: "审核人拒绝了这次修改", ambiguous: "审核人未给出明确结论" };

// The original diagnostic is for the expandable round record only.
export function reviewFailureText(reason: string | null) {
  const decision = reviewDecision(reason);
  return decision === "rejected" ? "这次修改未通过审核。" : decision === "ambiguous" ? "审核人未给出明确结论。" : reason;
}

export function workProgressText(item: WorkSummary, round?: DevelopmentRoundSummary) {
  if (item.kind !== "round" || item.group === "queued" || item.supersededByPlanId) return item;
  const pending = item.group === "attention" && (item.label === "待修正" || item.label === "待核实");
  if (!pending) {
    // Keep history and conflict labels without copying a stored error into the summary.
    return { label: item.label, detail: /^方案 v\d+$/.test(item.detail) ? item.detail : "" };
  }
  if (!round || round.id !== item.id || round.state !== "failed") {
    return { label: "待核对", detail: "请先核对本轮运行记录。" };
  }
  if (round.checks?.some(check => check.exitCode !== 0)) {
    return { label: "自动化检查未通过", detail: "请查看检查记录。" };
  }
  const decision = round.reviewJobId && reviewDecision(round.failureReason);
  if (decision) return { label: reviewDecisionLabel[decision], detail: "请查看审核意见。" };
  return round.reviewJobId || round.reviewSessionId || round.submission
    ? { label: "独立验收未完成", detail: "请检查审核成员连接或运行记录。" }
    : { label: "实施未完成", detail: "请检查实施成员连接或运行记录。" };
}
