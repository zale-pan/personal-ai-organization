import fs from "node:fs";
import { join, resolve } from "node:path";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import {
  assertBoundedString,
  assertWorkspaceValid,
  captureRootIdentity,
  inspectControlledPathSafety,
  readAllStoredResources,
  readStoredResource,
  ResourceError,
  sameRootIdentity,
  toPublicResource,
  validateControlledPathSyntax,
  type ResourceRecord,
  type StoredResourceRecord,
} from "./resource-store.ts";

export type ResourcePresence =
  | "present"
  | "expected"
  | "missing"
  | "cleaned"
  | "unsafe"
  | "identity_changed"
  | "unknown";

export type CleanupDecision = "blocked" | "needs_closure";

export interface StorageEntry extends ResourceRecord {
  presence: ResourcePresence;
  logicalBytes: number | null;
  canDelete: false;
  decision: CleanupDecision;
  reasons: string[];
}

export interface StorageSnapshot {
  projectId: string;
  scope: "registered_only";
  entries: StorageEntry[];
  totals: {
    registeredPathBytes: number;
    logicalReferencedBytes: number;
    allocatedBytes: null;
  };
  scan: {
    files: number;
    directories: number;
    contentBytesRead: 0;
    hashedBytes: 0;
    copiedBytes: 0;
  };
  protectedPaths: Array<{ path: string; reason: string }>;
  unregisteredBytes: null;
}

export interface PreviewCleanupRequest {
  resourceIds: string[];
}

interface DiskInspection {
  presence: ResourcePresence;
  logicalBytes: number | null;
  extraReason?: string;
  files?: Array<{ relPath: string; size: number }>;
}

const LEASE_PROJECT_PREFIX = "__pa_internal__:lease_project:";
const LEASE_ID_PREFIX = "__pa_internal__:lease_id:";
const CANDIDATE_ID_PREFIX = "__pa_internal__:candidate_id:";

function addReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason);
  }
}

function readHeldLeaseInfo(workspace: WorkspaceStore): { candidateId: string | null; corrupt: boolean } {
  const projRow = workspace.db
    .prepare("SELECT result FROM requests WHERE key = ?")
    .get(`${LEASE_PROJECT_PREFIX}${workspace.projectId}`) as { result?: unknown } | undefined;
  if (!projRow) {
    return { candidateId: null, corrupt: false };
  }
  if (typeof projRow.result !== "string") {
    return { candidateId: null, corrupt: true };
  }
  let projState: { heldLeaseId?: unknown };
  try {
    projState = JSON.parse(projRow.result) as { heldLeaseId?: unknown };
  } catch {
    return { candidateId: null, corrupt: true };
  }
  if (!projState || typeof projState !== "object" || Array.isArray(projState)) {
    return { candidateId: null, corrupt: true };
  }
  if (projState.heldLeaseId === null || projState.heldLeaseId === undefined) {
    return { candidateId: null, corrupt: false };
  }
  if (typeof projState.heldLeaseId !== "string" || projState.heldLeaseId.length === 0) {
    return { candidateId: null, corrupt: true };
  }
  const leaseRow = workspace.db
    .prepare("SELECT result FROM requests WHERE key = ?")
    .get(`${LEASE_ID_PREFIX}${projState.heldLeaseId}`) as { result?: unknown } | undefined;
  if (!leaseRow || typeof leaseRow.result !== "string") {
    return { candidateId: null, corrupt: true };
  }
  let lease: { projectId?: unknown; candidateId?: unknown; state?: unknown };
  try {
    lease = JSON.parse(leaseRow.result) as { projectId?: unknown; candidateId?: unknown; state?: unknown };
  } catch {
    return { candidateId: null, corrupt: true };
  }
  if (!lease || typeof lease !== "object" || Array.isArray(lease) || lease.projectId !== workspace.projectId) {
    return { candidateId: null, corrupt: true };
  }
  if (lease.state === "held") {
    if (typeof lease.candidateId !== "string" || lease.candidateId.length === 0) {
      return { candidateId: null, corrupt: true };
    }
    return { candidateId: lease.candidateId, corrupt: false };
  }
  if (lease.state === "released" || lease.state === "expired" || lease.state === "revoked") {
    return { candidateId: null, corrupt: false };
  }
  return { candidateId: null, corrupt: true };
}

