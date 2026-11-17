import { randomUUID } from "node:crypto";
import { isResourceClaimedByPendingCleanup, readAllStoredResources } from "../memory/resource-store.ts";
import type { WorkspaceStore } from "./project-store.ts";
import { assertWorkspaceIntact, getCandidate, readCandidateState, WorkspaceError } from "./candidates.ts";

export interface AcquireLeaseRequest {
  candidateId: string;
  ownerId: string;
  operationId: string;
}

export interface WriteLeaseRecord {
  leaseId: string;
  projectId: string;
  candidateId: string;
  ownerId: string;
  operationId: string;
  generation: number;
  state: "held";
  ownerPid: number;
  acquiredAt: string;
}

export interface ReleaseLeaseRequest {
  leaseId: string;
  projectId?: string;
  candidateId: string;
  ownerId: string;
  operationId?: string;
  generation: number;
  state?: string;
  ownerPid?: number;
  acquiredAt?: string;
}

interface StoredLeaseRecord {
  leaseId: string;
  projectId: string;
  candidateId: string;
  ownerId: string;
  operationId: string;
  generation: number;
  state: "held" | "released";
  ownerPid: number;
  acquiredAt: string;
  releasedAt: string | null;
}

interface ProjectLeaseState {
  lastGeneration: number;
  heldLeaseId: string | null;
}

const INTERNAL_LEASE_PROJECT_PREFIX = "__pa_internal__:lease_project:";
const INTERNAL_LEASE_ID_PREFIX = "__pa_internal__:lease_id:";
const INTERNAL_LEASE_OP_PREFIX = "__pa_internal__:lease_op:";

function now(): string {
  return new Date().toISOString();
}

function readInternalJson<T>(workspace: WorkspaceStore, key: string): T | null {
  const row = workspace.db.prepare("SELECT result FROM requests WHERE key = ?").get(key) as
    | { result: string }
    | undefined;
  if (!row) return null;
  return JSON.parse(row.result) as T;
}

function writeInternalJson(workspace: WorkspaceStore, key: string, value: unknown): void {
  workspace.db
    .prepare(
      "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
    )
    .run(key, "internal", JSON.stringify(value));
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new WorkspaceError("INVALID_INPUT", `${field} must be a string`);
  }
  if (value.length === 0 || value.length > 128 || value.trim().length === 0 || value.trim() !== value) {
    throw new WorkspaceError("INVALID_INPUT", `${field} must be a non-empty trimmed string up to 128 chars`);
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new WorkspaceError("INVALID_INPUT", `${field} contains control characters`);
  }
  return value;
}

function validateAcquireRequest(request: unknown): AcquireLeaseRequest {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new WorkspaceError("INVALID_INPUT", "acquire lease request must be an object");
  }
  const record = request as Record<string, unknown>;
  const allowed = new Set(["candidateId", "ownerId", "operationId"]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new WorkspaceError("INVALID_INPUT", `unexpected field in acquire lease request: ${key}`);
    }
  }
  return {
    candidateId: assertNonEmptyString(record.candidateId, "candidateId"),
    ownerId: assertNonEmptyString(record.ownerId, "ownerId"),
    operationId: assertNonEmptyString(record.operationId, "operationId"),
  };
}

