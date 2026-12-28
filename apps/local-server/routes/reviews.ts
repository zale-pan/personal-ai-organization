import type { ServerResponse } from "node:http";
import { validateAllowedJsonBody } from "../../../packages/collaboration/collaboration-store.ts";
import { CollaborationError, requireNonEmptyString, validateRelativeFilePath } from "../../../packages/collaboration/contracts.ts";
import type { DevelopmentLoopController } from "../../../packages/collaboration/development-loop.ts";
import { readReview, readReviewRevision, saveFeedback } from "../../../packages/collaboration/review-workflow.ts";
import { discardDirectBuild, selectDirectBuildRole } from "../../../packages/collaboration/direct-build.ts";
import { requireCurrentReview } from "../../../packages/memory/review-links.ts";
import { scanCandidateDirectoryFiles } from "../../../packages/workspace/apply-verified.ts";
import { reviewDigest } from "../../../packages/workspace/candidate-diff.ts";
import { getCandidate } from "../../../packages/workspace/candidates.ts";
import { conversationTaskLinks } from "../../../packages/graph/conversation-links.ts";
import { previewExecution } from "../../../packages/execution/execution-preview.ts";
import { discussionGroupIssue, type ReviewFileResponse } from "../../../packages/contracts/review.ts";
import { bindingsEqual, decodePathParam, json, type WorkspaceBinding, type WorkspaceHost } from "../http-utils.ts";
import { ensureBackendsReadyForIds, hostCapabilities } from "./backends.ts";

export function requireReviewOwner(url: URL, viewer: unknown) {
  if (viewer !== "owner" || url.searchParams.has("roleId") ||
      url.searchParams.getAll("viewerRoleId").some(v => v !== "owner")) {
    throw new CollaborationError("forbidden", "请切换到项目拥有者视角进行审查");
  }
}

