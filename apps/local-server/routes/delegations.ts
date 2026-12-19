import type { IncomingMessage, ServerResponse } from "node:http";
import { CollaborationError, normalizeStringArray } from "../../../packages/collaboration/contracts.ts";
import { validateAllowedJsonBody } from "../../../packages/collaboration/collaboration-store.ts";
import type { DelegationBackend } from "../../../packages/contracts/delegation.ts";
import { DelegationController } from "../delegation-controller.ts";
import type { WatchHooks } from "../watch-controller.ts";
import { authorized, bindingsEqual, json, readJson, type WorkspaceBinding, type WorkspaceHost } from "../http-utils.ts";

function backend(value: unknown): DelegationBackend {
  if (value !== "openai-api" && value !== "deepseek-api") throw new CollaborationError("invalid_input", "请指定模型接口");
  return value;
}

function assistant(data: Record<string, unknown>) {
  if (data.backendId === "codex-cli") {
    if (typeof data.model !== "string" || !data.model || data.model.length > 128 || data.model.trim() !== data.model) {
      throw new CollaborationError("invalid_input", "请先选择已探测的本机 Codex 模型");
    }
    return { backendId: data.backendId, model: data.model } as const;
  }
  if (data.model !== undefined) throw new CollaborationError("invalid_input", "请勿指定额外的模型");
  return { backendId: backend(data.backendId), model: undefined };
}

function value(input: unknown, max = 256): string {
  if (typeof input !== "string" || !input.trim() || input.includes("\0") || input.length > max) {
    throw new CollaborationError("invalid_input", "请检查托管请求中的文本和标识");
  }
  return input.trim();
}

function count(input: unknown, max: number): number {
  if (typeof input !== "number" || !Number.isInteger(input) || input < 1 || input > max) {
    throw new CollaborationError("invalid_input", "步骤数、时限或版本不正确");
  }
  return input;
}

