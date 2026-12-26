import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationHandoffItem, ConversationItem } from "../types.ts";
import type { TimelinePaging } from "../workspace/useTimelineWindow.ts";
import "./HandoffNavigation.css";

export interface HandoffLinks {
  projectId: string;
  conversations: ConversationItem[];
  handoffs?: ConversationHandoffItem[];
  select: (id: string) => void;
  failed?: boolean;
}

// Store only IDs. Look up the relation, title and visibility again after every
// switch, including when returning to a handoff outside the most recent page.
type Visit = {
  scope: string;
  id: string;
  source: string;
  target: string;
  message: string;
  index: number;
  returning: boolean;
};

export function useHandoffNavigation(
  links: HandoffLinks | undefined, scope: string, conversation: string | null,
  switching: boolean, visible: boolean, paging?: TimelinePaging,
) {
  const [visit, setVisit] = useState<Visit>();
  const titles = useMemo(() => new Map(links?.conversations.filter(c =>
    c.projectId === links.projectId && !c.archivedAt).map(c => [c.id, c.title || "未命名对话"])),
    [links?.conversations, links?.projectId]);
  const incoming = useMemo(() => new Map(links?.handoffs?.filter(h =>
    h.projectId === links.projectId && h.toConversationId === conversation && h.targetMessageId)
    .map(h => [h.targetMessageId!, h])), [links?.handoffs, links?.projectId, conversation]);
  const expected = visit?.returning ? visit.target : visit?.source;
  // When the requested thread disappears between the click and the response,
  // /state falls back to another conversation. Explain the missing destination
  // without ever seeking in that fallback conversation.
  const missing = !switching && !!expected && !titles.has(expected);
  const active = visit && visit.scope === scope && visible && (expected === conversation || missing) ? visit : undefined;
  useLayoutEffect(() => {
    if (visit && !active) setVisit(undefined);
  }, [visit, active]);

  const current = active && links?.handoffs?.find(h => h.projectId === links.projectId && h.id === active.id &&
    h.targetMessageId === active.message && h.fromConversationId === active.source && h.toConversationId === active.target);
  function origin(handoff: ConversationHandoffItem) {
    const title = titles.get(handoff.fromConversationId);
    const count = handoff.sourceMessageIds.length;
    if (!title) return <span className="msg-handoff-tag">会话流转 · 来源不可用</span>;
    return <button type="button" className="msg-handoff-tag handoff-origin"
      title={(count ? "定位原文" : "打开来源对话") + " · " + title}
      onClick={() => {
        setVisit({ scope, id: handoff.id, source: handoff.fromConversationId, target: handoff.toConversationId,
          message: handoff.targetMessageId!, index: 0, returning: false });
        links?.select(handoff.fromConversationId);
      }}>
      <span className="msg-handoff-dot" aria-hidden="true" />
      <span>会话流转 · 来自「{title}」</span>
      {count > 1 && <span>{count} 条</span>}
      <span aria-hidden="true">↗</span>
    </button>;
  }

  const target = active && titles.get(active.target);
  const canLocate = active && expected === conversation && current && target &&
    (active.returning || titles.has(active.source));
  const messageId = canLocate ? active.returning ? active.message : current.sourceMessageIds[active.index] : undefined;
  return {
    incoming, origin,
    seeking: !!active && !!messageId,
    trail: active && links && (!switching || links.failed) && <HandoffTrail
      key={JSON.stringify([scope, active.id, active.index, active.returning, messageId])}
      paging={paging} messageId={messageId} visit={active}
      unavailable={!canLocate || switching}
      target={target} total={canLocate ? current.sourceMessageIds.length : 0}
      step={index => setVisit({ ...active, index })}
      close={() => setVisit(undefined)}
      back={() => {
        setVisit({ ...active, returning: true });
        links.select(active.target);
      }} />,
  };
}

function HandoffTrail({ visit, messageId, unavailable, target, total, paging, close, step, back }: {
  visit: Visit; messageId?: string; unavailable: boolean; target?: string; total: number; paging?: TimelinePaging;
  close: () => void; step: (index: number) => void; back: () => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const [resolved, setResolved] = useState(false);
  const [missing, setMissing] = useState(false);
  const find = () => rail.current?.closest(".proofing-stage-col")?.querySelector<HTMLElement>(
    '[data-entry-id="msg:' + CSS.escape(messageId ?? "") + '"]');
  // Each visit has a fresh key. Don't restart an around-page read on SSE
  // refreshes or on the busy state change caused by the read itself.
  useEffect(() => {
    if (unavailable || !messageId) return;
    const controller = new AbortController();
    if (find() || !paging) setResolved(true);
    else void paging.reveal(messageId, controller.signal).then(() => {
      if (!controller.signal.aborted) setResolved(true);
    });
    return () => controller.abort();
  }, [unavailable, messageId]);
  // Run after useReadingPosition has applied the incoming page's bookmark.
  useEffect(() => {
    if (unavailable || !resolved) return;
    const node = find();
    if (!node) { setMissing(true); return; }
    const focus = node.querySelector<HTMLElement>(".handoff-origin") ?? node;
    if (focus === node) node.tabIndex = -1;
    focus.focus({ preventScroll: true });
    node.scrollIntoView({ block: "center" });
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      node.animate([{ backgroundColor: "var(--bg-pane-active)" }, { backgroundColor: "transparent" }], 1100);
    }
    if (visit.returning) close();
  }, [resolved, unavailable]);
  const notice = !target || (visit.returning && (unavailable || missing)) ? "流转消息已不可用"
    : unavailable || missing ? "无法查看这条原文" : !total ? "未指定原消息"
    : !resolved ? "正在定位…" : total > 1 ? "原文 " + (visit.index + 1) + " / " + total : "流转原文";
  return <div ref={rail} className="handoff-rail" role="group" aria-label="会话流转定位">
    {!visit.returning && target && <button type="button" onClick={back} title={"返回「" + target + "」"}>
      <span aria-hidden="true">← </span>返回流转消息
    </button>}
    <span role="status">{notice}</span>
    {!visit.returning && total > 1 && <>
      <button type="button" aria-label="上一条原文" disabled={!visit.index} onClick={() => step(visit.index - 1)}>↑</button>
      <button type="button" aria-label="下一条原文" disabled={visit.index + 1 >= total} onClick={() => step(visit.index + 1)}>↓</button>
    </>}
    <button type="button" onClick={close} aria-label="关闭流转定位">×</button>
  </div>;
}
