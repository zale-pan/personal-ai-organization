import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConversationMode } from "../../../packages/workspace/project-store.ts";
import {
  bindingsEqual,
  checkOriginAndHost,
  decodePathParam,
  json,
  parseWorkspaceViewer,
  readJson,
  type ServerOptions,
  type WorkspaceBinding,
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

export async function handleConversationMutation(
  host: WorkspaceHost,
  request: IncomingMessage,
  url: URL,
  options: ServerOptions,
  response: ServerResponse,
  trustedOrigins: ReadonlySet<string>,
  getWorkspaceBinding: (host: WorkspaceHost) => WorkspaceBinding | null,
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
  const store = host.store;
  const expected = getWorkspaceBinding(host);
  const data = await readJson(request);
  // Older clients omit the binding, including DELETE with no body. They
  // must still address the same open workspace throughout the entire read.
  if (host.store !== store || !bindingsEqual(getWorkspaceBinding(host), expected) ||
      ("workspaceBinding" in data && !bindingsEqual(expected, data.workspaceBinding))) {
    json(response, 409, { error: "bound workspace has changed", code: "WORKSPACE_CHANGED" });
    return true;
  }
  if (request.method === "DELETE") {
    json(response, 200, store.deleteConversation(conversationId));
    return true;
  }
  const patch: { title?: string; mode?: ConversationMode } = {};
  if ("title" in data && data.title !== undefined) {
    patch.title = data.title as string;
  }
  if ("mode" in data && data.mode !== undefined) {
    patch.mode = data.mode as ConversationMode;
  }
  const conversation = store.updateConversation(conversationId, patch);
  json(response, 200, { conversation });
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
