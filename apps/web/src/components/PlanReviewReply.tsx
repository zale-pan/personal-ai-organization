import { useEffect, useState } from "react";
import { MessageBody } from "./MessageBody.tsx";
import { planReviewDetails } from "./reviewMessage.ts";
import "./PlanReviewReply.css";

// Only the existing parser supplies a verdict. Headings are used to extract a
// quote for display, never to decide whether a review is approved.
const heading = /^(?:方案)?(?:评审意见|审核意见|审查意见|审核结论|评审结论|审查结论|结论|待确认事项|风险提示|review comments?|verdict)(?:\s*[:：]\s*|$)/iu;
const concern = /[?？]|风险|隐患|泄露|越权|越界|缺[少失陷]|漏洞|遗漏|问题|待确认|请(?:先)?确认|需要确认|仍需|阻塞|阻断|警告|不一致|不能|不可|不建议|不通过|建议(?:先|补充|修改)|失败|但是|然而|\b(?:risk|issue|warn(?:ing)?|block(?:er|ed)?|concern|missing|however|unless|must|unsafe|caution)\b/iu;
const clear = /(?:没有|未发现|不存在|未见|无需|无)(?:(?:缺失条件|越界风险|风险|待确认问题|问题|阻塞项|阻塞问题|待确认事项|确认事项|需确认事项)(?:[、和及或]|以及)?)+/gu;

export function reviewExcerpt(content: string) {
  const lines = content.split(/\r?\n/).map(line =>
    line.trim().replace(/^(?:#{1,6}|[-*+]|\d+\.)\s+/, "").replace(/\*\*|__|\x60/g, "").trim()
  ).filter(Boolean);
  const warning = lines.find(line => concern.test(line.replace(clear, "")));
  if (content.length < 240 && (content.length < 145 || lines.length < 5)) return { text: "", expand: !!warning };
  const index = lines.findIndex(line => heading.test(line));
  const opinion = index < 0 ? "" : lines[index].replace(heading, "").trim() || lines[index+1] || "";
  const excerpt = (warning || opinion || lines.at(-1) || "")
    .replace(/^(?:建议批准(?:方案)?|同意通过)[。；，：]\s*/, "").trim();
  if (!excerpt) return { text: "", expand: true };
  const sentence = excerpt.match(/^[^。！？]+[。！？]/u)?.[0] ?? excerpt;
  const quote = Array.from(sentence);
  return { text: quote.length > 96 ? quote.slice(0, 96).join("") + "…" : sentence,
    expand: !!warning || !opinion || quote.length > 96 };
}

export function PlanReviewReply({ raw, canQuote }: { raw: string; canQuote: boolean }) {
  const review = planReviewDetails(raw);
  const excerpt = reviewExcerpt(review.content);
  const [open, setOpen] = useState(() => !review.approved || excerpt.expand);
  useEffect(() => {
    if (!review.approved || excerpt.expand) setOpen(true);
  }, [raw, review.approved, excerpt.expand]);
  if (!excerpt.text) return <MessageBody body={review.text} outline />;
  const verdict = review.approved ? "建议批准" : review.blocked ? "请先确认" : "待核对";
  return <details className="timeline-plan-review" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span className="plan-reply-verdict">方案审核 · {verdict}</span>
      <span className="plan-reply-expand">{open ? "收起全文" : "展开全文"}</span>
      {!open && <span className="plan-reply-quote">{excerpt.text}</span>}
    </summary>
    <div data-can-quote={canQuote || undefined}>
      <MessageBody body={review.content} />
    </div>
  </details>;
}