export async function delegationRoute(
  host: WorkspaceHost, request: IncomingMessage, response: ServerResponse, url: URL, token: string,
  binding: () => WorkspaceBinding | null, hooks: WatchHooks, notify: () => void,
) {
  // Device pairing, Tailscale and extra browser origins cannot grant paid
  // calls or writes. Check the original owner token and the loopback listener.
  const origin = "http://127.0.0.1:" + request.socket.localPort;
  if (!authorized(request, token) || request.socket.localAddress !== "127.0.0.1" ||
      request.headers.host !== new URL(origin).host ||
      ((request.method !== "GET" || request.headers.origin) && request.headers.origin !== origin) ||
      url.searchParams.has("roleId") || url.searchParams.getAll("viewerRoleId").some(id => id !== "owner")) {
    throw new CollaborationError("forbidden", "仅本机项目拥有者可使用托管");
  }
  const data = request.method === "POST" ? await readJson(request) : null;
  const store = host.store;
  if (!store) throw new CollaborationError("conflict", "请先打开一个项目");
  if (host.hostLifecycle?.isStoppingOrStopped() || hooks.busy()) throw new CollaborationError("busy", "项目正在切换或维护");
  if (store.workspaceMode !== "read-write") throw new CollaborationError("read_only", "只读恢复副本不能托管");
  if (data) {
    if (data.viewerRoleId !== "owner") throw new CollaborationError("forbidden", "仅项目拥有者可以授权");
    if (!bindingsEqual(binding(), data.workspaceBinding)) {
      json(response, 409, { error: "项目已切换，请重新确认授权", code: "WORKSPACE_CHANGED" });
      return;
    }
  }
  if (!host.delegations || host.delegations.store !== store) {
    host.delegations = new DelegationController(host, notify, hooks);
  }
  const controller = host.delegations;
  if (url.pathname === "/api/delegations" && request.method === "GET") {
    json(response, 200, { workspaceBinding: binding(), ...controller.list() });
    return;
  }
  if (!data) throw new CollaborationError("invalid_input", "不支持该操作");
  const common = ["workspaceBinding", "viewerRoleId", "requestId"];
  const requestId = value(data.requestId);
  if (url.pathname === "/api/delegations/chat") {
    validateAllowedJsonBody(data, [...common, "backendId", "model", "messages"], "assistant chat");
    const { backendId, model } = assistant(data);
    if (!Array.isArray(data.messages) || data.messages.length < 1 || data.messages.length > 8) {
      throw new CollaborationError("invalid_input", "请发送最近 1 至 8 条助手对话");
    }
    const messages = data.messages.map(message => {
      if (!message || (message.role !== "user" && message.role !== "assistant")) {
        throw new CollaborationError("invalid_input", "无效的聊天角色");
      }
      validateAllowedJsonBody(message, ["role", "content"], "assistant turn");
      return { role: message.role, content: value(message.content, 2000) };
    });
    if (messages.at(-1)?.role !== "user" || messages.reduce((n, m) => n + Buffer.byteLength(m.content), 0) > 2200) {
      throw new CollaborationError("invalid_input", "请精简对话，最多 2200 字节并以用户输入结尾");
    }
    json(response, 200, await controller.chat(backendId, requestId, messages, model));
    return;
  }
  if (url.pathname === "/api/delegations/watch/plan") {
    validateAllowedJsonBody(data, [...common, "backendId", "model", "planId", "version", "fingerprint"], "watch plan");
    const { backendId, model } = assistant(data);
    const fingerprint = value(data.fingerprint, 64);
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new CollaborationError("invalid_input", "方案标识无效，请重新打开方案");
    json(response, 200, controller.watch.startPlan(backendId, requestId, {
      planId: value(data.planId), version: count(data.version, Number.MAX_SAFE_INTEGER), fingerprint,
    }, model));
    return;
  }
  const watch = /^\/api\/delegations\/watch\/(pause|resume|stop)$/.exec(url.pathname);
  if (watch) {
    validateAllowedJsonBody(data, [...common, "id", "expectedRevision"], "watch control");
    json(response, 200, controller.watch.control(watch[1] as "pause" | "resume" | "stop", value(data.id),
      count(data.expectedRevision, Number.MAX_SAFE_INTEGER), requestId));
    return;
  }
  if (hooks.otherWrites() && (url.pathname === "/api/delegations" || url.pathname.endsWith("/resume"))) {
    throw new CollaborationError("busy", "其他项目操作正在进行，请稍后再试");
  }
  if (url.pathname === "/api/delegations") {
    validateAllowedJsonBody(data, [...common, "confirmed", "goal", "paths", "backendId",
      "conversationId", "sourceMessageId", "maxSteps", "maxMinutes", "autoApply"], "delegation");
    if (data.confirmed !== true || (data.autoApply !== undefined && typeof data.autoApply !== "boolean")) {
      throw new CollaborationError("invalid_input", "请确认本次授权");
    }
    const result = controller.start({
      requestId, conversationId: value(data.conversationId), goal: value(data.goal, 400),
      paths: normalizeStringArray(data.paths, "paths", { allowEmpty: false, unique: true, maxItems: 6 }),
      backendId: backend(data.backendId), maxSteps: count(data.maxSteps, 3), maxMinutes: count(data.maxMinutes, 30),
      sourceMessageId: data.sourceMessageId === undefined ? undefined : value(data.sourceMessageId),
      autoApply: data.autoApply === true,
    });
    json(response, 202, result);
    return;
  }
  const match = /^\/api\/delegations\/([\da-f-]+)\/(pause|resume|cancel)$/.exec(url.pathname);
  if (!match) throw new CollaborationError("not_found", "找不到托管操作");
  validateAllowedJsonBody(data, [...common, "expectedRevision"], "delegation control");
  json(response, 200, controller.control(match[1], match[2] as "pause" | "resume" | "cancel",
    requestId, count(data.expectedRevision, Number.MAX_SAFE_INTEGER)));
}
