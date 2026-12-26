import { CollaborationError } from "../collaboration/contracts.ts";
import type { ExecutionPhase, ExecutionPreview } from "../contracts/review.ts";
import type { Role } from "../workspace/project-store.ts";
import { validateRoleBackendConfig, type BackendCapabilityEntry } from "./role-backends.ts";

const phases: ExecutionPhase[] = ["discussion", "plan_review", "implementation", "verification", "direct"];

// Describe only implemented paths. Direct build has no frozen write allowlist,
// so it cannot grant API tools write access or apply AGY's formal patch format.
export function unsupportedReason(role: Role, phase: ExecutionPhase): string | null {
  const backend = role.backend;
  if (backend === "none") return "请先为成员选择模型服务";
  if (!["codex-app-server", "deepseek-harness", "agy", "openai-api", "deepseek-api"].includes(backend)) {
    return "暂不支持此模型服务，请重新选择";
  }
  if ((phase === "implementation" || phase === "direct") && role.kind !== "implementation") {
    return "请选择具备实施权限的开发成员";
  }
  if ((phase === "verification" || phase === "plan_review") && role.kind !== "review") {
    return "请选择独立审核成员";
  }
  if (phase === "direct" && backend !== "codex-app-server" && backend !== "deepseek-harness") {
    return "快速修改仅支持 Codex 或 DeepSeek Harness 实施成员，请切换到讨论后整理为方案，或更换实施成员";
  }
  if (phase === "verification" && backend === "deepseek-harness") {
    return "DeepSeek Harness 暂不支持独立验收，请更换审核成员";
  }
  if (phase === "plan_review" && (backend === "openai-api" || backend === "deepseek-api")) {
    return "模型 API 暂不支持方案审核，请更换审核成员";
  }
  return null;
}

export function requirePhase(role: Role, phase: ExecutionPhase) {
  const reason = unsupportedReason(role, phase);
  if (reason) throw new CollaborationError("conflict", reason);
}

// Missing or failed discovery is not evidence against an existing selection.
export function codexSelectionIssue(role: Pick<Role, "backend" | "model" | "effort">,
    models?: readonly { id: string; efforts: string[] }[]): string | null {
  if (role.backend !== "codex-app-server" || !role.model || !models?.length) return null;
  const model = models.find(entry => entry.id === role.model);
  if (!model) return `当前 Codex 账号未列出「${role.model}」，请在成员设置中重新探测或重新选择模型。`;
  if (role.effort && model.efforts.length && !model.efforts.includes(role.effort)) {
    return `「${model.id}」未提供「${role.effort}」推理强度，请在成员设置中重新选择。`;
  }
  return null;
}

export function previewExecution(role: Role, rawPhase: unknown, version: unknown,
    capabilities: BackendCapabilityEntry[]): ExecutionPreview {
  const phase = phases.find(p => p === rawPhase);
  if (!phase) throw new CollaborationError("invalid_input", "不支持的执行阶段");
  if (version !== undefined && version !== role.configVersion) {
    throw new CollaborationError("stale_version", "成员配置已变化，请重新检查");
  }
  const { id: roleId, configVersion, backend } = role;
  let model = role.model;
  let reason = unsupportedReason(role, phase);
  let mismatch: string | null = null;
  if (!reason) {
    const cap = capabilities.find(c => c.id === backend);
    if (cap?.credentialConfigured === false) reason = "尚未为此后端配置 API 密钥";
    else if (!cap?.available) reason = cap?.reason || "后端尚未就绪，请在成员设置中探测";
    else {
      mismatch = codexSelectionIssue(role, cap.providers.find(p => p.id === role.provider)?.models);
      if (mismatch) reason = mismatch;
      else {
        try { model = validateRoleBackendConfig(role, capabilities).model; }
        catch (error) { reason = error instanceof Error ? error.message : "成员配置不可用"; }
      }
    }
  }
  const writes = phase === "direct" || phase === "implementation";
  const patch = backend === "deepseek-harness" || backend === "agy";
  return {
    roleId, phase, configVersion, backend, model, available: !reason, reason,
    ...(mismatch ? { modelMismatch: true } : {}),
    access: reason ? "none" : writes ? patch ? "patch" : "candidate" : "read",
  };
}
