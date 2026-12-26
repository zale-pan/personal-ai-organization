import { useEffect, useState, type ReactNode } from "react";
import { roleToneClass } from "../../role-tone.ts";
import type { ReviewSnapshot } from "../../../../../packages/contracts/review.ts";
import type { TimelineMessage } from "../../components/ChatTimeline.tsx";
import { MessageBody } from "../../components/MessageBody.tsx";
import { reviewMessageText } from "../../components/reviewMessage.ts";
import { verificationAttempts } from "../../components/roundProgress.ts";
import type { State, WorkspaceBinding } from "../../types.ts";
import type { ReviewPageProps } from "./ReviewPage.tsx";

export interface ReviewContext {
  id: string;
  sourceId?: string;
  messages: readonly TimelineMessage[];
  roles: State["roles"];
  directBuilds: State["directBuilds"];
  plans: NonNullable<State["collaboration"]>["plans"] | undefined;
  rounds: State["developmentRounds"];
}

type ReadMessage = ReviewPageProps["fetchJson"];
type SourcePage = { workspaceBinding: WorkspaceBinding; conversationId: string; messages: TimelineMessage[] };

// Read at most the source and its reply. Do not move the active chat's reading
// window, and never display nearby messages if a source has become unavailable.
function useLinkedMessage(conversationId: string, id: string | null | undefined, local: TimelineMessage | undefined,
  binding: WorkspaceBinding, fetchJson: ReadMessage) {
  const { projectId, epoch, instanceId, workspaceMode, root } = binding;
  const key = JSON.stringify([conversationId, id, projectId, epoch, instanceId, workspaceMode, root]);
  const [result, setResult] = useState<{ key: string; message?: TimelineMessage }>();
  useEffect(() => {
    if (!id || local) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ around: id, limit: "1" });
    fetchJson<SourcePage>("/api/conversations/" + encodeURIComponent(conversationId) + "/messages?" + query, controller.signal)
      .then(page => {
        const actual = page.workspaceBinding;
        if (controller.signal.aborted) return;
        const valid = actual && actual.instanceId === instanceId && actual.epoch === epoch && actual.root === root &&
          actual.projectId === projectId && actual.workspaceMode === workspaceMode && page.conversationId === conversationId;
        const message = valid ? page.messages.find(m => m.id === id && (m.conversationId ?? "default") === conversationId) : undefined;
        setResult({ key, message });
      }).catch(() => { if (!controller.signal.aborted) setResult({ key }); });
    return () => controller.abort();
  }, [conversationId, epoch, fetchJson, id, instanceId, key, local, projectId, root, workspaceMode]);
  return local ?? (result?.key === key ? result.message : undefined);
}

function ConversationEntry({ label, body }: { label: ReactNode; body: string }) {
  const [expanded, setExpanded] = useState(false);
  if (body.length <= 90 && body.split("\n").length <= 3) {
    return <div><strong className="rv-author">{label}</strong><MessageBody body={body} /></div>;
  }
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{label}</summary>
    {expanded && <MessageBody body={body} />}
  </details>;
}

export function reviewSource(context: ReviewContext | undefined, projectId: string, review: ReviewSnapshot) {
  const matches = (item: { id: string; projectId: string; candidateId: string }) =>
    item.id === review.id && item.projectId === projectId && item.candidateId === review.candidateId;
  const direct = review.kind === "direct" ? context?.directBuilds?.find(matches) : undefined;
  const round = review.kind !== "round" ? undefined : context?.rounds?.find(matches);
  return { direct, round };
}

export function ReviewConversation({ context, binding, review, fetchJson }: {
  context: ReviewContext; binding: WorkspaceBinding; review: ReviewSnapshot; fetchJson: ReadMessage;
}) {
  const { projectId } = binding;
  const { direct, round } = reviewSource(context, projectId, review);
  const plan = !round ? undefined : context.plans?.find(item => item.projectId === projectId &&
    item.planId === round.planId && item.version === round.planVersion);
  const conversationId = review.conversationId ?? direct?.conversationId ?? context.sourceId ?? context.id;
  const local = conversationId !== context.id ? [] :
    context.messages.filter(message => (message.conversationId ?? "default") === conversationId);
  const sourceId = review.sourceMessageId ?? direct?.messageId ?? plan?.sourceMessageId;
  const replyId = direct?.summaryMessageId ?? plan?.reviewResultMessageId;
  const source = useLinkedMessage(conversationId, sourceId, local.find(m => m.id === sourceId), binding, fetchJson);
  const reply = useLinkedMessage(conversationId, replyId, local.find(m => m.id === replyId), binding, fetchJson);
  const sessions = new Set(round?.reviewSessionId ? [round.reviewSessionId] : []);
  const updates = local.filter(message => {
    if (message.id === sourceId || message.id === replyId) return false;
    const session = message.source?.sessionId;
    return session && (sessions.has(session) || session === round?.implementationSessionId);
  });
  const final = updates.find(m => m.id === round?.reviewResultMessageId);
  const messages = [final, source, reply, ...updates.filter(m => m !== final)].filter((m): m is TimelineMessage => !!m?.body.trim());
  if (!messages.length) return null;
  const reviews = new Set(plan?.reviewResultMessageId ? [plan.reviewResultMessageId] : []);
  const verificationReplies = new Set(round?.reviewResultMessageId ? [round.reviewResultMessageId] : []);
  const attempts = verificationAttempts(context.rounds ?? []);
  return <section aria-label="相关对话" className="rv-conversation">
    <h3>相关对话</h3>
    {messages.map(message => {
      const roles = context.roles ?? [];
      const role = roles.find(member => member.id === message.roleId);
      const author = /^(user|owner)$/i.test(message.author) ? "我" : role
        ? <span className={`role-identity ${roleToneClass(role.id, roles)}`}>{role.name}</span> : message.author;
      const body = reviewMessageText(message, reviews, verificationReplies, attempts.get(message.id));
      const kind = message === source ? "原始需求" : message === final ? "验收答复" :
        message === reply ? direct ? "修改说明" : "方案审核" :
        message.source?.sessionId === round?.reviewSessionId ? "审核过程" : "实施记录";
      return <ConversationEntry key={message.id} label={<>{kind} · {author}</>} body={body} />;
    })}
  </section>;
}
