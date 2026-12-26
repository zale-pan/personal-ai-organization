import type { Message, Role, State } from "../types.ts";
import { isHandoffText } from "../../../../packages/contracts/handoff.ts";

export type HandoffSource = { id: string; speaker: string; body: string; at?: string };
export type HandoffSources = { rows: HandoffSource[]; recent: string[]; anchor?: string; history: boolean };

function row(message: Message, roles: Role[]): HandoffSource {
  const speaker = /^(user|owner)$/i.test(message.author)
    ? "我" : roles.find(role => role.id === message.roleId)?.name ?? message.author;
  return { id: message.id, speaker, body: message.body, at: message.createdAt };
}

export function handoffDigest(rows: HandoffSource[]) {
  return {
    sourceMessageIds: rows.map(r => r.id),
    content: rows.length === 1 ? rows[0].body : rows.map(r => "【" + r.speaker + "】\n" + r.body).join("\n\n"),
  };
}

export function taskDigest(messages: Message[], roles: Role[]) {
  return handoffDigest(messages.filter(m => isHandoffText(m.author, m.body)).slice(-6).map(m => row(m, roles)));
}

export type HandoffHit = { scope: string; top: number; id: string };

// Closing search removes the highlight and grows the reading area. Preserve
// only the hit ID and scroll offset, never the excerpt or a DOM reference.
export function captureHandoffHit(scope: string): HandoffHit | undefined {
  const viewport = document.querySelector<HTMLElement>(".messages.stream-scroll");
  const id = viewport?.querySelector<HTMLElement>('.at-found[data-entry-id^="msg:"]')?.dataset.entryId?.slice(4);
  if (viewport && id) return { scope, id, top: viewport.scrollTop };
}

function readingAnchor(hasNewer: boolean, hit?: HandoffHit) {
  const viewport = document.querySelector<HTMLElement>(".messages.stream-scroll");
  if (!viewport) return { history: hasNewer };
  const distance = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
  const target = viewport.querySelector<HTMLElement>('.at-found[data-entry-id^="msg:"]') ??
    (hit && Math.abs(viewport.scrollTop - Math.min(hit.top, viewport.scrollHeight - viewport.clientHeight)) <= 12
      ? viewport.querySelector<HTMLElement>('[data-entry-id="msg:' + CSS.escape(hit.id) + '"]') : undefined);
  if (target) {
    const rect = target.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    if (rect.bottom > box.top && rect.top < box.bottom) {
      return { history: true, anchor: target.dataset.entryId?.slice(4) };
    }
  }
  // Scrolling through history alone does not identify which row the owner wants.
  return { history: hasNewer || distance > 12 };
}

export function startPublicHandoff(state: State, conversationId: string, loaded: Message[], hasNewer: boolean, hit?: HandoffHit) {
  const context = readingAnchor(hasNewer, hit);
  const taskMessages = new Set(Object.keys(state.graph?.messageBindings ?? {}));
  for (const id of state.graph?.ambiguousReplyIds ?? []) taskMessages.add(id);
  // A source can be shared by several plans and therefore lack a unique task.
  for (const plan of state.collaboration?.plans ?? []) {
    if (plan.sourceMessageId) taskMessages.add(plan.sourceMessageId);
    if (plan.reviewResultMessageId) taskMessages.add(plan.reviewResultMessageId);
  }
  const eligible = (m: Message) => (m.conversationId ?? "default") === conversationId && !m.audience?.length &&
    !taskMessages.has(m.id) && isHandoffText(m.author, m.body);
  const latest = (state.messages ?? []).filter(eligible).slice(-6);
  // Use the page cursor's (created_at, id) ordering, not checkbox click order.
  const messages = new Map([...loaded.filter(eligible), ...latest].map(m => [m.id, m]));
  const rows = [...messages.values()].sort((a, b) => {
    if (a.createdAt === b.createdAt) return a.id < b.id ? -1 : a.id === b.id ? 0 : 1;
    return (a.createdAt ?? "") < (b.createdAt ?? "") ? -1 : 1;
  }).map(m => row(m, state.roles ?? []));
  const recent = latest.map(m => m.id);
  const sources: HandoffSources = { rows, recent, ...context };
  const selected = rows.filter(r => context.history ? r.id === context.anchor : recent.includes(r.id));
  return { ...handoffDigest(selected), sources };
}
