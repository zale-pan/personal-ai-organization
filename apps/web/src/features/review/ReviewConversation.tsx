import { useEffect, useState } from "react";
import type { ReviewSnapshot } from "../../../../../packages/contracts/review.ts";
import type { TimelineMessage } from "../../components/ChatTimeline.tsx";
import { reviewMessageText } from "../../components/reviewMessage.ts";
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

export function ReviewConversation({ context, binding, review, fetchJson }: {
  context: ReviewContext; binding: WorkspaceBinding; review: ReviewSnapshot; fetchJson: ReadMessage;
}) {
  const { projectId } = binding;
  const matches = (item: { id: string; projectId: string; candidateId: string }) =>
    item.id === review.id && item.projectId === projectId && item.candidateId === review.candidateId;
  const direct = review.kind === "direct" ? context.directBuilds?.find(matches) : undefined;
  const round = review.kind !== "round" ? undefined : context.rounds?.find(matches);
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
  const messages = [source, reply, ...updates].filter((m): m is TimelineMessage => !!m?.body.trim());
  if (!messages.length) return null;
  const reviews = new Set(plan?.reviewResultMessageId ? [plan.reviewResultMessageId] : []);
  return <section aria-label="相关对话" className="rv-conversation">
    <h3>相关对话</h3>
    {messages.map(message => {
      const author = /^(user|owner)$/i.test(message.author) ? "我"
        : context.roles?.find(role => role.id === message.roleId)?.name ?? message.author;
      const body = reviewMessageText(message, reviews, sessions);
      return <div key={message.id}>
        <strong>{author}</strong>
        {body.length > 180 ? <details><summary><span>{body.slice(0, 180)}…</span>
          <span>收起正文</span></summary><p>{body}</p></details>
          : <p>{body}</p>}
      </div>;
    })}
  </section>;
}
