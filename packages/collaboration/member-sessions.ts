import { createHash } from "node:crypto";
import {
  canonicalJson,
  CollaborationError,
  type MemberBindingStatus,
  type MemberRuntimeEntry,
  type MemberRuntimeSnapshot,
  type ProjectDiscussionScopeSummary,
  requireNonEmptyString,
} from "./contracts.ts";
import { ProviderStore } from "../execution/provider-store.ts";
import {
  computeMemberConfigFingerprint,
  isRoleBackendConfigValid,
  validateRoleBackendConfig,
  type BackendCapabilityEntry,
  type RoleBackendId,
} from "../execution/role-backends.ts";
import { hasRebuildRequiredDelivery } from "../memory/context.ts";
import { readAllStoredResources, ResourceStore } from "../memory/resource-store.ts";
import { createProjectDiscussionCandidate } from "../workspace/candidates.ts";
import type { Role, WorkspaceStore } from "../workspace/project-store.ts";
import type { FrozenDiscussionParticipantConfig } from "./collaboration-store.ts";

export interface BackendProbeResult {
  available: boolean;
  reason?: string | null;
}

export type BackendProbeFn = (backend: string) => Promise<BackendProbeResult> | BackendProbeResult;

export interface MemberDiscussionSessionDirective {
  isProjectDiscussion: boolean;
  bindingGeneration: number | null;
  preferredSessionId: string | null;
  forceFreshSession: boolean;
  rebuildReason: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hasTable(store: WorkspaceStore, tableName: string): boolean {
  const row = store.db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { found?: number } | undefined;
  return Boolean(row?.found);
}

export function hasMemberSessionTables(store: WorkspaceStore): boolean {
  return hasTable(store, "project_discussion_scopes") && hasTable(store, "member_bindings");
}

function effectiveRoleBackend(role: Role): string {
  return role.backend && role.backend !== "none" ? role.backend : role.agentConfig || "none";
}

function computeRoleFingerprint(role: Role): string {
  const backend = effectiveRoleBackend(role) as RoleBackendId;
  return computeMemberConfigFingerprint({
    backend,
    provider: role.provider ?? null,
    model: role.model ?? null,
    effort: role.effort ?? null,
    configVersion: role.configVersion ?? 1,
  });
}

function readConfigRevision(store: WorkspaceStore): number {
  if (!hasTable(store, "collaboration_config")) return 0;
  const row = store.db
    .prepare("SELECT revision FROM collaboration_config WHERE project_id = ?")
    .get(store.projectId) as { revision?: number } | undefined;
  return typeof row?.revision === "number" ? row.revision : 0;
}

export function getActiveProjectDiscussionScope(store: WorkspaceStore): ProjectDiscussionScopeSummary | null {
  if (!hasTable(store, "project_discussion_scopes")) return null;
  const row = store.db
    .prepare(
      "SELECT * FROM project_discussion_scopes WHERE project_id = ? AND status = 'active' ORDER BY created_at ASC, id ASC LIMIT 1",
    )
    .get(store.projectId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    containerKind: "system_project_discussion",
    taskId: String(row.task_id),
    roundId: String(row.round_id),
    candidateId: String(row.candidate_id),
    status: String(row.status) as "active" | "closed",
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function currentDiscussionMember(store: WorkspaceStore, participant: FrozenDiscussionParticipantConfig,
  mode: "resume" | "dispatch" = "resume") {
  const role = store.getRole(participant.roleId);
  if (!role || role.backend === "none") return false;
  // A live dispatch keeps its original model and effort. A stopped discussion
  // needs fresh authorization and must still match the entire current config.
  if (mode === "dispatch" && role.configVersion > participant.configVersion) {
    if (!Number.isSafeInteger(participant.configVersion) || participant.configVersion < 1 ||
        participant.backend !== role.backend || participant.provider !== role.provider ||
        participant.memberConfigFingerprint !== computeMemberConfigFingerprint({ ...participant, backend: role.backend })) return false;
  } else if (participant.configVersion !== role.configVersion ||
      participant.memberConfigFingerprint !== computeRoleFingerprint(role)) return false;
  const binding = store.db.prepare("SELECT generation FROM member_bindings WHERE project_id=? AND role_id=?")
    .get(store.projectId, role.id);
  return participant.memberGeneration === (binding?.generation ?? 1);
}

function retainDiscussionCandidateForConsumer(
  store: WorkspaceStore,
  candidateId: string,
  taskId: string,
  roundId: string,
  consumerId: string,
  operationId: string,
  reason: string,
): void {
  if (store.workspaceMode === "restored-read-only") {
    throw new CollaborationError("read_only", "restored workspace is read-only (retainDiscussionCandidateForConsumer)");
  }
  const resStore = new ResourceStore(store);
  const candRes = readAllStoredResources(store).find(
    (r) => r.projectId === store.projectId && r.kind === "candidate" && r.producerId === candidateId,
  );
  if (!candRes) {
    throw new CollaborationError(
      "conflict",
      `project discussion candidate resource '${candidateId}' is missing from ResourceStore`,
    );
  }
  if (candRes.consumers.some((c) => c.consumerId === consumerId && c.state === "active")) {
    return;
  }
  resStore.retain({
    projectId: store.projectId,
    resourceId: candRes.resourceId,
    operationId,
    consumer: {
      consumerId,
      taskId,
      roundId,
      reason,
      releaseCondition: "member removed or project discussion scope closed",
      nextTrigger: "on member removal or scope closure",
    },
  });
}

function reconcileActiveMemberConsumers(store: WorkspaceStore): void {
  if (store.workspaceMode === "restored-read-only") {
    throw new CollaborationError("read_only", "restored workspace is read-only (reconcileActiveMemberConsumers)");
  }
  const scope = getActiveProjectDiscussionScope(store);
  if (!scope) return;

  retainDiscussionCandidateForConsumer(
    store,
    scope.candidateId,
    scope.taskId,
    scope.roundId,
    `project-discussion-scope:${scope.id}`,
    `sys-disc-scope-retain:${scope.id}`,
    "active system_project_discussion environment shared by project members",
  );

  // Authoritative live projection: never resurrect closed, removed, blocked, or config-drifted members
  const snapshot = getMemberRuntimeSnapshot(store);
  for (const m of snapshot.members) {
    if (
      (m.status === "ready_without_session" || m.status === "connected") &&
      m.discussionScopeId === scope.id &&
      m.generation >= 1
    ) {
      retainDiscussionCandidateForConsumer(
        store,
        scope.candidateId,
        scope.taskId,
        scope.roundId,
        `member-binding:${m.roleId}`,
        `member-binding-retain:${m.roleId}:g${m.generation}`,
        `active project discussion member binding for role '${m.roleId}'`,
      );
    }
  }
}

function releaseDiscussionCandidateConsumer(
  store: WorkspaceStore,
  candidateId: string,
  consumerId: string,
  operationId: string,
): void {
  if (store.workspaceMode === "restored-read-only") return;
  try {
    const resStore = new ResourceStore(store);
    const candRes = readAllStoredResources(store).find(
      (r) => r.projectId === store.projectId && r.kind === "candidate" && r.producerId === candidateId,
    );
    if (!candRes) return;
    if (!candRes.consumers.some((c) => c.consumerId === consumerId && c.state === "active")) {
      return;
    }
    resStore.release({
      projectId: store.projectId,
      resourceId: candRes.resourceId,
      operationId,
      consumerId,
    });
  } catch {
    /* ignore */
  }
}

export async function ensureProjectDiscussionScope(
  store: WorkspaceStore,
  hooks?: {
    afterTaskRound?: () => void | Promise<void>;
    afterCandidate?: () => void | Promise<void>;
  },
): Promise<ProjectDiscussionScopeSummary> {
  if (store.workspaceMode === "restored-read-only") {
    throw new CollaborationError("read_only", "restored workspace is read-only (ensureProjectDiscussionScope)");
  }
  store.assertWritable("ensureProjectDiscussionScope");

  const existing = getActiveProjectDiscussionScope(store);
  if (existing) {
    // Ensure candidate is still materialized/ready and consumer retained
    const cand = await createProjectDiscussionCandidate(store, {
      projectId: store.projectId,
      taskId: existing.taskId,
      roundId: existing.roundId,
      operationId: `sys-disc-cand:${store.projectId}`,
    });
    retainDiscussionCandidateForConsumer(
      store,
      cand.candidateId,
      existing.taskId,
      existing.roundId,
      `project-discussion-scope:${existing.id}`,
      `sys-disc-scope-retain:${existing.id}`,
      "active system_project_discussion environment shared by project members",
    );
    return existing;
  }

  const { taskId, roundId } = store.ensureSystemDiscussionTaskAndRound();
  if (hooks?.afterTaskRound) {
    await hooks.afterTaskRound();
  }

  const cand = await createProjectDiscussionCandidate(store, {
    projectId: store.projectId,
    taskId,
    roundId,
    operationId: `sys-disc-cand:${store.projectId}`,
  });
  if (hooks?.afterCandidate) {
    await hooks.afterCandidate();
  }

  const scopeId = `sys-disc-scope:${store.projectId}`;
  const ts = nowIso();
  store.db
    .prepare(
      "INSERT OR IGNORE INTO project_discussion_scopes " +
        "(id, project_id, container_kind, task_id, round_id, candidate_id, status, created_at, updated_at) " +
        "VALUES (?, ?, 'system_project_discussion', ?, ?, ?, 'active', ?, ?)",
    )
    .run(scopeId, store.projectId, taskId, roundId, cand.candidateId, ts, ts);

  const scope = getActiveProjectDiscussionScope(store);
  if (!scope) {
    throw new CollaborationError("conflict", "failed to persist active project_discussion_scopes record");
  }

  retainDiscussionCandidateForConsumer(
    store,
    scope.candidateId,
    scope.taskId,
    scope.roundId,
    `project-discussion-scope:${scope.id}`,
    `sys-disc-scope-retain:${scope.id}`,
    "active system_project_discussion environment shared by project members",
  );
  return scope;
}

function getMemberExecutionFlags(
  store: WorkspaceStore,
  roleId: string,
): { inFlight: boolean; hasUnknown: boolean } {
  let inFlight = false;
  let hasUnknown = false;
  if (hasTable(store, "run_queue_jobs") && hasTable(store, "agent_requests")) {
    const activeJob = store.db
      .prepare(
        "SELECT 1 AS found FROM run_queue_jobs j " +
          "JOIN agent_requests r ON r.id = j.agent_request_id " +
          "WHERE j.project_id = ? AND r.role_id = ? AND j.state IN ('queued','starting','running') LIMIT 1",
      )
      .get(store.projectId, roleId) as { found?: number } | undefined;
    if (activeJob?.found) inFlight = true;

    const unknownJob = store.db
      .prepare(
        "SELECT 1 AS found FROM run_queue_jobs j " +
          "JOIN agent_requests r ON r.id = j.agent_request_id " +
          "WHERE j.project_id = ? AND r.role_id = ? AND j.state = 'interrupted_unknown' AND j.acknowledged_at IS NULL LIMIT 1",
      )
      .get(store.projectId, roleId) as { found?: number } | undefined;
    if (unknownJob?.found) hasUnknown = true;
  }
  return { inFlight, hasUnknown };
}

function validateBoundNativeSession(
  store: WorkspaceStore,
  role: Role,
  sessionId: string,
  expectedCandidateId: string | null,
  expectedBackend: string,
  expectedFingerprint: string,
): { valid: true; sessionId: string; threadId: string } | { valid: false; reason: string } {
  if (!hasTable(store, "agent_sessions")) {
    return { valid: false, reason: "agent_sessions_unavailable" };
  }
  const row = store.db
    .prepare("SELECT * FROM agent_sessions WHERE id = ? AND project_id = ?")
    .get(sessionId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    return { valid: false, reason: "native_session_missing" };
  }
  if (String(row.status) !== "active" || Number(row.native_available) !== 1) {
    return { valid: false, reason: "native_session_unavailable" };
  }
  const threadId = typeof row.thread_id === "string" ? row.thread_id.trim() : "";
  if (threadId.length === 0) {
    return { valid: false, reason: "native_thread_id_missing" };
  }
  if (
    String(row.role_id) !== role.id ||
    String(row.purpose) !== "planning" ||
    (expectedCandidateId !== null && String(row.candidate_id) !== expectedCandidateId) ||
    String(row.backend) !== expectedBackend ||
    (row.provider == null ? null : String(row.provider)) !== (role.provider ?? null) ||
    (role.model !== null && String(row.model) !== role.model) ||
    (row.effort == null ? null : String(row.effort)) !== (role.effort ?? null) ||
    Number(row.member_config_version ?? 1) !== (role.configVersion ?? 1) ||
    (row.member_config_fingerprint == null ? null : String(row.member_config_fingerprint)) !== expectedFingerprint
  ) {
    return { valid: false, reason: "native_session_config_mismatch" };
  }
  if (hasRebuildRequiredDelivery(store, sessionId, "planning")) {
    return { valid: false, reason: "context_delivery_rebuild_required" };
  }
  return { valid: true, sessionId, threadId };
}

export function getMemberRuntimeSnapshot(store: WorkspaceStore): MemberRuntimeSnapshot {
  const configRevision = readConfigRevision(store);
  const discussionScope = getActiveProjectDiscussionScope(store);
  const roles = store.listRoles();
  const hasBindingsTable = hasTable(store, "member_bindings");
  const isReadOnly = store.workspaceMode === "restored-read-only";

  const bindingsByRole = new Map<string, Record<string, unknown>>();
  if (hasBindingsTable) {
    const rows = store.db
      .prepare("SELECT * FROM member_bindings WHERE project_id = ?")
      .all(store.projectId) as Array<Record<string, unknown>>;
    for (const r of rows) {
      bindingsByRole.set(String(r.role_id), r);
    }
  }

  const members: MemberRuntimeEntry[] = roles.map((role) => {
    const backend = effectiveRoleBackend(role);
    const fingerprint = computeRoleFingerprint(role);
    const { inFlight, hasUnknown } = getMemberExecutionFlags(store, role.id);
    const row = bindingsByRole.get(role.id);

    if (!row) {
      const status: MemberBindingStatus = hasUnknown ? "unknown" : "unprepared";
      const availableActions: Array<"prepare" | "rebuild"> =
        isReadOnly || inFlight || hasUnknown ? [] : ["prepare"];
      return {
        projectId: store.projectId,
        roleId: role.id,
        roleName: role.name,
        roleKind: role.kind,
        backend,
        provider: role.provider ?? null,
        model: role.model ?? null,
        effort: role.effort ?? null,
        memberConfigVersion: role.configVersion ?? 1,
        memberConfigFingerprint: fingerprint,
        generation: 0,
        discussionScopeId: discussionScope?.id ?? null,
        discussionCandidateId: discussionScope?.candidateId ?? null,
        nativeSessionId: null,
        nativeThreadId: null,
        status,
        reason: hasUnknown ? "unacknowledged_unknown_turn" : "not_prepared",
        revision: 0,
        lastCheckedAt: null,
        updatedAt: null,
        availableActions,
        inFlight,
        hasUnknown,
      };
    }

    const storedStatus = String(row.status) as MemberBindingStatus;
    const storedSessionId = row.session_id == null ? null : String(row.session_id);
    const storedScopeId = row.discussion_scope_id == null ? null : String(row.discussion_scope_id);
    const storedGeneration = Number(row.generation ?? 1);
    const storedRevision = Number(row.revision ?? 1);
    const storedReason = row.reason == null ? null : String(row.reason);

    const configDrifted =
      String(row.backend) !== backend ||
      (row.provider == null ? null : String(row.provider)) !== (role.provider ?? null) ||
      (row.model == null ? null : String(row.model)) !== (role.model ?? null) ||
      (row.effort == null ? null : String(row.effort)) !== (role.effort ?? null) ||
      Number(row.member_config_version ?? 1) !== (role.configVersion ?? 1) ||
      (row.member_config_fingerprint == null ? null : String(row.member_config_fingerprint)) !== fingerprint;

    let effectiveStatus: MemberBindingStatus = storedStatus;
    let effectiveReason: string | null = storedReason;
    let nativeSessionId: string | null = null;
    let nativeThreadId: string | null = null;

    if (hasUnknown) {
      effectiveStatus = "unknown";
      effectiveReason = storedReason ?? "unacknowledged_unknown_turn";
    } else if (configDrifted && storedStatus !== "unprepared" && storedStatus !== "closed") {
      effectiveStatus = "rebuild_required";
      effectiveReason = "member_config_changed";
    } else if (storedSessionId !== null) {
      const check = validateBoundNativeSession(
        store,
        role,
        storedSessionId,
        discussionScope?.candidateId ?? null,
        backend,
        fingerprint,
      );
      if (check.valid) {
        effectiveStatus = "connected";
        effectiveReason = null;
        nativeSessionId = check.sessionId;
        nativeThreadId = check.threadId;
      } else {
        effectiveStatus = "rebuild_required";
        effectiveReason = check.reason;
      }
    } else if (storedStatus === "connected") {
      // Never report connected without a real active native session and threadId
      effectiveStatus = "rebuild_required";
      effectiveReason = "native_session_missing";
    }

    let availableActions: Array<"prepare" | "rebuild"> = [];
    if (!isReadOnly && !inFlight && !hasUnknown) {
      if (effectiveStatus === "unprepared" || effectiveStatus === "blocked" || effectiveStatus === "closed") {
        availableActions = ["prepare"];
      } else if (
        effectiveStatus === "rebuild_required" ||
        effectiveStatus === "connected" ||
        effectiveStatus === "ready_without_session"
      ) {
        availableActions = ["rebuild"];
      }
    }

    return {
      projectId: store.projectId,
      roleId: role.id,
      roleName: role.name,
      roleKind: role.kind,
      backend,
      provider: role.provider ?? null,
      model: role.model ?? null,
      effort: role.effort ?? null,
      memberConfigVersion: role.configVersion ?? 1,
      memberConfigFingerprint: fingerprint,
      generation: storedGeneration,
      discussionScopeId: storedScopeId ?? discussionScope?.id ?? null,
      discussionCandidateId: discussionScope?.candidateId ?? null,
      nativeSessionId,
      nativeThreadId,
      status: effectiveStatus,
      reason: effectiveReason,
      revision: storedRevision,
      lastCheckedAt: row.last_checked_at == null ? null : String(row.last_checked_at),
      updatedAt: row.updated_at == null ? null : String(row.updated_at),
      availableActions,
      inFlight,
      hasUnknown,
    };
  });

  return {
    projectId: store.projectId,
    workspaceMode: store.workspaceMode,
    configRevision,
    discussionScope,
    members,
  };
}

export async function prepareProjectMembers(
  store: WorkspaceStore,
  input: {
    requestId: string;
    expectedRevision: number;
    capabilities: BackendCapabilityEntry[] | (() => BackendCapabilityEntry[]);
    probeBackend: BackendProbeFn;
    hooks?: {
      afterTaskRound?: () => void | Promise<void>;
      afterCandidate?: () => void | Promise<void>;
    };
  },
): Promise<MemberRuntimeSnapshot> {
  if (store.workspaceMode === "restored-read-only") {
    throw new CollaborationError("read_only", "restored workspace is read-only (prepareProjectMembers)");
  }
  store.assertWritable("prepareProjectMembers");

  const requestId = requireNonEmptyString(input.requestId, "requestId");
  if (typeof input.expectedRevision !== "number" || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new CollaborationError("invalid_input", "expectedRevision must be a non-negative integer");
  }

  const reqFingerprint = sha256Hex(
    canonicalJson({
      op: "prepareProjectMembers",
      projectId: store.projectId,
      expectedRevision: input.expectedRevision,
    }),
  );
  const reqKey = `member:prepare:${requestId}`;
  const prevReq = store.db
    .prepare("SELECT fingerprint, result FROM requests WHERE key = ?")
    .get(reqKey) as { fingerprint?: string; result?: string } | undefined;
  if (prevReq) {
    if (prevReq.fingerprint !== reqFingerprint) {
      throw new CollaborationError("conflict", `prepare requestId '${requestId}' reused with different parameters`);
    }
    // T04-F06: Compensate any missing ResourceStore consumers for currently valid bindings (0 probes, 0 gen bump)
    reconcileActiveMemberConsumers(store);
    return getMemberRuntimeSnapshot(store);
  }

  const currentRev = readConfigRevision(store);
  if (input.expectedRevision !== currentRev) {
    throw new CollaborationError(
      "stale_revision",
      `collaboration config revision mismatch: expected ${input.expectedRevision}, actual ${currentRev}`,
    );
  }

  const scope = await ensureProjectDiscussionScope(store, input.hooks);
  const initialRoles = store.listRoles();

  // Deduplicated zero-inference backend probe cache for this prepare invocation (T04-F04: isolate per-backend probe throws/rejections)
  const probeCache = new Map<string, Promise<BackendProbeResult>>();
  const probeOnce = (backend: string): Promise<BackendProbeResult> => {
    let p = probeCache.get(backend);
    if (!p) {
      p = (async (): Promise<BackendProbeResult> => {
        try {
          const res = await input.probeBackend(backend);
          if (!res || typeof res.available !== "boolean") {
            return { available: false, reason: `backend '${backend}' probe returned invalid result` };
          }
          return res;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            available: false,
            reason: `backend '${backend}' probe failed: ${msg || "unknown error"}`,
          };
        }
      })();
      probeCache.set(backend, p);
    }
    return p;
  };

  // Run all distinct backend probes BEFORE entering the atomic commit transaction (T04-F05)
  const distinctBackends = Array.from(
    new Set(initialRoles.map((r) => effectiveRoleBackend(r)).filter((b) => b !== "none")),
  );
  const probeResults = new Map<string, BackendProbeResult>();
  await Promise.all(
    distinctBackends.map(async (backend) => {
      probeResults.set(backend, await probeOnce(backend));
    }),
  );

  // T04-F05: Atomic commit transaction re-reads live roles & bindings so concurrent prepare calls
  // converge cleanly to 1 scope, 1 binding per role, and no duplicate generation bump or UNIQUE error.
  const consumersToRetain: Array<{ roleId: string; generation: number }> = [];
  const consumersToRelease: string[] = [];

  const dbWithTx = store.db as WorkspaceStore["db"] & { isTransaction?: boolean };
  const nested = Boolean(dbWithTx.isTransaction);
  if (!nested) store.db.exec("BEGIN IMMEDIATE");
  try {
    const prevReqInTx = store.db
      .prepare("SELECT fingerprint, result FROM requests WHERE key = ?")
      .get(reqKey) as { fingerprint?: string; result?: string } | undefined;
    if (prevReqInTx) {
      if (prevReqInTx.fingerprint !== reqFingerprint) {
        throw new CollaborationError("conflict", `prepare requestId '${requestId}' reused with different parameters`);
      }
    } else {
      const liveRev = readConfigRevision(store);
      if (input.expectedRevision !== liveRev) {
        throw new CollaborationError(
          "stale_revision",
          `collaboration config revision changed during prepare: expected ${input.expectedRevision}, actual ${liveRev}`,
        );
      }

      const liveRoles = store.listRoles();
      const currentRoleIds = new Set(liveRoles.map((r) => r.id));
      const resolvedCaps =
        typeof input.capabilities === "function" ? input.capabilities() : input.capabilities;
      const ts = nowIso();

      for (const role of liveRoles) {
        const backend = effectiveRoleBackend(role);
        const fingerprint = computeRoleFingerprint(role);
        const existing = store.db
          .prepare("SELECT * FROM member_bindings WHERE project_id = ? AND role_id = ?")
          .get(store.projectId, role.id) as Record<string, unknown> | undefined;

        let nextStatus: MemberBindingStatus = "ready_without_session";
        let nextReason: string | null = null;
        let nextSessionId: string | null = null;
        let nextGeneration = existing ? Number(existing.generation ?? 1) : 1;
        const nextRevision = existing ? Number(existing.revision ?? 1) + 1 : 1;

        if (backend === "none") {
          nextStatus = "blocked";
          nextReason = "no_backend_configured";
        } else {
          const probe = probeResults.get(backend) ?? { available: false, reason: `backend '${backend}' was not probed` };
          if (!probe.available) {
            nextStatus = "blocked";
            nextReason = probe.reason ?? `backend '${backend}' unavailable`;
          } else {
            const cfgCheck = isRoleBackendConfigValid(role, resolvedCaps);
            if (!cfgCheck.valid) {
              nextStatus = "blocked";
              nextReason = cfgCheck.reason ?? "invalid_role_config";
            } else {
              validateRoleBackendConfig(role, resolvedCaps);
              const sameConfig =
                Boolean(existing) &&
                String(existing!.backend) === backend &&
                (existing!.provider == null ? null : String(existing!.provider)) === (role.provider ?? null) &&
                (existing!.model == null ? null : String(existing!.model)) === (role.model ?? null) &&
                (existing!.effort == null ? null : String(existing!.effort)) === (role.effort ?? null) &&
                Number(existing!.member_config_version ?? 1) === (role.configVersion ?? 1) &&
                (existing!.member_config_fingerprint == null ? null : String(existing!.member_config_fingerprint)) ===
                  fingerprint;

              if (existing && sameConfig && existing.session_id != null) {
                const check = validateBoundNativeSession(
                  store,
                  role,
                  String(existing.session_id),
                  scope.candidateId,
                  backend,
                  fingerprint,
                );
                if (check.valid) {
                  nextStatus = "connected";
                  nextSessionId = check.sessionId;
                  nextReason = null;
                } else {
                  nextStatus = "ready_without_session";
                  nextSessionId = null;
                  nextGeneration = Number(existing.generation ?? 1) + 1;
                  nextReason = null;
                }
              } else if (existing && !sameConfig) {
                nextGeneration = Number(existing.generation ?? 1) + 1;
                nextStatus = "ready_without_session";
                nextSessionId = null;
                nextReason = null;
              } else {
                nextStatus = "ready_without_session";
                nextSessionId = null;
                nextReason = null;
              }
            }
          }
        }

        if (existing) {
          store.db
            .prepare(
              "UPDATE member_bindings SET generation = ?, backend = ?, provider = ?, model = ?, effort = ?, " +
                "member_config_version = ?, member_config_fingerprint = ?, discussion_scope_id = ?, session_id = ?, " +
                "status = ?, reason = ?, revision = ?, last_checked_at = ?, updated_at = ? " +
                "WHERE project_id = ? AND role_id = ?",
            )
            .run(
              nextGeneration,
              backend,
              role.provider ?? null,
              role.model ?? null,
              role.effort ?? null,
              role.configVersion ?? 1,
              fingerprint,
              scope.id,
              nextSessionId,
              nextStatus,
              nextReason,
              nextRevision,
              ts,
              ts,
              store.projectId,
              role.id,
            );
        } else {
          store.db
            .prepare(
              "INSERT INTO member_bindings (" +
                "project_id, role_id, generation, backend, provider, model, effort, member_config_version, member_config_fingerprint, " +
                "discussion_scope_id, session_id, status, reason, revision, last_checked_at, created_at, updated_at" +
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)",
            )
            .run(
              store.projectId,
              role.id,
              nextGeneration,
              backend,
              role.provider ?? null,
              role.model ?? null,
              role.effort ?? null,
              role.configVersion ?? 1,
              fingerprint,
              scope.id,
              nextSessionId,
              nextStatus,
              nextReason,
              ts,
              ts,
              ts,
            );
        }

        if (nextStatus === "ready_without_session" || nextStatus === "connected") {
          consumersToRetain.push({ roleId: role.id, generation: nextGeneration });
        }
      }

      // Mark bindings for removed roles as closed
      const allBindings = store.db
        .prepare("SELECT role_id, status FROM member_bindings WHERE project_id = ?")
        .all(store.projectId) as Array<{ role_id: string; status: string }>;
      for (const b of allBindings) {
        if (!currentRoleIds.has(b.role_id) && b.status !== "closed") {
          store.db
            .prepare(
              "UPDATE member_bindings SET status = 'closed', session_id = NULL, reason = 'member_removed', " +
                "revision = revision + 1, updated_at = ? WHERE project_id = ? AND role_id = ?",
            )
            .run(ts, store.projectId, b.role_id);
          consumersToRelease.push(b.role_id);
        }
      }

      store.db
        .prepare("INSERT OR IGNORE INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
        .run(reqKey, reqFingerprint, JSON.stringify({ ok: true, preparedAt: ts, configRevision: liveRev }));
    }

    if (!nested) store.db.exec("COMMIT");
  } catch (err) {
    if (!nested) {
      try {
        store.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
    }
    throw err;
  }

  for (const removedRoleId of consumersToRelease) {
    releaseDiscussionCandidateConsumer(
      store,
      scope.candidateId,
      `member-binding:${removedRoleId}`,
      `member-binding-release:${removedRoleId}:${requestId}`,
    );
  }
  reconcileActiveMemberConsumers(store);

  return getMemberRuntimeSnapshot(store);
}

export async function rebuildMemberSession(
  store: WorkspaceStore,
  input: {
    roleId: string;
    requestId: string;
    expectedGeneration: number;
    expectedConfigVersion: number;
    capabilities: BackendCapabilityEntry[] | (() => BackendCapabilityEntry[]);
    probeBackend: BackendProbeFn;
  },
): Promise<{ member: MemberRuntimeEntry; runtime: MemberRuntimeSnapshot }> {
  if (store.workspaceMode === "restored-read-only") {
    throw new CollaborationError("read_only", "restored workspace is read-only (rebuildMemberSession)");
  }
  store.assertWritable("rebuildMemberSession");

  const roleId = requireNonEmptyString(input.roleId, "roleId");
  const requestId = requireNonEmptyString(input.requestId, "requestId");
  if (typeof input.expectedGeneration !== "number" || !Number.isInteger(input.expectedGeneration) || input.expectedGeneration < 0) {
    throw new CollaborationError("invalid_input", "expectedGeneration must be a non-negative integer");
  }
  if (
    typeof input.expectedConfigVersion !== "number" ||
    !Number.isInteger(input.expectedConfigVersion) ||
    input.expectedConfigVersion < 1
  ) {
    throw new CollaborationError("invalid_input", "expectedConfigVersion must be a positive integer");
  }

  const role = store.getRole(roleId);
  if (!role) {
    throw new CollaborationError("not_found", `role not found in project: ${roleId}`);
  }

  const reqFingerprint = sha256Hex(
    canonicalJson({
      op: "rebuildMemberSession",
      projectId: store.projectId,
      roleId,
      expectedGeneration: input.expectedGeneration,
      expectedConfigVersion: input.expectedConfigVersion,
    }),
  );
  const reqKey = `member:rebuild:${roleId}:${requestId}`;
  const prevReq = store.db
    .prepare("SELECT fingerprint, result FROM requests WHERE key = ?")
    .get(reqKey) as { fingerprint?: string; result?: string } | undefined;
  if (prevReq) {
    if (prevReq.fingerprint !== reqFingerprint) {
      throw new CollaborationError("conflict", `rebuild requestId '${requestId}' reused with different parameters`);
    }
    const runtime = getMemberRuntimeSnapshot(store);
    const member = runtime.members.find((m) => m.roleId === roleId)!;
    return { member, runtime };
  }

  const { inFlight, hasUnknown } = getMemberExecutionFlags(store, roleId);
  if (inFlight) {
    throw new CollaborationError("conflict", `cannot rebuild member '${roleId}' while a turn is running or queued`);
  }
  if (hasUnknown) {
    throw new CollaborationError(
      "conflict",
      `cannot rebuild member '${roleId}' while an interrupted_unknown turn awaits acknowledgement`,
    );
  }

  const existingPre = store.db
    .prepare("SELECT * FROM member_bindings WHERE project_id = ? AND role_id = ?")
    .get(store.projectId, roleId) as Record<string, unknown> | undefined;
  const currentGenPre = existingPre ? Number(existingPre.generation ?? 1) : 0;
  if (currentGenPre !== input.expectedGeneration) {
    throw new CollaborationError(
      "stale_revision",
      `member '${roleId}' generation mismatch: expected ${input.expectedGeneration}, actual ${currentGenPre}`,
    );
  }
  if ((role.configVersion ?? 1) !== input.expectedConfigVersion) {
    throw new CollaborationError(
      "stale_revision",
      `member '${roleId}' configVersion mismatch: expected ${input.expectedConfigVersion}, actual ${role.configVersion ?? 1}`,
    );
  }

  // Perform async scope preparation and zero-inference probe BEFORE entering atomic CAS commit;
  // never close any bound session or mutate member_bindings before CAS succeeds (T04-F02, T04-F04).
  const scope = await ensureProjectDiscussionScope(store);
  const backendPre = effectiveRoleBackend(role);
  let probeResult: BackendProbeResult = { available: true };
  if (backendPre !== "none") {
    try {
      const res = await input.probeBackend(backendPre);
      probeResult =
        res && typeof res.available === "boolean"
          ? res
          : { available: false, reason: `backend '${backendPre}' probe returned invalid result` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      probeResult = { available: false, reason: `backend '${backendPre}' probe failed: ${msg || "unknown error"}` };
    }
  }

  let nextGen = input.expectedGeneration + 1;
  let nextStatus: MemberBindingStatus = "ready_without_session";
  let previousSessionId: string | null = null;
  let idempotentReplay = false;

  const dbWithTx = store.db as WorkspaceStore["db"] & { isTransaction?: boolean };
  const nested = Boolean(dbWithTx.isTransaction);
  if (!nested) store.db.exec("BEGIN IMMEDIATE");
  try {
    // Re-check idempotent receipt inside atomic transaction
    const prevReqInTx = store.db
      .prepare("SELECT fingerprint, result FROM requests WHERE key = ?")
      .get(reqKey) as { fingerprint?: string; result?: string } | undefined;
    if (prevReqInTx) {
      if (prevReqInTx.fingerprint !== reqFingerprint) {
        throw new CollaborationError("conflict", `rebuild requestId '${requestId}' reused with different parameters`);
      }
      idempotentReplay = true;
    } else {
      // Re-verify role, configVersion, execution flags, and generation atomically (T04-F02)
      const liveRole = store.getRole(roleId);
      if (!liveRole) {
        throw new CollaborationError("not_found", `role not found in project: ${roleId}`);
      }
      if ((liveRole.configVersion ?? 1) !== input.expectedConfigVersion) {
        throw new CollaborationError(
          "stale_revision",
          `member '${roleId}' configVersion changed during rebuild: expected ${input.expectedConfigVersion}, actual ${liveRole.configVersion ?? 1}`,
        );
      }
      const liveFlags = getMemberExecutionFlags(store, roleId);
      if (liveFlags.inFlight) {
        throw new CollaborationError("conflict", `cannot rebuild member '${roleId}' while a turn is running or queued`);
      }
      if (liveFlags.hasUnknown) {
        throw new CollaborationError(
          "conflict",
          `cannot rebuild member '${roleId}' while an interrupted_unknown turn awaits acknowledgement`,
        );
      }

      const existing = store.db
        .prepare("SELECT * FROM member_bindings WHERE project_id = ? AND role_id = ?")
        .get(store.projectId, roleId) as Record<string, unknown> | undefined;
      const liveGen = existing ? Number(existing.generation ?? 1) : 0;
      if (liveGen !== input.expectedGeneration) {
        throw new CollaborationError(
          "stale_revision",
          `member '${roleId}' generation CAS conflict: expected ${input.expectedGeneration}, actual ${liveGen}`,
        );
      }

      const backend = effectiveRoleBackend(liveRole);
      const fingerprint = computeRoleFingerprint(liveRole);
      nextGen = liveGen + 1;
      const ts = nowIso();
      let nextReason: string | null = null;
      nextStatus = "ready_without_session";

      if (backend === "none") {
        nextStatus = "blocked";
        nextReason = "no_backend_configured";
      } else if (!probeResult.available) {
        nextStatus = "blocked";
        nextReason = probeResult.reason ?? `backend '${backend}' unavailable`;
      } else {
        const resolvedCaps =
          typeof input.capabilities === "function" ? input.capabilities() : input.capabilities;
        const cfgCheck = isRoleBackendConfigValid(liveRole, resolvedCaps);
        if (!cfgCheck.valid) {
          nextStatus = "blocked";
          nextReason = cfgCheck.reason ?? "invalid_role_config";
        }
      }

      previousSessionId = existing?.session_id == null ? null : String(existing.session_id);

      if (existing) {
        const updateRes = store.db
          .prepare(
            "UPDATE member_bindings SET generation = ?, backend = ?, provider = ?, model = ?, effort = ?, " +
              "member_config_version = ?, member_config_fingerprint = ?, discussion_scope_id = ?, session_id = NULL, " +
              "status = ?, reason = ?, revision = revision + 1, last_checked_at = ?, updated_at = ? " +
              "WHERE project_id = ? AND role_id = ? AND generation = ?",
          )
          .run(
            nextGen,
            backend,
            liveRole.provider ?? null,
            liveRole.model ?? null,
            liveRole.effort ?? null,
            liveRole.configVersion ?? 1,
            fingerprint,
            scope.id,
            nextStatus,
            nextReason,
            ts,
            ts,
            store.projectId,
            roleId,
            liveGen,
          );
        if (Number(updateRes.changes ?? 0) !== 1) {
          throw new CollaborationError("stale_revision", `member '${roleId}' lost rebuild CAS race`);
        }
      } else {
        try {
          store.db
            .prepare(
              "INSERT INTO member_bindings (" +
                "project_id, role_id, generation, backend, provider, model, effort, member_config_version, member_config_fingerprint, " +
                "discussion_scope_id, session_id, status, reason, revision, last_checked_at, created_at, updated_at" +
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?)",
            )
            .run(
              store.projectId,
              roleId,
              nextGen,
              backend,
              liveRole.provider ?? null,
              liveRole.model ?? null,
              liveRole.effort ?? null,
              liveRole.configVersion ?? 1,
              fingerprint,
              scope.id,
              nextStatus,
              nextReason,
              ts,
              ts,
              ts,
            );
        } catch (err) {
          throw new CollaborationError(
            "stale_revision",
            `member '${roleId}' lost initial rebuild CAS race: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      store.db
        .prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
        .run(reqKey, reqFingerprint, JSON.stringify({ ok: true, roleId, generation: nextGen, rebuiltAt: ts }));
    }

    if (!nested) store.db.exec("COMMIT");
  } catch (err) {
    if (!nested) {
      try {
        store.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
    }
    throw err;
  }

  // Only the winning CAS transaction closes the superseded session and retains the consumer
  if (!idempotentReplay) {
    if (previousSessionId) {
      try {
        const providerStore = new ProviderStore(store);
        const sess = providerStore.getSession(previousSessionId);
        if (sess && sess.status === "active") {
          providerStore.closeSession(previousSessionId);
        }
      } catch {
        /* session already closed or missing */
      }
    }
    if (nextStatus === "ready_without_session") {
      retainDiscussionCandidateForConsumer(
        store,
        scope.candidateId,
        scope.taskId,
        scope.roundId,
        `member-binding:${roleId}`,
        `member-binding-retain:${roleId}:g${nextGen}`,
        `active project discussion member binding for role '${roleId}'`,
      );
    }
  }

  const runtime = getMemberRuntimeSnapshot(store);
  const member = runtime.members.find((m) => m.roleId === roleId)!;
  return { member, runtime };
}

export function onMemberConfigOrRoleChanged(
  store: WorkspaceStore,
  roleId: string,
  action: "updated" | "removed",
): void {
  if (store.workspaceMode === "restored-read-only" || !hasMemberSessionTables(store)) return;
  const existing = store.db
    .prepare("SELECT * FROM member_bindings WHERE project_id = ? AND role_id = ?")
    .get(store.projectId, roleId) as Record<string, unknown> | undefined;
  if (!existing) return;

  const ts = nowIso();
  if (action === "removed") {
    store.db
      .prepare(
        "UPDATE member_bindings SET status = 'closed', session_id = NULL, reason = 'member_removed', " +
          "revision = revision + 1, updated_at = ? WHERE project_id = ? AND role_id = ?",
      )
      .run(ts, store.projectId, roleId);
    const scope = getActiveProjectDiscussionScope(store);
    if (scope) {
      releaseDiscussionCandidateConsumer(
        store,
        scope.candidateId,
        `member-binding:${roleId}`,
        `member-binding-release:${roleId}:${ts}`,
      );
    }
    return;
  }

  const role = store.getRole(roleId);
  if (!role) return;
  const backend = effectiveRoleBackend(role);
  const fingerprint = computeRoleFingerprint(role);
  const sameConfig =
    String(existing.backend) === backend &&
    (existing.provider == null ? null : String(existing.provider)) === (role.provider ?? null) &&
    (existing.model == null ? null : String(existing.model)) === (role.model ?? null) &&
    (existing.effort == null ? null : String(existing.effort)) === (role.effort ?? null) &&
    Number(existing.member_config_version ?? 1) === (role.configVersion ?? 1) &&
    (existing.member_config_fingerprint == null ? null : String(existing.member_config_fingerprint)) === fingerprint;

  if (!sameConfig && String(existing.status) !== "unprepared" && String(existing.status) !== "closed") {
    store.db
      .prepare(
        "UPDATE member_bindings SET status = 'rebuild_required', reason = 'member_config_changed', " +
          "revision = revision + 1, updated_at = ? WHERE project_id = ? AND role_id = ?",
      )
      .run(ts, store.projectId, roleId);
  }
}

export function getMemberDiscussionSessionDirective(
  store: WorkspaceStore,
  roleId: string,
  candidateId: string,
): MemberDiscussionSessionDirective {
  const scope = getActiveProjectDiscussionScope(store);
  if (!scope || scope.candidateId !== candidateId || !hasTable(store, "member_bindings")) {
    return {
      isProjectDiscussion: false,
      bindingGeneration: null,
      preferredSessionId: null,
      forceFreshSession: false,
      rebuildReason: null,
    };
  }
  const row = store.db
    .prepare("SELECT * FROM member_bindings WHERE project_id = ? AND role_id = ?")
    .get(store.projectId, roleId) as Record<string, unknown> | undefined;
  if (!row) {
    return {
      isProjectDiscussion: true,
      bindingGeneration: 1,
      preferredSessionId: null,
      forceFreshSession: true,
      rebuildReason: null,
    };
  }
  const gen = Number(row.generation ?? 1);
  const status = String(row.status) as MemberBindingStatus;
  const sessionId = row.session_id == null ? null : String(row.session_id);
  if (sessionId && status === "connected") {
    return {
      isProjectDiscussion: true,
      bindingGeneration: gen,
      preferredSessionId: sessionId,
      forceFreshSession: false,
      rebuildReason: null,
    };
  }
  return {
    isProjectDiscussion: true,
    bindingGeneration: gen,
    preferredSessionId: null,
    forceFreshSession: true,
    rebuildReason: gen > 1 ? "member_session_rebuild" : null,
  };
}

function resolvePersistedGenerationForRequest(
  store: WorkspaceStore,
  roleId: string,
  agentRequestId: string,
): number | null {
  if (!hasTable(store, "collaboration_steps") || !hasTable(store, "collaboration_discussions")) {
    return null;
  }
  const row = store.db
    .prepare(
      "SELECT d.participant_configs_json FROM collaboration_steps s " +
        "JOIN collaboration_discussions d ON d.id = s.discussion_id " +
        "WHERE s.project_id = ? AND s.agent_request_id = ? AND s.role_id = ? LIMIT 1",
    )
    .get(store.projectId, agentRequestId, roleId) as { participant_configs_json?: string } | undefined;
  if (!row?.participant_configs_json) return null;
  try {
    const parsed = JSON.parse(row.participant_configs_json) as Array<{
      roleId?: unknown;
      memberGeneration?: unknown;
    }>;
    if (!Array.isArray(parsed)) return null;
    const entry = parsed.find((c) => c && c.roleId === roleId);
    if (entry && typeof entry.memberGeneration === "number" && Number.isInteger(entry.memberGeneration) && entry.memberGeneration >= 1) {
      return entry.memberGeneration;
    }
  } catch {
    /* ignore malformed json */
  }
  return null;
}

export function bindMemberSessionFromAttempt(
  store: WorkspaceStore,
  input: {
    roleId: string;
    candidateId: string;
    jobId?: string | null;
    attemptId?: string | null;
    agentRequestId?: string | null;
    sessionId?: string | null;
    turnId?: string | null;
    expectedGeneration?: number | null;
    outcome: "succeeded" | "unknown" | "failed";
    reason?: string | null;
  },
): boolean {
  if (store.workspaceMode === "restored-read-only" || !hasMemberSessionTables(store)) return false;
  if (!hasTable(store, "agent_attempts") || !hasTable(store, "agent_requests") || !hasTable(store, "run_queue_jobs")) {
    return false;
  }
  const scope = getActiveProjectDiscussionScope(store);
  if (!scope || scope.candidateId !== input.candidateId) return false;

  const role = store.getRole(input.roleId);
  if (!role) return false;
  const backend = effectiveRoleBackend(role);
  const fingerprint = computeRoleFingerprint(role);
  const ts = nowIso();

  // T04-F03: Resolve authoritative persisted attempt row from host SQLite (never trust caller strings alone)
  let attemptRow: Record<string, unknown> | undefined;
  if (input.attemptId) {
    attemptRow = store.db
      .prepare("SELECT * FROM agent_attempts WHERE id = ? AND project_id = ?")
      .get(input.attemptId, store.projectId) as Record<string, unknown> | undefined;
  } else if (input.jobId) {
    attemptRow = store.db
      .prepare("SELECT * FROM agent_attempts WHERE job_id = ? AND project_id = ? ORDER BY attempt DESC LIMIT 1")
      .get(input.jobId, store.projectId) as Record<string, unknown> | undefined;
  } else if (input.agentRequestId) {
    attemptRow = store.db
      .prepare("SELECT * FROM agent_attempts WHERE agent_request_id = ? AND project_id = ? ORDER BY attempt DESC LIMIT 1")
      .get(input.agentRequestId, store.projectId) as Record<string, unknown> | undefined;
  } else if (input.sessionId && input.turnId) {
    attemptRow = store.db
      .prepare("SELECT * FROM agent_attempts WHERE session_id = ? AND turn_id = ? AND project_id = ? ORDER BY attempt DESC LIMIT 1")
      .get(input.sessionId, input.turnId, store.projectId) as Record<string, unknown> | undefined;
  }

  // Verify persisted request and job facts
  let reqRow: Record<string, unknown> | undefined;
  let jobRow: Record<string, unknown> | undefined;
  if (attemptRow) {
    reqRow = store.db
      .prepare("SELECT * FROM agent_requests WHERE id = ? AND project_id = ?")
      .get(String(attemptRow.agent_request_id), store.projectId) as Record<string, unknown> | undefined;
    jobRow = store.db
      .prepare("SELECT * FROM run_queue_jobs WHERE id = ? AND project_id = ?")
      .get(String(attemptRow.job_id), store.projectId) as Record<string, unknown> | undefined;
  } else if (input.jobId) {
    jobRow = store.db
      .prepare("SELECT * FROM run_queue_jobs WHERE id = ? AND project_id = ?")
      .get(input.jobId, store.projectId) as Record<string, unknown> | undefined;
    if (jobRow?.agent_request_id) {
      reqRow = store.db
        .prepare("SELECT * FROM agent_requests WHERE id = ? AND project_id = ?")
        .get(String(jobRow.agent_request_id), store.projectId) as Record<string, unknown> | undefined;
    }
  } else if (input.agentRequestId) {
    reqRow = store.db
      .prepare("SELECT * FROM agent_requests WHERE id = ? AND project_id = ?")
      .get(input.agentRequestId, store.projectId) as Record<string, unknown> | undefined;
  }

  if (!reqRow) return false;

  // T04-F03: Cross-consistency check — EVERY explicitly supplied receipt identifier must agree with the
  // SAME persisted attempt, request, and job (never resolve one by priority and ignore conflicting others).
  if (input.attemptId != null) {
    if (!attemptRow || String(attemptRow.id) !== input.attemptId) {
      return false;
    }
  }
  if (input.jobId != null) {
    if (!jobRow || String(jobRow.id) !== input.jobId) {
      return false;
    }
    if (attemptRow && String(attemptRow.job_id) !== input.jobId) {
      return false;
    }
  }
  if (input.agentRequestId != null) {
    if (String(reqRow.id) !== input.agentRequestId) {
      return false;
    }
    if (attemptRow && String(attemptRow.agent_request_id) !== input.agentRequestId) {
      return false;
    }
    if (jobRow && String(jobRow.agent_request_id ?? "") !== input.agentRequestId) {
      return false;
    }
  }
  if (attemptRow && jobRow) {
    if (
      String(attemptRow.job_id) !== String(jobRow.id) ||
      String(jobRow.agent_request_id ?? "") !== String(attemptRow.agent_request_id)
    ) {
      return false;
    }
  }
  if (input.sessionId != null && attemptRow && String(attemptRow.session_id ?? "") !== input.sessionId) {
    return false;
  }
  if (input.turnId != null && attemptRow && String(attemptRow.turn_id ?? "").trim() !== input.turnId.trim()) {
    return false;
  }
  if (
    String(reqRow.role_id) !== role.id ||
    String(reqRow.candidate_id) !== scope.candidateId ||
    String(reqRow.task_id) !== scope.taskId ||
    String(reqRow.round_id) !== scope.roundId ||
    String(reqRow.purpose) !== "planning" ||
    String(reqRow.backend) !== backend ||
    (reqRow.provider == null ? null : String(reqRow.provider)) !== (role.provider ?? null) ||
    (role.model !== null && String(reqRow.model) !== role.model) ||
    (reqRow.effort == null ? null : String(reqRow.effort)) !== (role.effort ?? null) ||
    Number(reqRow.member_config_version ?? 1) !== (role.configVersion ?? 1) ||
    (reqRow.member_config_fingerprint == null ? null : String(reqRow.member_config_fingerprint)) !== fingerprint
  ) {
    return false;
  }

  // T04-F03: Resolve authoritative expectedGeneration; never treat missing generation as wildcard
  const resolvedExpectedGen =
    typeof input.expectedGeneration === "number" && Number.isInteger(input.expectedGeneration) && input.expectedGeneration >= 1
      ? input.expectedGeneration
      : resolvePersistedGenerationForRequest(store, role.id, String(reqRow.id));
  if (resolvedExpectedGen === null) {
    return false;
  }

  let existing = store.db
    .prepare("SELECT * FROM member_bindings WHERE project_id = ? AND role_id = ?")
    .get(store.projectId, input.roleId) as Record<string, unknown> | undefined;

  if (!existing) {
    if (resolvedExpectedGen !== 1) return false;
    store.db
      .prepare(
        "INSERT OR IGNORE INTO member_bindings (" +
          "project_id, role_id, generation, backend, provider, model, effort, member_config_version, member_config_fingerprint, " +
          "discussion_scope_id, session_id, status, reason, revision, last_checked_at, created_at, updated_at" +
          ") VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NULL, 'ready_without_session', NULL, 1, ?, ?, ?)",
      )
      .run(
        store.projectId,
        role.id,
        backend,
        role.provider ?? null,
        role.model ?? null,
        role.effort ?? null,
        role.configVersion ?? 1,
        fingerprint,
        scope.id,
        ts,
        ts,
        ts,
      );
    existing = store.db
      .prepare("SELECT * FROM member_bindings WHERE project_id = ? AND role_id = ?")
      .get(store.projectId, input.roleId) as Record<string, unknown> | undefined;
    if (!existing) return false;
  }

  const currentGen = Number(existing.generation ?? 1);
  if (resolvedExpectedGen !== currentGen) {
    return false;
  }

  if (input.outcome === "unknown") {
    const attemptIsUnknown = attemptRow ? String(attemptRow.state) === "interrupted_unknown" : false;
    const jobIsUnknown = jobRow ? String(jobRow.state) === "interrupted_unknown" : false;
    if (!attemptIsUnknown && !jobIsUnknown) {
      return false;
    }
    const res = store.db
      .prepare(
        "UPDATE member_bindings SET status = 'unknown', reason = ?, revision = revision + 1, updated_at = ? " +
          "WHERE project_id = ? AND role_id = ? AND generation = ?",
      )
      .run(input.reason ?? "attempt_interrupted_unknown", ts, store.projectId, input.roleId, currentGen);
    return Number(res.changes ?? 0) === 1;
  }

  if (input.outcome !== "succeeded") {
    return false;
  }
  if (!attemptRow || !jobRow) {
    return false;
  }
  if (String(attemptRow.state) !== "succeeded" || String(jobRow.state) !== "succeeded") {
    return false;
  }
  if (String(jobRow.agent_request_id ?? "") !== String(reqRow.id)) {
    return false;
  }
  const actualSessionId = typeof attemptRow.session_id === "string" ? attemptRow.session_id.trim() : "";
  const actualTurnId = typeof attemptRow.turn_id === "string" ? attemptRow.turn_id.trim() : "";
  if (actualSessionId.length === 0 || actualTurnId.length === 0) {
    return false;
  }
  if (input.sessionId && input.sessionId !== actualSessionId) {
    return false;
  }
  if (input.turnId && input.turnId.trim() !== actualTurnId) {
    return false;
  }

  const check = validateBoundNativeSession(
    store,
    role,
    actualSessionId,
    scope.candidateId,
    backend,
    fingerprint,
  );
  if (!check.valid) {
    return false;
  }

  const res = store.db
    .prepare(
      "UPDATE member_bindings SET session_id = ?, status = 'connected', reason = NULL, " +
        "revision = revision + 1, updated_at = ? " +
        "WHERE project_id = ? AND role_id = ? AND generation = ?",
    )
    .run(check.sessionId, ts, store.projectId, input.roleId, currentGen);

  if (Number(res.changes ?? 0) === 1) {
    store.db.prepare("UPDATE agent_sessions SET binding_generation = ? WHERE id = ? AND project_id = ?")
      .run(currentGen, actualSessionId, store.projectId);
    retainDiscussionCandidateForConsumer(
      store,
      scope.candidateId,
      scope.taskId,
      scope.roundId,
      `member-binding:${role.id}`,
      `member-binding-retain:${role.id}:g${currentGen}`,
      `active project discussion member binding for role '${role.id}'`,
    );
    return true;
  }
  return false;
}