function measureDirectorySubtree(
  rootAbs: string,
  rootRel: string,
  scanTotals: { files: number; directories: number },
): DiskInspection {
  const queue: Array<{ abs: string; rel: string }> = [{ abs: rootAbs, rel: rootRel }];
  let totalBytes = 0;
  const files: Array<{ relPath: string; size: number }> = [];

  while (queue.length > 0) {
    const current = queue.pop()!;
    scanTotals.directories += 1;

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(current.abs, { withFileTypes: true });
    } catch {
      return { presence: "unknown", logicalBytes: null };
    }

    for (const dirent of dirents) {
      const childAbs = join(current.abs, dirent.name);
      const childRel = `${current.rel}/${dirent.name}`;
      if (dirent.isSymbolicLink()) {
        return { presence: "unsafe", logicalBytes: null };
      }

      let childStat: fs.BigIntStats;
      try {
        childStat = fs.lstatSync(childAbs, { bigint: true });
      } catch {
        return { presence: "unknown", logicalBytes: null };
      }

      if (childStat.isSymbolicLink()) {
        return { presence: "unsafe", logicalBytes: null };
      }

      if (childStat.isDirectory()) {
        let realChild: string;
        try {
          realChild = fs.realpathSync.native(childAbs);
        } catch {
          return { presence: "unsafe", logicalBytes: null };
        }
        if (realChild !== resolve(childAbs)) {
          return { presence: "unsafe", logicalBytes: null };
        }
        queue.push({ abs: childAbs, rel: childRel });
      } else if (childStat.isFile()) {
        const size = Number(childStat.size);
        scanTotals.files += 1;
        totalBytes += size;
        files.push({ relPath: childRel, size });
      } else {
        return { presence: "unknown", logicalBytes: null };
      }
    }
  }

  return { presence: "present", logicalBytes: totalBytes, files };
}

function inspectResourceDisk(
  workspace: WorkspaceStore,
  record: StoredResourceRecord,
  scanCache: Map<string, DiskInspection>,
  scanTotals: { files: number; directories: number },
): DiskInspection {
  const cached = scanCache.get(record.path);
  if (cached) {
    return cached;
  }

  let normalizedPath: string;
  try {
    normalizedPath = validateControlledPathSyntax(record.path, record.kind, record.producerId);
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    const res: DiskInspection = {
      presence: code === "PATH_UNSAFE" ? "unsafe" : "identity_changed",
      logicalBytes: null,
      extraReason: code === "PATH_UNSAFE" ? "PATH_UNSAFE" : "IDENTITY_MISMATCH",
    };
    scanCache.set(record.path, res);
    return res;
  }

  let safety: ReturnType<typeof inspectControlledPathSafety>;
  try {
    safety = inspectControlledPathSafety(workspace.root, normalizedPath);
  } catch {
    const res: DiskInspection = { presence: "unsafe", logicalBytes: null };
    scanCache.set(record.path, res);
    return res;
  }

  if (record.cleanupState === "cleaned") {
    if (!safety.targetStat) {
      const res: DiskInspection = { presence: "cleaned", logicalBytes: 0, files: [] };
      scanCache.set(record.path, res);
      return res;
    }
    const res: DiskInspection = { presence: "identity_changed", logicalBytes: null };
    scanCache.set(record.path, res);
    return res;
  }

  if (!safety.targetStat) {
    const res: DiskInspection = {
      presence: record.materialized ? "missing" : "expected",
      logicalBytes: null,
    };
    scanCache.set(record.path, res);
    return res;
  }

  if (!record.materialized) {
    const res: DiskInspection = { presence: "unknown", logicalBytes: null };
    scanCache.set(record.path, res);
    return res;
  }

  const currentIdentity = captureRootIdentity(safety.targetStat);
  if (!sameRootIdentity(record.rootIdentity, currentIdentity)) {
    const res: DiskInspection = { presence: "identity_changed", logicalBytes: null };
    scanCache.set(record.path, res);
    return res;
  }

  let measured: DiskInspection;
  if (safety.targetStat.isFile()) {
    const size = Number(safety.targetStat.size);
    scanTotals.files += 1;
    measured = {
      presence: "present",
      logicalBytes: size,
      files: [{ relPath: normalizedPath, size }],
    };
  } else if (safety.targetStat.isDirectory()) {
    measured = measureDirectorySubtree(safety.targetAbs, normalizedPath, scanTotals);
  } else {
    measured = { presence: "unknown", logicalBytes: null };
  }

  scanCache.set(record.path, measured);
  return measured;
}