export async function reviewGet(loop: DevelopmentLoopController, url: URL, response: ServerResponse, isActive: () => boolean) {
  const match = url.pathname.match(/^\/api\/reviews\/(round|direct)\/([^/]+)$/);
  if (!match) throw new CollaborationError("not_found", "未找到指定的审查记录");
  requireReviewOwner(url, url.searchParams.get("viewerRoleId"));
  const kind = match[1] === "round" ? "round" : "direct";
  const id = decodePathParam(match[2], "id");
  const query = url.searchParams;
  const compare = query.has("previousDigest") || query.has("feedbackId");
  if (compare || query.has("recoveryToken") || query.has("file") || query.has("digest")) {
    const path = query.get("file"), digest = query.get("digest");
    if (!path || !digest || query.getAll("file").length !== 1 || query.getAll("digest").length !== 1) {
      throw new CollaborationError("invalid_input", "请指定一个变更文件和审查版本。");
    }
    try { validateRelativeFilePath(path, "变更文件"); }
    catch { throw new CollaborationError("invalid_input", "文件路径无效。"); }
    if (query.has("recoveryToken")) {
      const recoveryToken = query.get("recoveryToken");
      if (!recoveryToken || compare || query.getAll("recoveryToken").length !== 1 ||
          query.getAll("viewerRoleId").length !== 1 || query.size !== 4) {
        throw new CollaborationError("invalid_input", "请指定一个冲突文件和对应的项目版本。");
      }
      // Read the whole review, including every conflict and reference. This
      // comparison must never make the ordinary full-file route available.
      try {
        const { snapshot, compareConflict } = await readReview(loop, kind, id);
        if (!isActive() || digest !== snapshot.digest || recoveryToken !== snapshot.recovery?.token) {
          throw new CollaborationError("stale_version", "请刷新审查。");
        }
        if (!snapshot.recovery.paths.includes(path)) throw new CollaborationError("not_found", "未找到该冲突文件。");
        const file = compareConflict(recoveryToken, path);
        return json(response, 200, { id, kind, candidateId: snapshot.candidateId, digest, recoveryToken, file } satisfies ReviewFileResponse);
      } catch (error) {
        if (error instanceof CollaborationError && error.code === "forbidden") {
          throw new CollaborationError("forbidden", "无权查看该文件。");
        }
        if (error instanceof CollaborationError && error.code === "not_found") {
          throw new CollaborationError("not_found", "未找到该冲突文件。");
        }
        throw new CollaborationError("stale_version", "项目文件或副本已变化，请刷新审查后再对比。");
      }
    }
    if (compare) {
      const previousDigest = query.get("previousDigest"), feedbackId = query.get("feedbackId");
      if (kind !== "round" || !previousDigest || !feedbackId ||
          query.getAll("previousDigest").length !== 1 || query.getAll("feedbackId").length !== 1) {
        throw new CollaborationError("invalid_input", "请指定上轮审查版本和批注批次。");
      }
      const comparison = await readReviewRevision(loop, id, path, digest, previousDigest, feedbackId).catch(error => {
        if (error instanceof CollaborationError && error.code === "forbidden") {
          throw new CollaborationError("forbidden", "无权查看该文件。");
        }
        if (error instanceof CollaborationError && error.code === "not_found") {
          throw new CollaborationError("not_found", "未找到对应的返修文件。");
        }
        throw new CollaborationError("stale_version", "文件已清理或版本已变化，无法对比。请刷新审查。");
      });
      return json(response, 200, comparison);
    }
    const { snapshot } = await readReview(loop, kind, id, { paths: new Set([path]), digest, only: true })
      .catch(error => {
        if (error instanceof CollaborationError && error.code === "forbidden") {
          throw new CollaborationError("forbidden", "无权查看该文件。");
        }
        throw new CollaborationError("stale_version", "无法核对当前文件，请刷新审查。");
      });
    if (digest !== snapshot.digest) throw new CollaborationError("stale_version", "审查版本已变化，请刷新审查。");
    const file = snapshot.files.find(item => item.path === path);
    if (!file) throw new CollaborationError("not_found", "本次审查未包含该文件。");
    const targetChanged = snapshot.conflicts.includes(path) && !snapshot.applyHistory?.paths.includes(path);
    if (!file.truncated && (file.unavailableReason || targetChanged)) {
      throw new CollaborationError("stale_version", "原件或采纳快照已变化，无法显示完整内容。");
    }
    return json(response, 200, { id, kind, candidateId: snapshot.candidateId, digest, file } satisfies ReviewFileResponse);
  }
  const { snapshot, source } = await readReview(loop, kind, id);
  // The owner can open a review outside the active chat. Only return the link,
  // leaving message content and visibility checks to the timeline endpoint.
  json(response, 200, { ...snapshot, fullFileAvailable: true, sourceMessageId: source?.id, conversationId: source?.conversationId });
}

