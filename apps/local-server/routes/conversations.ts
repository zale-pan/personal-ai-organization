import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConversationMode } from "../../../packages/workspace/project-store.ts";
import {
  checkOriginAndHost,
  decodePathParam,
  json,
  parseWorkspaceViewer,
  readJson,
  type ServerOptions,
  type WorkspaceHost,
} from "../http-utils.ts";

export async function handleConversationsGet(
  host: WorkspaceHost,
  request: IncomingMessage,
  url: URL,
  options: ServerOptions,
  response: ServerResponse,
  trustedOrigins: ReadonlySet<string>,
): Promise<boolean> {
  if (url.pathname !== "/api/conversations") return false;
  if (!checkOriginAndHost(request, options, response, trustedOrigins)) {
    return true;
  }
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  const roleId = parseWorkspaceViewer(host, url);
  json(response, 200, { conversations: host.store.listConversations(roleId) });
  return true;
}

export async function handleConversationsPatch(
  host: WorkspaceHost,
  request: IncomingMessage,
  url: URL,
  options: ServerOptions,
  response: ServerResponse,
  trustedOrigins: ReadonlySet<string>,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/conversations\/([^/]+)$/);
  if (!match) return false;
  if (!checkOriginAndHost(request, options, response, trustedOrigins)) {
    return true;
  }
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }
  const conversationId = decodePathParam(match[1], "conversationId");
  const data = await readJson(request);
  const patch: { title?: string; mode?: ConversationMode } = {};
  if ("title" in data && data.title !== undefined) {
    patch.title = data.title as string;
  }
  if ("mode" in data && data.mode !== undefined) {
    patch.mode = data.mode as ConversationMode;
  }
  const conversation = host.store.updateConversation(conversationId, patch);
  json(response, 200, { conversation });
  return true;
}

export async function handleConversationsDelete(
  host: WorkspaceHost,
  request: IncomingMessage,
  url: URL,
  options: ServerOptions,
  response: ServerResponse,
  trustedOrigins: ReadonlySet<string>,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/conversations\/([^/]+)$/);
  if (!match) return false;
  if (!checkOriginAndHost(request, options, response, trustedOrigins)) {
    return true;
  }
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }
  const conversationId = decodePathParam(match[1], "conversationId");
  const result = host.store.deleteConversation(conversationId);
  json(response, 200, result);
  return true;
}

export async function handleConversationsPost(
  host: WorkspaceHost,
  request: IncomingMessage,
  pathname: string,
  data: Record<string, unknown>,
  options: ServerOptions,
  response: ServerResponse,
  trustedOrigins: ReadonlySet<string>,
): Promise<boolean> {
  const isCreate = pathname === "/api/conversations";
  const handoffMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/handoff$/);
  if (!isCreate && !handoffMatch) return false;

  if (!checkOriginAndHost(request, options, response, trustedOrigins)) {
    return true;
  }
  if (!host.store) {
    json(response, 409, { error: "bind a workspace first", code: "UNBOUND_WORKSPACE" });
    return true;
  }
  if (host.store.workspaceMode === "restored-read-only") {
    json(response, 403, { error: "workspace is restored read-only", code: "READ_ONLY_RESTORE" });
    return true;
  }

  if (isCreate) {
    const conversation = host.store.createConversation({
      title: data.title as string | undefined,
      mode: data.mode as ConversationMode | undefined,
      sourceConversationId:
        typeof data.sourceConversationId === "string" || data.sourceConversationId === null
          ? data.sourceConversationId
          : undefined,
    });
    json(response, 201, { conversation });
    return true;
  }

  const fromConversationId = decodePathParam(handoffMatch![1], "conversationId");
  const result = host.store.handoffConversation({
    requestId: data.requestId as string | undefined,
    fromConversationId,
    taskId: data.taskId as string | undefined,
    toConversationId:
      typeof data.toConversationId === "string" || data.toConversationId === null
        ? data.toConversationId
        : undefined,
    targetTitle: typeof data.targetTitle === "string" ? data.targetTitle : undefined,
    mode: data.mode === undefined || data.mode === null ? undefined : (data.mode as ConversationMode),
    content: typeof data.content === "string" ? data.content : "",
    sourceMessageIds: data.sourceMessageIds as string[] | undefined,
    publicSelection: data.publicSelection as boolean | undefined,
  });
  json(response, 201, result);
  return true;
}
