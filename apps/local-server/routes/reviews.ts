import type { ServerResponse } from "node:http";
import { validateAllowedJsonBody } from "../../../packages/collaboration/collaboration-store.ts";
import { CollaborationError, requireNonEmptyString } from "../../../packages/collaboration/contracts.ts";
import type { DevelopmentLoopController } from "../../../packages/collaboration/development-loop.ts";
import { readReview, saveFeedback } from "../../../packages/collaboration/review-workflow.ts";
import { selectDirectBuildRole } from "../../../packages/collaboration/direct-build.ts";
import { conversationTaskLinks } from "../../../packages/graph/conversation-links.ts";
import { previewExecution } from "../../../packages/execution/execution-preview.ts";
import { discussionGroupIssue } from "../../../packages/contracts/review.ts";
import { bindingsEqual, decodePathParam, json, type WorkspaceBinding, type WorkspaceHost } from "../http-utils.ts";
import { hostCapabilities } from "./backends.ts";

export function requireReviewOwner(url: URL, viewer: unknown) {
  if (viewer !== "owner" || url.searchParams.has("roleId") ||
      url.searchParams.getAll("viewerRoleId").some(v => v !== "owner")) {
    throw new CollaborationError("forbidden", "请切换到项目拥有者视角进行审查");
  }
}

export async function reviewGet(loop: DevelopmentLoopController, url: URL, response: ServerResponse) {
  const match = url.pathname.match(/^\/api\/reviews\/(round|direct)\/([^/]+)$/);
  if (!match) throw new CollaborationError("not_found", "未找到指定的审查记录");
  requireReviewOwner(url, url.searchParams.get("viewerRoleId"));
  const { snapshot } = await readReview(loop, match[1] === "round" ? "round" : "direct", decodePathParam(match[2], "id"));
  json(response, 200, snapshot);
}

export async function reviewPost(host: WorkspaceHost, loop: DevelopmentLoopController, url: URL,
    data: Record<string, unknown>, binding: WorkspaceBinding | null, response: ServerResponse) {
  requireReviewOwner(url, data.viewerRoleId);
  if (!bindingsEqual(binding, data.workspaceBinding)) {
    json(response, 409, { error: "项目已切换，请刷新后重试", code: "WORKSPACE_CHANGED" });
    return;
  }
  loop.store.assertWritable("review");
  if (url.pathname === "/api/execution/preview") {
    const direct = data.phase === "direct";
    const body = validateAllowedJsonBody(data,
      ["workspaceBinding", "viewerRoleId", "roleId", "phase", "configVersion",
        ...(direct ? ["workTaskId", "conversationId"] : data.phase === "discussion" ? ["mentions"] : [])], "执行预检");
    const roleId = direct && body.roleId === undefined ? null : requireNonEmptyString(body.roleId, "成员标识");
    const role = direct
      ? selectDirectBuildRole(loop.store.listRoles(), roleId ? [roleId] : [])
      : loop.store.getRole(roleId!);
    if (!role) throw new CollaborationError("not_found", roleId ? "未找到指定成员，请重新选择" : "请先添加一位实施成员");
    const preview = previewExecution(role, body.phase, body.configVersion, hostCapabilities(host));
    if (body.phase === "discussion" && body.mentions !== undefined) {
      if (!Array.isArray(body.mentions) || body.mentions.length > 2) {
        throw new CollaborationError("invalid_input", "每条消息最多提及 2 位成员");
      }
      const group = new Set([role.id, ...body.mentions.map(id => requireNonEmptyString(id, "成员标识"))]);
      if (group.size > 2) throw new CollaborationError("invalid_input", "每条消息最多提及 2 位成员");
      const issue = discussionGroupIssue([...group].map(id => {
        const member = loop.store.getRole(id);
        if (!member) throw new CollaborationError("not_found", "未找到指定成员，请重新选择");
        return member.backend;
      }));
      if (issue) return json(response, 200, { ...preview, access: "none", available: false, reason: issue });
    }
    if (direct && body.workTaskId !== undefined) {
      const task = requireNonEmptyString(body.workTaskId, "任务标识");
      const conversation = requireNonEmptyString(body.conversationId, "对话标识");
      if (!conversationTaskLinks(loop.store, role.id).some(link => link.conversationId === conversation && link.taskId === task)) {
        preview.access = "none";
        preview.available = false;
        preview.reason = "该成员无法查看当前任务，请更换成员或切换到普通对话";
      }
    }
    json(response, 200, preview);
    return;
  }
  const match = url.pathname.match(/^\/api\/reviews\/(round|direct)\/([^/]+)\/feedback$/);
  if (!match) throw new CollaborationError("not_found", "未找到指定的审查记录");
  const body = validateAllowedJsonBody(data,
    ["workspaceBinding", "viewerRoleId", "requestId", "digest", "comments"], "保存批注");
  const feedback = await saveFeedback(loop, match[1] === "round" ? "round" : "direct", decodePathParam(match[2], "id"), body);
  json(response, 200, feedback);
}