function collectProducerReasons(
  workspace: WorkspaceStore,
  record: StoredResourceRecord,
  leaseInfo: { candidateId: string | null; corrupt: boolean },
  reasons: string[],
): void {
  if (record.kind === "candidate") {
    const row = workspace.db
      .prepare("SELECT result FROM requests WHERE key = ?")
      .get(`${CANDIDATE_ID_PREFIX}${record.producerId}`) as { result?: unknown } | undefined;
    if (!row || typeof row.result !== "string") {
      addReason(reasons, "IDENTITY_MISMATCH");
    } else {
      try {
        const cand = JSON.parse(row.result) as { projectId?: unknown; candidateId?: unknown };
        if (cand.projectId !== workspace.projectId || cand.candidateId !== record.producerId) {
          addReason(reasons, "IDENTITY_MISMATCH");
        }
      } catch {
        addReason(reasons, "IDENTITY_MISMATCH");
      }
    }
    if (record.cleanupState !== "cleaned") {
      addReason(reasons, "UNAPPLIED_CANDIDATE");
    }
    if (leaseInfo.corrupt) {
      addReason(reasons, "STATE_UNKNOWN");
    } else if (leaseInfo.candidateId === record.producerId) {
      addReason(reasons, "HELD_LEASE");
    }
    return;
  }

  if (record.kind === "run") {
    const row = workspace.db
      .prepare("SELECT state FROM runs WHERE id = ? AND project_id = ?")
      .get(record.producerId, workspace.projectId) as { state?: unknown } | undefined;
    if (!row || typeof row.state !== "string") {
      addReason(reasons, "STATE_UNKNOWN");
      return;
    }
    if (row.state === "created" || row.state === "starting" || row.state === "running") {
      addReason(reasons, "ACTIVE_RUN");
    } else if (row.state === "interrupted_unknown") {
      addReason(reasons, "UNKNOWN_RUN");
    }
  }
}