export async function reviewPost(host: WorkspaceHost, loop: DevelopmentLoopController, url: URL,
    data: Record<string, unknown>, getBinding: () => WorkspaceBinding | null, response: ServerResponse) {
  requireReviewOwner(url, data.viewerRoleId);
  if (!bindingsEqual(getBinding(), data.workspaceBinding)) {
    json(response, 409, { error: "项目已切换，请刷新后重试", code: "WORKSPACE_CHANGED" });
    return;
  }
  loop.store.assertWritable("review");
  const discard = url.pathname.match(/^\/api\/reviews\/direct\/([^/]+)\/discard$/);
  if (discard) {
    const body = validateAllowedJsonBody(data, ["workspaceBinding", "viewerRoleId", "confirmed", "digest"], "放弃本次修改");
    if (body.confirmed !== true || typeof body.digest !== "string" || !body.digest.trim()) {
      throw new CollaborationError("invalid_input", "请确认要放弃的修改版本");
    }
    const id = decodePathParam(discard[1], "id");
    const { snapshot } = await readReview(loop, "direct", id);
    if (snapshot.state !== "ready" || !snapshot.canApply || !snapshot.canFeedback || snapshot.feedback.length ||
        snapshot.conflicts.length || snapshot.applyHistory || snapshot.supersededByPlanId || snapshot.digest !== body.digest) {
      throw new CollaborationError("stale_version", "修改内容、项目文件或处理状态已变化，请重新审查");
    }
    const store = loop.store;
    const candidate = await getCandidate(store, snapshot.candidateId);
    if (host.store !== store || !bindingsEqual(getBinding(), body.workspaceBinding)) {
      return json(response, 409, { error: "项目已切换，请刷新后重试", code: "WORKSPACE_CHANGED" });
    }
    // Check again after the asynchronous preview. The legacy discard operation
    // also accepts failed builds, which this review action must never do.
    requireCurrentReview(store, "direct", id);
    const current = store.db.prepare("SELECT state,candidate_id FROM direct_builds WHERE project_id=? AND id=?")
      .get(store.projectId, id);
    const feedback = store.hasTable("review_feedback") && store.db.prepare(
      "SELECT 1 FROM review_feedback WHERE project_id=? AND kind='direct' AND owner_id=? LIMIT 1",
    ).get(store.projectId, id);
    const writing = store.hasTable("apply_snapshots") && store.db.prepare(
      "SELECT 1 FROM apply_snapshots WHERE project=? AND kind='direct' AND owner=? LIMIT 1",
    ).get(store.projectId, id);
    if (current?.state !== "ready" || current.candidate_id !== snapshot.candidateId || feedback || writing ||
        candidate.materialsCleaned || reviewDigest("direct", id, candidate, scanCandidateDirectoryFiles(candidate.sourcePath)) !== body.digest) {
      throw new CollaborationError("stale_version", "本次修改已变化，请重新审查");
    }
    const updated = await discardDirectBuild(store, id);
    return json(response, 200, { id, state: updated.state });
  }
  if (url.pathname === "/api/execution/preview") {
    const direct = data.phase === "direct";
    const body = validateAllowedJsonBody(data,
      ["workspaceBinding", "viewerRoleId", "roleId", "phase", "configVersion",
        ...(direct ? ["workTaskId", "conversationId"] : data.phase === "discussion" ? ["mentions"] : [])], "执行预检");
    const roleId = direct && body.roleId === undefined ? null : requireNonEmptyString(body.roleId, "成员标识");
    const selectedRole = () => direct
      ? selectDirectBuildRole(loop.store.listRoles(), roleId ? [roleId] : [])
      : loop.store.getRole(roleId!);
    const initial = selectedRole();
    if (initial?.backend === "codex-app-server" || initial?.backend === "agy") {
      await ensureBackendsReadyForIds(host, [initial.backend]);
      if (host.store !== loop.store || !bindingsEqual(getBinding(), body.workspaceBinding)) {
        return json(response, 409, { error: "项目已切换，请刷新后重试", code: "WORKSPACE_CHANGED" });
      }
    }
    const role = selectedRole();
    if (role?.id !== initial?.id || role?.configVersion !== initial?.configVersion) {
      throw new CollaborationError("stale_version", "成员配置已变化，请重新检查");
    }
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
  const match = url.pathname.match(/^\/api\/reviews\/(round|direct)\/([^/]+)\/(feedback|resolve)$/);
  if (!match) throw new CollaborationError("not_found", "未找到指定的审查记录");
  const resolve = match[3] === "resolve";
  const body = validateAllowedJsonBody(data,
    ["workspaceBinding", "viewerRoleId", "requestId", "digest", "comments", ...(resolve ? ["token"] : [])],
    resolve ? "按最新版重做" : "保存批注");
  const feedback = await saveFeedback(loop, match[1] === "round" ? "round" : "direct", decodePathParam(match[2], "id"), body, {
    resolve,
    assertActive() {
      if (host.store !== loop.store || !bindingsEqual(getBinding(), body.workspaceBinding)) {
        throw new CollaborationError("stale_version", "项目已切换，请刷新审查。");
      }
    },
  });
  json(response, 200, feedback);
}