function validateReleaseRequest(lease: unknown): ReleaseLeaseRequest {
  if (!lease || typeof lease !== "object" || Array.isArray(lease)) {
    throw new WorkspaceError("INVALID_INPUT", "release lease input must be an object");
  }
  const record = lease as Record<string, unknown>;
  const allowed = new Set([
    "leaseId",
    "projectId",
    "candidateId",
    "ownerId",
    "operationId",
    "generation",
    "state",
    "ownerPid",
    "acquiredAt",
  ]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new WorkspaceError("INVALID_INPUT", `unexpected field in release lease input: ${key}`);
    }
  }
  const leaseId = assertNonEmptyString(record.leaseId, "leaseId");
  const candidateId = assertNonEmptyString(record.candidateId, "candidateId");
  const ownerId = assertNonEmptyString(record.ownerId, "ownerId");
  if (typeof record.generation !== "number" || !Number.isSafeInteger(record.generation) || record.generation <= 0) {
    throw new WorkspaceError("INVALID_INPUT", "generation must be a positive integer");
  }
  const projectId =
    record.projectId === undefined ? undefined : assertNonEmptyString(record.projectId, "projectId");
  const operationId =
    record.operationId === undefined ? undefined : assertNonEmptyString(record.operationId, "operationId");
  if (record.state !== undefined && typeof record.state !== "string") {
    throw new WorkspaceError("INVALID_INPUT", "state must be a string");
  }
  if (record.ownerPid !== undefined && (typeof record.ownerPid !== "number" || !Number.isInteger(record.ownerPid))) {
    throw new WorkspaceError("INVALID_INPUT", "ownerPid must be an integer");
  }
  if (record.acquiredAt !== undefined && typeof record.acquiredAt !== "string") {
    throw new WorkspaceError("INVALID_INPUT", "acquiredAt must be a string");
  }
  return {
    leaseId,
    projectId,
    candidateId,
    ownerId,
    operationId,
    generation: record.generation,
    state: record.state as string | undefined,
    ownerPid: record.ownerPid as number | undefined,
    acquiredAt: record.acquiredAt as string | undefined,
  };
}

function storedToLease(stored: StoredLeaseRecord): WriteLeaseRecord {
  return {
    leaseId: stored.leaseId,
    projectId: stored.projectId,
    candidateId: stored.candidateId,
    ownerId: stored.ownerId,
    operationId: stored.operationId,
    generation: stored.generation,
    state: "held",
    ownerPid: stored.ownerPid,
    acquiredAt: stored.acquiredAt,
  };
}

async function runAtomic<T>(workspace: WorkspaceStore, fn: () => T): Promise<T> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    let inTx = false;
    try {
      workspace.db.exec("BEGIN IMMEDIATE");
      inTx = true;
      const result = fn();
      workspace.db.exec("COMMIT");
      inTx = false;
      return result;
    } catch (error) {
      if (inTx) {
        try {
          workspace.db.exec("ROLLBACK");
        } catch {
          /* already rolled back */
        }
      }
      if (error instanceof WorkspaceError) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (/locked|busy/i.test(message) && attempt < 24) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 15 + attempt * 10));
        continue;
      }
      throw error;
    }
  }
  throw new WorkspaceError("LEASE_HELD", "database lock contention while acquiring write lease");
}