function buildSnapshot(workspace: WorkspaceStore, records: StoredResourceRecord[]): StorageSnapshot {
  const sortedRecords = [...records].sort((a, b) =>
    a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0,
  );
  const leaseInfo = readHeldLeaseInfo(workspace);
  const scanCache = new Map<string, DiskInspection>();
  const scanTotals = { files: 0, directories: 0 };

  const entries: StorageEntry[] = [];
  const countedFiles = new Map<string, number>();
  const countedPaths = new Set<string>();
  let registeredPathBytes = 0;
  let logicalReferencedBytes = 0;

  for (const record of sortedRecords) {
    const disk = inspectResourceDisk(workspace, record, scanCache, scanTotals);
    const reasons: string[] = [];

    const activeConsumers = record.consumers.filter((c) => c.state === "active").length;
    if (activeConsumers > 0) {
      addReason(reasons, "CONSUMERS_ACTIVE");
    }

    collectProducerReasons(workspace, record, leaseInfo, reasons);

    if (disk.presence === "cleaned") {
      addReason(reasons, "ALREADY_CLEANED");
    } else if (disk.presence === "missing") {
      addReason(reasons, "RESOURCE_MISSING");
    } else if (disk.presence === "unsafe") {
      addReason(reasons, "PATH_UNSAFE");
    } else if (disk.presence === "identity_changed") {
      addReason(reasons, "IDENTITY_MISMATCH");
    } else if (disk.presence === "unknown") {
      addReason(reasons, "STATE_UNKNOWN");
    }
    if (disk.extraReason) {
      addReason(reasons, disk.extraReason);
    }

    const decision: CleanupDecision = reasons.length > 0 ? "blocked" : "needs_closure";
    if (decision === "needs_closure") {
      reasons.push("CLOSURE_REQUIRED", "DELETE_AUTHORIZATION_REQUIRED");
    }

    const publicResource = toPublicResource(record);
    entries.push({
      ...publicResource,
      presence: disk.presence,
      logicalBytes: disk.logicalBytes,
      canDelete: false,
      decision,
      reasons,
    });

    if (disk.presence === "present" && typeof disk.logicalBytes === "number") {
      if (disk.files && disk.files.length > 0) {
        for (const f of disk.files) {
          if (!countedFiles.has(f.relPath)) {
            countedFiles.set(f.relPath, f.size);
            registeredPathBytes += f.size;
          }
        }
      } else if (!countedPaths.has(record.path)) {
        countedPaths.add(record.path);
        registeredPathBytes += disk.logicalBytes;
      }
      logicalReferencedBytes += disk.logicalBytes * activeConsumers;
    }
  }

  return {
    projectId: workspace.projectId,
    scope: "registered_only",
    entries,
    totals: {
      registeredPathBytes,
      logicalReferencedBytes,
      allocatedBytes: null,
    },
    scan: {
      files: scanTotals.files,
      directories: scanTotals.directories,
      contentBytesRead: 0,
      hashedBytes: 0,
      copiedBytes: 0,
    },
    protectedPaths: [
      { path: ".personal-agent/state.sqlite", reason: "USER_DATA" },
      { path: ".personal-agent/objects", reason: "USER_DATA" },
    ],
    unregisteredBytes: null,
  };
}

export function inspectStorage(workspace: WorkspaceStore): StorageSnapshot {
  assertWorkspaceValid(workspace);
  const records = readAllStoredResources(workspace);
  return buildSnapshot(workspace, records);
}

function validatePreviewRequest(request: unknown): string[] {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ResourceError("INVALID_INPUT", "previewCleanup body must be a plain object");
  }
  const proto = Object.getPrototypeOf(request);
  if (proto !== Object.prototype && proto !== null) {
    throw new ResourceError("INVALID_INPUT", "previewCleanup body must be a plain object");
  }
  const obj = request as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== "resourceIds") {
    throw new ResourceError("INVALID_INPUT", "previewCleanup accepts only { resourceIds }");
  }
  if (!Array.isArray(obj.resourceIds)) {
    throw new ResourceError("INVALID_INPUT", "resourceIds must be an array");
  }
  if (obj.resourceIds.length === 0 || obj.resourceIds.length > 100) {
    throw new ResourceError("INVALID_INPUT", "resourceIds must contain between 1 and 100 entries");
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < obj.resourceIds.length; i += 1) {
    const id = assertBoundedString(obj.resourceIds[i], `resourceIds[${i}]`, 128);
    if (seen.has(id)) {
      throw new ResourceError("INVALID_INPUT", `duplicate resourceId '${id}'`);
    }
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

export function previewCleanup(
  workspace: WorkspaceStore,
  request: PreviewCleanupRequest,
): StorageSnapshot {
  assertWorkspaceValid(workspace);
  const resourceIds = validatePreviewRequest(request);
  const records = resourceIds.map((id) => readStoredResource(workspace, id));
  return buildSnapshot(workspace, records);
}
