import type { ServerResponse } from "node:http";
import { CollaborationStore } from "../../../packages/collaboration/collaboration-store.ts";
import { CollaborationError } from "../../../packages/collaboration/contracts.ts";
import { buildProjection } from "../../../packages/graph/projection.ts";
import type { WorkspaceStore } from "../../../packages/workspace/project-store.ts";
import { json, type WorkspaceBinding } from "../http-utils.ts";

function parameter(url: URL, key: string): string | undefined {
  const values = url.searchParams.getAll(key);
  if (!values.length) return undefined;
  if (values.length !== 1 || !values[0].trim() || values[0].includes("\0")) {
    throw new CollaborationError("invalid_input", "invalid " + key);
  }
  return values[0];
}

export function messageLimit(url: URL): number {
  const raw = parameter(url, "limit");
  if (raw === undefined) return 50;
  if (!/^[1-9]\d{0,3}$/.test(raw) || Number(raw) > 1000) {
    throw new CollaborationError("invalid_input", "limit must be between 1 and 1000");
  }
  return Number(raw);
}

export function readProjectMessages(
  store: WorkspaceStore, roleId: string | undefined, url: URL,
  response: ServerResponse, workspaceBinding: WorkspaceBinding | null,
): void {
  const query = parameter(url, "q")?.trim();
  if (!query || query.length > 256) throw new CollaborationError("invalid_input", "invalid search text");
  const result = store.searchProjectMessages(query, roleId, parameter(url, "before"));
  json(response, 200, { workspaceBinding, viewerRoleId: roleId ?? "owner", ...result });
}

// Match the handoff dialog's binding rule even if the source message is far
// outside the loaded window. Never reconstruct associations from titles.
function taskMessageIds(store: WorkspaceStore, taskId: string, viewerRoleId?: string): string[] {
  const graph = buildProjection(store, { viewerRoleId });
  const ids = Object.entries(graph.messageBindings)
    .filter(([, binding]) => binding.taskId === taskId)
    .map(([id]) => id);
  for (const plan of new CollaborationStore(store).listPlans(viewerRoleId)) {
    if (plan.taskId === taskId && plan.sourceMessageId) ids.push(plan.sourceMessageId);
  }
  return ids;
}

export function readTimeline(
  store: WorkspaceStore, conversationId: string, roleId: string | undefined, url: URL,
  response: ServerResponse, workspaceBinding: WorkspaceBinding | null,
): void {
  const limit = messageLimit(url);
  const before = parameter(url, "before");
  const after = parameter(url, "after");
  const around = parameter(url, "around");
  const query = parameter(url, "q");
  const question = parameter(url, "question")?.trim();
  const outline = parameter(url, "outline");
  const taskId = parameter(url, "taskId");
  const seen = parameter(url, "seen");
  if ([before, after, around, query, seen].filter(Boolean).length > 1 || (taskId && (query || seen)) ||
      (question && (!outline || question.length > 256 || url.searchParams.has("limit")))) {
    throw new CollaborationError("invalid_input", "incompatible timeline filters");
  }
  if (!store.getConversation(conversationId)) {
    json(response, 404, { error: "conversation not found" });
    return;
  }
  if (outline) {
    if (outline !== "1" || (!before && !question) || taskId || after || around || query || seen) {
      throw new CollaborationError("invalid_input", "invalid outline filters");
    }
    const result = store.earlierQuestions(conversationId, before, roleId, question);
    if (!result) json(response, 404, { error: "message not found" });
    else json(response, 200, { workspaceBinding, conversationId, viewerRoleId: roleId ?? "owner", ...result });
    return;
  }
  if (seen !== undefined) {
    if (!/^(0|[1-9]\d{0,9})$/.test(seen)) throw new CollaborationError("invalid_input", "invalid seen count");
    const messageId = store.firstUnreadMessageId(conversationId, Number(seen), roleId);
    json(response, 200, { workspaceBinding, conversationId, viewerRoleId: roleId ?? "owner", messageId });
    return;
  }
  if (query) {
    const messageIds = store.searchMessageIds(conversationId, query.trim(), roleId);
    json(response, 200, { workspaceBinding, conversationId, messageIds });
    return;
  }
  const result = store.listMessagePage({
    conversationId, roleId, limit, before, after, around,
    messageIds: taskId ? taskMessageIds(store, taskId, roleId) : undefined,
  });
  if (!result) {
    json(response, 404, { error: "message not found" });
    return;
  }
  json(response, 200, { workspaceBinding, conversationId, ...result });
}