export async function acquireWriteLease(
  workspace: WorkspaceStore,
  request: AcquireLeaseRequest,
): Promise<WriteLeaseRecord> {
  assertWorkspaceIntact(workspace);
  workspace.assertWritable("acquireWriteLease");
  const parsed = validateAcquireRequest(request);
  const candidate = await getCandidate(workspace, parsed.candidateId);
  if (candidate.materialsCleaned) {
    throw new WorkspaceError("REQUEST_CONFLICT", "candidate materials have already been cleaned");
  }

  return runAtomic(workspace, () => {
    const candidateRes = readAllStoredResources(workspace).find(
      (r) => r.kind === "candidate" && r.producerId === parsed.candidateId,
    );
    if (candidateRes) {
      if (isResourceClaimedByPendingCleanup(workspace, candidateRes.resourceId, candidateRes.path)) {
        throw new WorkspaceError("RESOURCE_BUSY", "candidate is currently claimed by an active cleanup operation");
      }
      if (candidateRes.cleanupState === "cleaned") {
        throw new WorkspaceError("REQUEST_CONFLICT", "candidate materials have already been cleaned");
      }
    }
    const projectKey = `${INTERNAL_LEASE_PROJECT_PREFIX}${workspace.projectId}`;
    const projectState = readInternalJson<ProjectLeaseState>(workspace, projectKey);
    const held =
      projectState?.heldLeaseId
        ? readInternalJson<StoredLeaseRecord>(
            workspace,
            `${INTERNAL_LEASE_ID_PREFIX}${projectState.heldLeaseId}`,
          )
        : null;

    if (held && held.state === "held" && held.projectId === workspace.projectId) {
      if (held.operationId === parsed.operationId) {
        if (held.candidateId === parsed.candidateId && held.ownerId === parsed.ownerId) {
          return storedToLease(held);
        }
        throw new WorkspaceError("REQUEST_CONFLICT", "lease operationId reused with different parameters");
      }
      throw new WorkspaceError("LEASE_HELD", "a write lease is already held for this workspace");
    }

    const opKey = `${INTERNAL_LEASE_OP_PREFIX}${parsed.operationId}`;
    const previousOp = readInternalJson<{ leaseId: string }>(workspace, opKey);
    if (previousOp) {
      throw new WorkspaceError("REQUEST_CONFLICT", "lease operationId was already used");
    }

    const candidateState = readCandidateState(workspace, parsed.candidateId);
    if (!candidateState) {
      throw new WorkspaceError("NOT_FOUND", `candidate not found: ${parsed.candidateId}`);
    }
    if (candidateState.projectId !== workspace.projectId) {
      throw new WorkspaceError("IDENTITY_MISMATCH", "candidate does not belong to this project");
    }
    if (candidateState.state !== "ready") {
      throw new WorkspaceError("INCOMPLETE", "candidate is not ready");
    }

    const generation = (projectState?.lastGeneration ?? 0) + 1;
    const leaseId = randomUUID();
    const acquiredAt = now();
    const ownerPid = process.pid;

    const stored: StoredLeaseRecord = {
      leaseId,
      projectId: workspace.projectId,
      candidateId: parsed.candidateId,
      ownerId: parsed.ownerId,
      operationId: parsed.operationId,
      generation,
      state: "held",
      ownerPid,
      acquiredAt,
      releasedAt: null,
    };

    writeInternalJson(workspace, `${INTERNAL_LEASE_ID_PREFIX}${leaseId}`, stored);
    writeInternalJson(workspace, opKey, { leaseId });
    writeInternalJson(workspace, projectKey, {
      lastGeneration: generation,
      heldLeaseId: leaseId,
    } satisfies ProjectLeaseState);

    return storedToLease(stored);
  });
}

export async function releaseWriteLease(
  workspace: WorkspaceStore,
  lease: ReleaseLeaseRequest,
): Promise<{ released: true }> {
  assertWorkspaceIntact(workspace);
  workspace.assertWritable("releaseWriteLease");
  const parsed = validateReleaseRequest(lease);
  if (parsed.projectId !== undefined && parsed.projectId !== workspace.projectId) {
    throw new WorkspaceError("LEASE_MISMATCH", "lease projectId does not match bound workspace");
  }
  if (parsed.state !== undefined && parsed.state !== "held") {
    throw new WorkspaceError("LEASE_MISMATCH", "lease state is not held");
  }

  return runAtomic(workspace, () => {
    const projectKey = `${INTERNAL_LEASE_PROJECT_PREFIX}${workspace.projectId}`;
    const projectState = readInternalJson<ProjectLeaseState>(workspace, projectKey);
    const held =
      projectState?.heldLeaseId
        ? readInternalJson<StoredLeaseRecord>(
            workspace,
            `${INTERNAL_LEASE_ID_PREFIX}${projectState.heldLeaseId}`,
          )
        : null;

    if (held && held.state === "held" && held.projectId === workspace.projectId) {
      const matchesHeld =
        held.projectId === workspace.projectId &&
        held.leaseId === parsed.leaseId &&
        held.candidateId === parsed.candidateId &&
        held.ownerId === parsed.ownerId &&
        held.generation === parsed.generation &&
        (parsed.operationId === undefined || held.operationId === parsed.operationId);

      if (!matchesHeld) {
        throw new WorkspaceError("LEASE_MISMATCH", "lease tuple does not match currently held lease");
      }

      const updated: StoredLeaseRecord = {
        ...held,
        state: "released",
        releasedAt: now(),
      };
      writeInternalJson(workspace, `${INTERNAL_LEASE_ID_PREFIX}${held.leaseId}`, updated);
      writeInternalJson(workspace, projectKey, {
        lastGeneration: projectState?.lastGeneration ?? held.generation,
        heldLeaseId: null,
      } satisfies ProjectLeaseState);

      return { released: true as const };
    }

    const lastGeneration = projectState?.lastGeneration ?? 0;
    const existing = readInternalJson<StoredLeaseRecord>(
      workspace,
      `${INTERNAL_LEASE_ID_PREFIX}${parsed.leaseId}`,
    );

    if (
      existing &&
      existing.projectId === workspace.projectId &&
      existing.state === "released" &&
      existing.candidateId === parsed.candidateId &&
      existing.ownerId === parsed.ownerId &&
      existing.generation === parsed.generation &&
      (parsed.operationId === undefined || existing.operationId === parsed.operationId) &&
      lastGeneration === parsed.generation
    ) {
      return { released: true as const };
    }

    throw new WorkspaceError("LEASE_MISMATCH", "lease is stale, unknown, or already superseded");
  });
}

export async function readWriteLease(workspace: WorkspaceStore): Promise<WriteLeaseRecord | null> {
  assertWorkspaceIntact(workspace);
  if (workspace.workspaceMode === "restored-read-only") return null;
  const projectKey = `${INTERNAL_LEASE_PROJECT_PREFIX}${workspace.projectId}`;
  const projectState = readInternalJson<ProjectLeaseState>(workspace, projectKey);
  if (!projectState?.heldLeaseId) return null;
  const held = readInternalJson<StoredLeaseRecord>(
    workspace,
    `${INTERNAL_LEASE_ID_PREFIX}${projectState.heldLeaseId}`,
  );
  if (!held || held.state !== "held" || held.projectId !== workspace.projectId) {
    return null;
  }
  return storedToLease(held);
}

export function inspectProjectLeaseStrict(workspace: WorkspaceStore): {
  corrupt: boolean;
  held: WriteLeaseRecord | null;
  candidateId: string | null;
} {
  assertWorkspaceIntact(workspace);
  if (workspace.workspaceMode === "restored-read-only") {
    return { corrupt: false, held: null, candidateId: null };
  }
  const row = workspace.db
    .prepare("SELECT result FROM requests WHERE key = ?")
    .get(`${INTERNAL_LEASE_PROJECT_PREFIX}${workspace.projectId}`) as { result?: unknown } | undefined;
  if (!row) {
    return { corrupt: false, held: null, candidateId: null };
  }
  if (typeof row.result !== "string") {
    return { corrupt: true, held: null, candidateId: null };
  }
  let projectState: { heldLeaseId?: unknown };
  try {
    projectState = JSON.parse(row.result) as { heldLeaseId?: unknown };
  } catch {
    return { corrupt: true, held: null, candidateId: null };
  }
  if (!projectState || typeof projectState !== "object" || Array.isArray(projectState)) {
    return { corrupt: true, held: null, candidateId: null };
  }
  if (projectState.heldLeaseId === null || projectState.heldLeaseId === undefined) {
    return { corrupt: false, held: null, candidateId: null };
  }
  if (typeof projectState.heldLeaseId !== "string" || projectState.heldLeaseId.length === 0) {
    return { corrupt: true, held: null, candidateId: null };
  }
  const leaseRow = workspace.db
    .prepare("SELECT result FROM requests WHERE key = ?")
    .get(`${INTERNAL_LEASE_ID_PREFIX}${projectState.heldLeaseId}`) as { result?: unknown } | undefined;
  if (!leaseRow || typeof leaseRow.result !== "string") {
    return { corrupt: true, held: null, candidateId: null };
  }
  let held: StoredLeaseRecord;
  try {
    held = JSON.parse(leaseRow.result) as StoredLeaseRecord;
  } catch {
    return { corrupt: true, held: null, candidateId: null };
  }
  if (
    !held ||
    typeof held !== "object" ||
    Array.isArray(held) ||
    held.projectId !== workspace.projectId ||
    typeof held.candidateId !== "string" ||
    held.candidateId.length === 0
  ) {
    return { corrupt: true, held: null, candidateId: null };
  }
  if (held.state === "held") {
    return { corrupt: false, held: storedToLease(held), candidateId: held.candidateId };
  }
  if (held.state === "released") {
    return { corrupt: false, held: null, candidateId: null };
  }
  return { corrupt: true, held: null, candidateId: null };
}
