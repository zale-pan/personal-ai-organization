import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { ResourceStore, readAllStoredResources } from "./resource-store.ts";
import {
  type AgentPurpose,
  canonicalJson,
  CollaborationError,
  type ContextCursor,
  type ContextDeliveryItem,
  type ContextDeliveryMode,
  type ContextDeliveryOmission,
  type ContextDeliveryProjection,
  type ContextDeliveryState,
  type ContextSnapshot,
  type ContextSourceRef,
  isSourceVisibleToTargetScope,
  isVisibleToRole,
  MAX_CONTEXT_UTF8_BYTES,
  normalizeStringArray,
  optionalNonEmptyString,
  type PreparedContextDelivery,
  type ProjectKnowledge,
  requireNonEmptyString,
  sha256Hex,
  validateContextSourceRefs,
  validatePositiveInt,
} from "../collaboration/contracts.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";

export interface CreateKnowledgeInput {
  text: string;
  sourceRefs: ContextSourceRef[];
  visibility?: string[];
  requestId: string;
}

export interface ConfirmKnowledgeInput {
  expectedVersion: number;
  requestId: string;
}

export interface InvalidateKnowledgeInput {
  expectedVersion: number;
  requestId: string;
  reason: string;
}

export interface BuildContextInput {
  roleId: string;
  taskId: string;
  roundId: string;
  sourceIds?: string[];
  targetVisibility?: string[];
  cursor?: ContextCursor | null;
  maxBytes?: number;
  persist?: boolean;
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const parsed = JSON.parse(raw) as unknown;
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function parseKnowledgeRow(row: Record<string, unknown>): ProjectKnowledge {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    version: Number(row.version),
    text: String(row.text),
    sourceRefs: JSON.parse(String(row.source_refs_json)) as ContextSourceRef[],
    visibility: parseJsonArray(row.visibility_json),
    status: String(row.status) as ProjectKnowledge["status"],
    invalidatedReason: row.invalidated_reason === null ? null : String(row.invalidated_reason),
    requestId: String(row.request_id),
    confirmRequestId: row.confirm_request_id === null ? null : String(row.confirm_request_id),
    invalidateRequestId: row.invalidate_request_id === null ? null : String(row.invalidate_request_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function parseSnapshotRow(row: Record<string, unknown>): ContextSnapshot {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    roleId: String(row.role_id),
    taskId: String(row.task_id),
    roundId: String(row.round_id),
    text: String(row.text),
    bytes: Number(row.bytes),
    sources: JSON.parse(String(row.sources_json)) as ContextSourceRef[],
    cursor: row.cursor_json ? (JSON.parse(String(row.cursor_json)) as ContextCursor) : null,
    truncated: Number(row.truncated) === 1,
    omitted: Number(row.omitted),
    inputHash: String(row.input_hash),
    createdAt: String(row.created_at),
  };
}

function assertWritableForCollaboration(store: WorkspaceStore, action: string): void {
  if (store.workspaceMode === "restored-read-only") {
    throw new CollaborationError("read_only", `restored workspace is read-only (${action})`);
  }
  store.assertWritable(action);
}

export function truncateUtf8Safe(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let used = 0;
  const parts: string[] = [];
  for (const ch of input) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    parts.push(ch);
    used += size;
  }
  return parts.join("");
}

function assertVisibilitySubset(
  targetVisibility: readonly string[],
  sourceVisibility: readonly string[],
  allRoleIds: readonly string[],
): void {
  if (sourceVisibility.length === 0) return;
  const allowedBySource = new Set(sourceVisibility);
  const effectiveTarget = targetVisibility.length === 0 ? allRoleIds : targetVisibility;
  for (const roleId of effectiveTarget) {
    if (!allowedBySource.has(roleId)) {
      throw new CollaborationError(
        "forbidden",
        "knowledge visibility cannot expose restricted source references to additional roles",
      );
    }
  }
}

export function isKnowledgeCurrentlyValid(
  store: WorkspaceStore,
  item: ProjectKnowledge,
  visited = new Set<string>(),
): boolean {
  if (item.status !== "confirmed") return false;
  if (visited.has(item.id)) return false;
  visited.add(item.id);

  for (const ref of item.sourceRefs) {
    if (ref.kind === "knowledge") {
      const parentRow = store.db.prepare(
        "SELECT * FROM project_knowledge WHERE id = ? AND project_id = ?",
      ).get(ref.id, store.projectId) as Record<string, unknown> | undefined;
      if (!parentRow) return false;
      const parent = parseKnowledgeRow(parentRow);
      if (parent.status !== "confirmed" || parent.version !== ref.version) {
        return false;
      }
      if (!isKnowledgeCurrentlyValid(store, parent, new Set(visited))) {
        return false;
      }
    } else if (ref.kind === "message") {
      if (store.getMessageAudience(ref.id) === null) {
        return false;
      }
    } else if (ref.kind === "plan") {
      const planRow = store.db.prepare(
        "SELECT state FROM collaboration_plans WHERE plan_id = ? AND version = ? AND project_id = ?",
      ).get(ref.id, ref.version, store.projectId) as { state?: string } | undefined;
      if (!planRow || String(planRow.state) === "rejected") {
        return false;
      }
    }
  }
  return true;
}

function hasKnowledgeTable(store: WorkspaceStore): boolean {
  const row = store.db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_knowledge' LIMIT 1",
  ).get();
  return Boolean(row);
}

export function listKnowledge(store: WorkspaceStore, roleId?: string): ProjectKnowledge[] {
  if (roleId !== undefined && !store.hasRole(roleId)) {
    throw new CollaborationError("invalid_input", `unknown roleId: ${roleId}`);
  }
  if (store.workspaceMode === "restored-read-only" && !hasKnowledgeTable(store)) {
    return [];
  }
  const rows = store.db.prepare(
    "SELECT * FROM project_knowledge WHERE project_id = ? ORDER BY created_at ASC, id ASC",
  ).all(store.projectId) as Array<Record<string, unknown>>;
  return rows.map(parseKnowledgeRow).filter((item) => isVisibleToRole(item.visibility, roleId));
}

export function getKnowledge(store: WorkspaceStore, id: string): ProjectKnowledge {
  const row = store.db.prepare(
    "SELECT * FROM project_knowledge WHERE id = ? AND project_id = ?",
  ).get(id, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new CollaborationError("not_found", `knowledge not found: ${id}`);
  }
  return parseKnowledgeRow(row);
}

export function createKnowledge(store: WorkspaceStore, input: CreateKnowledgeInput): ProjectKnowledge {
  assertWritableForCollaboration(store, "createKnowledge");
  const requestId = requireNonEmptyString(input.requestId, "requestId");
  const text = requireNonEmptyString(input.text, "text");
  const visibility = normalizeStringArray(input.visibility, "visibility", { allowEmpty: true, unique: true });
  for (const roleId of visibility) {
    if (!store.hasRole(roleId)) {
      throw new CollaborationError("invalid_input", `visibility role does not exist: ${roleId}`);
    }
  }
  const sourceRefs = validateContextSourceRefs(input.sourceRefs, "sourceRefs");

  const existingRow = store.db.prepare(
    "SELECT * FROM project_knowledge WHERE request_id = ?",
  ).get(requestId) as Record<string, unknown> | undefined;
  if (existingRow) {
    const existing = parseKnowledgeRow(existingRow);
    const sameInput =
      existing.text === text &&
      canonicalJson(existing.sourceRefs) === canonicalJson(sourceRefs) &&
      canonicalJson(existing.visibility) === canonicalJson(visibility);
    if (!sameInput) {
      throw new CollaborationError("conflict", "knowledge requestId reused with different content");
    }
    return existing;
  }

  const allRoleIds = store.listRoles().map((role) => role.id);
  for (const ref of sourceRefs) {
    if (ref.kind === "message") {
      const audience = store.getMessageAudience(ref.id);
      if (audience === null) {
        throw new CollaborationError("invalid_input", `source message not found: ${ref.id}`);
      }
      assertVisibilitySubset(visibility, audience, allRoleIds);
    } else if (ref.kind === "plan") {
      const planRow = store.db.prepare(
        "SELECT visibility_json FROM collaboration_plans WHERE plan_id = ? AND version = ? AND project_id = ?",
      ).get(ref.id, ref.version, store.projectId) as { visibility_json?: string } | undefined;
      if (!planRow) {
        throw new CollaborationError("invalid_input", `source plan not found: ${ref.id} v${ref.version}`);
      }
      assertVisibilitySubset(visibility, parseJsonArray(planRow.visibility_json), allRoleIds);
    } else if (ref.kind === "knowledge") {
      const refKnowledge = getKnowledge(store, ref.id);
      if (refKnowledge.version !== ref.version) {
        throw new CollaborationError("invalid_input", `source knowledge version mismatch: ${ref.id} v${ref.version}`);
      }
      if (refKnowledge.status === "invalidated") {
        throw new CollaborationError("conflict", `cannot reference invalidated knowledge: ${ref.id}`);
      }
      assertVisibilitySubset(visibility, refKnowledge.visibility, allRoleIds);
    }
  }

  const id = randomUUID();
  const timestamp = nowIso();
  store.db.prepare(
    "INSERT INTO project_knowledge (id, project_id, version, text, source_refs_json, visibility_json, status, invalidated_reason, request_id, confirm_request_id, invalidate_request_id, created_at, updated_at) " +
    "VALUES (?, ?, 1, ?, ?, ?, 'draft', NULL, ?, NULL, NULL, ?, ?)",
  ).run(
    id,
    store.projectId,
    text,
    JSON.stringify(sourceRefs),
    JSON.stringify(visibility),
    requestId,
    timestamp,
    timestamp,
  );
  return getKnowledge(store, id);
}

export function confirmKnowledge(
  store: WorkspaceStore,
  id: string,
  input: ConfirmKnowledgeInput,
): ProjectKnowledge {
  assertWritableForCollaboration(store, "confirmKnowledge");
  const knowledgeId = requireNonEmptyString(id, "id");
  const requestId = requireNonEmptyString(input.requestId, "requestId");
  const expectedVersion = validatePositiveInt(input.expectedVersion, "expectedVersion", 1, Number.MAX_SAFE_INTEGER);

  const byRequest = store.db.prepare(
    "SELECT * FROM project_knowledge WHERE confirm_request_id = ?",
  ).get(requestId) as Record<string, unknown> | undefined;
  if (byRequest) {
    const existing = parseKnowledgeRow(byRequest);
    if (existing.id !== knowledgeId || existing.version !== expectedVersion + 1 || existing.status !== "confirmed") {
      throw new CollaborationError("conflict", "confirm requestId reused with different parameters");
    }
    return existing;
  }

  const current = getKnowledge(store, knowledgeId);
  if (current.version !== expectedVersion) {
    throw new CollaborationError(
      "stale_version",
      `knowledge version conflict: expected ${expectedVersion}, actual ${current.version}`,
    );
  }
  if (current.status === "invalidated") {
    throw new CollaborationError("conflict", "cannot confirm an invalidated knowledge entry");
  }
  if (current.status === "confirmed") {
    throw new CollaborationError("conflict", "knowledge entry is already confirmed");
  }
  for (const ref of current.sourceRefs) {
    if (ref.kind === "knowledge") {
      const parent = getKnowledge(store, ref.id);
      if (!isKnowledgeCurrentlyValid(store, parent) || parent.version !== ref.version) {
        throw new CollaborationError("conflict", `source knowledge '${ref.id}' is not confirmed or version changed`);
      }
    }
  }

  const timestamp = nowIso();
  const res = store.db.prepare(
    "UPDATE project_knowledge SET version = version + 1, status = 'confirmed', confirm_request_id = ?, updated_at = ? " +
    "WHERE id = ? AND project_id = ? AND version = ? AND status = 'draft'",
  ).run(requestId, timestamp, knowledgeId, store.projectId, expectedVersion);
  if (Number(res.changes ?? 0) !== 1) {
    throw new CollaborationError("stale_version", "knowledge confirm lost concurrent CAS race");
  }
  return getKnowledge(store, knowledgeId);
}

export function invalidateKnowledge(
  store: WorkspaceStore,
  id: string,
  input: InvalidateKnowledgeInput,
): ProjectKnowledge {
  assertWritableForCollaboration(store, "invalidateKnowledge");
  const knowledgeId = requireNonEmptyString(id, "id");
  const requestId = requireNonEmptyString(input.requestId, "requestId");
  const reason = requireNonEmptyString(input.reason, "reason");
  const expectedVersion = validatePositiveInt(input.expectedVersion, "expectedVersion", 1, Number.MAX_SAFE_INTEGER);

  const byRequest = store.db.prepare(
    "SELECT * FROM project_knowledge WHERE invalidate_request_id = ?",
  ).get(requestId) as Record<string, unknown> | undefined;
  if (byRequest) {
    const existing = parseKnowledgeRow(byRequest);
    if (
      existing.id !== knowledgeId ||
      existing.version !== expectedVersion + 1 ||
      existing.status !== "invalidated" ||
      existing.invalidatedReason !== reason
    ) {
      throw new CollaborationError("conflict", "invalidate requestId reused with different parameters");
    }
    return existing;
  }

  const current = getKnowledge(store, knowledgeId);
  if (current.version !== expectedVersion) {
    throw new CollaborationError(
      "stale_version",
      `knowledge version conflict: expected ${expectedVersion}, actual ${current.version}`,
    );
  }
  if (current.status === "invalidated") {
    throw new CollaborationError("conflict", "knowledge entry is already invalidated");
  }

  const timestamp = nowIso();
  const res = store.db.prepare(
    "UPDATE project_knowledge SET version = version + 1, status = 'invalidated', invalidated_reason = ?, invalidate_request_id = ?, updated_at = ? " +
    "WHERE id = ? AND project_id = ? AND version = ?",
  ).run(reason, requestId, timestamp, knowledgeId, store.projectId, expectedVersion);
  if (Number(res.changes ?? 0) !== 1) {
    throw new CollaborationError("stale_version", "knowledge invalidate lost concurrent CAS race");
  }
  return getKnowledge(store, knowledgeId);
}

interface CandidateContextItem {
  sortCreatedAt: string;
  sortId: string;
  sourceRef: ContextSourceRef;
  sectionText: string;
}

function validateCursor(raw: ContextCursor | null | undefined): ContextCursor | null {
  if (!raw) return null;
  const createdAt = requireNonEmptyString(raw.createdAt, "cursor.createdAt");
  const id = requireNonEmptyString(raw.id, "cursor.id");
  return { createdAt, id };
}

function collectTaskBoundMessageIds(store: WorkspaceStore, taskId: string, roundId: string): Set<string> {
  const bound = new Set<string>();
  const trigRows = store.db.prepare(
    "SELECT trigger_message_id AS msg_id FROM collaboration_discussions WHERE project_id = ? AND task_id = ? AND round_id = ?",
  ).all(store.projectId, taskId, roundId) as Array<{ msg_id?: string | null }>;
  const stepRows = store.db.prepare(
    "SELECT s.result_message_id AS msg_id FROM collaboration_steps s " +
    "JOIN collaboration_discussions d ON d.id = s.discussion_id " +
    "WHERE d.project_id = ? AND d.task_id = ? AND d.round_id = ? AND s.result_message_id IS NOT NULL",
  ).all(store.projectId, taskId, roundId) as Array<{ msg_id?: string | null }>;
  const planRows = store.db.prepare(
    "SELECT review_result_message_id AS msg_id FROM collaboration_plans " +
    "WHERE project_id = ? AND task_id = ? AND round_id = ? AND review_result_message_id IS NOT NULL",
  ).all(store.projectId, taskId, roundId) as Array<{ msg_id?: string | null }>;
  for (const row of [...trigRows, ...stepRows, ...planRows]) {
    if (typeof row.msg_id === "string" && row.msg_id.length > 0) {
      bound.add(row.msg_id);
    }
  }
  return bound;
}

// Project history is selected by ID. Never put the raw stored handoff label
// back into the snapshot, prompt or source hash after the reader filtered it.
export function contextMessageBody(
  store: WorkspaceStore, id: string, body: string, roleId: string, targetVisibility?: readonly string[],
): string {
  if (!body.includes("【来自「")) return body;
  const readers = targetVisibility?.length === 0 ? [] : [roleId, ...(targetVisibility ?? [])];
  return store.protectHandoffHeaders([{ id, body }], readers)[0].body;
}

function resolveExplicitSource(
  store: WorkspaceStore,
  sourceId: string,
  roleId: string,
  taskId: string,
  roundId: string,
  targetVisibility: readonly string[] | undefined,
): CandidateContextItem | null {
  const msgRow = store.db.prepare(
    "SELECT id, role_id, author, body, audience, created_at FROM messages WHERE id = ?",
  ).get(sourceId) as Record<string, unknown> | undefined;
  if (msgRow) {
    const audienceRaw = typeof msgRow.audience === "string" ? msgRow.audience.trim() : "";
    const audience = audienceRaw.length === 0 ? [] : audienceRaw.split(",").filter(Boolean);
    if (!isSourceVisibleToTargetScope(audience, targetVisibility, roleId)) {
      throw new CollaborationError("forbidden", "requested context source is not visible to this role");
    }
    const id = String(msgRow.id);
    const createdAt = String(msgRow.created_at);
    const body = contextMessageBody(store, id, String(msgRow.body), roleId, targetVisibility);
    const author = String(msgRow.author);
    return {
      sortCreatedAt: createdAt,
      sortId: id,
      sourceRef: { kind: "message", id, version: 1, hash: sha256Hex(body) },
      sectionText: `[${author}]\n${body}`,
    };
  }

  const planRow = store.db.prepare(
    "SELECT * FROM collaboration_plans WHERE plan_id = ? AND project_id = ? ORDER BY version DESC LIMIT 1",
  ).get(sourceId, store.projectId) as Record<string, unknown> | undefined;
  if (planRow) {
    const visibility = parseJsonArray(planRow.visibility_json);
    if (!isSourceVisibleToTargetScope(visibility, targetVisibility, roleId)) {
      throw new CollaborationError("forbidden", "requested context source is not visible to this role");
    }
    if (String(planRow.task_id) !== taskId || String(planRow.round_id) !== roundId) {
      return null;
    }
    const planId = String(planRow.plan_id);
    const version = Number(planRow.version);
    const title = String(planRow.title);
    const body = String(planRow.body);
    const state = String(planRow.state);
    const fingerprint = String(planRow.fingerprint);
    const createdAt = String(planRow.created_at);
    return {
      sortCreatedAt: createdAt,
      sortId: `${planId}:v${version}`,
      sourceRef: { kind: "plan", id: planId, version, hash: fingerprint },
      sectionText: `[方案 v${version}] ${title}\n${body}`,
    };
  }

  const knowledgeRow = store.db.prepare(
    "SELECT * FROM project_knowledge WHERE id = ? AND project_id = ?",
  ).get(sourceId, store.projectId) as Record<string, unknown> | undefined;
  if (knowledgeRow) {
    const item = parseKnowledgeRow(knowledgeRow);
    if (!isSourceVisibleToTargetScope(item.visibility, targetVisibility, roleId)) {
      throw new CollaborationError("forbidden", "requested context source is not visible to this role");
    }
    if (!isKnowledgeCurrentlyValid(store, item)) {
      return null;
    }
    return {
      sortCreatedAt: item.createdAt,
      sortId: item.id,
      sourceRef: { kind: "knowledge", id: item.id, version: item.version, hash: sha256Hex(item.text) },
      sectionText: `[知识 v${item.version}]\n${item.text}`,
    };
  }

  const discussionRow = store.db.prepare(
    "SELECT visibility_json FROM collaboration_discussions WHERE id = ? AND project_id = ?",
  ).get(sourceId, store.projectId) as Record<string, unknown> | undefined;
  if (discussionRow) {
    const visibility = parseJsonArray(discussionRow.visibility_json);
    if (!isSourceVisibleToTargetScope(visibility, targetVisibility, roleId)) {
      throw new CollaborationError("forbidden", "requested context source is not visible to this role");
    }
    return null;
  }

  throw new CollaborationError("not_found", `requested context source not found: ${sourceId}`);
}

export function buildOrReuseContextSnapshot(
  store: WorkspaceStore,
  input: BuildContextInput,
): ContextSnapshot {
  const roleId = requireNonEmptyString(input.roleId, "roleId");
  const taskId = requireNonEmptyString(input.taskId, "taskId");
  const roundId = requireNonEmptyString(input.roundId, "roundId");
  if (!store.hasRole(roleId)) {
    throw new CollaborationError("invalid_input", `unknown roleId: ${roleId}`);
  }
  if (!store.hasTask(taskId) || !store.hasRound(taskId, roundId)) {
    throw new CollaborationError("not_found", `task/round not found: ${taskId}/${roundId}`);
  }
  const maxBytes = validatePositiveInt(
    input.maxBytes,
    "maxBytes",
    256,
    MAX_CONTEXT_UTF8_BYTES,
    MAX_CONTEXT_UTF8_BYTES,
  );
  const cursor = validateCursor(input.cursor);
  const explicitSourceIds = input.sourceIds
    ? normalizeStringArray(input.sourceIds, "sourceIds", { allowEmpty: true, unique: true })
    : null;
  const targetVisibility = input.targetVisibility
    ? normalizeStringArray(input.targetVisibility, "targetVisibility", { allowEmpty: true, unique: true })
    : undefined;

  const candidates: CandidateContextItem[] = [];
  if (explicitSourceIds && explicitSourceIds.length > 0) {
    for (const sourceId of explicitSourceIds) {
      const resolved = resolveExplicitSource(store, sourceId, roleId, taskId, roundId, targetVisibility);
      if (resolved) candidates.push(resolved);
    }
  } else {
    const knowledgeItems = listKnowledge(store, roleId).filter(
      (item) =>
        isSourceVisibleToTargetScope(item.visibility, targetVisibility, roleId) &&
        isKnowledgeCurrentlyValid(store, item),
    );
    for (const item of knowledgeItems) {
      candidates.push({
        sortCreatedAt: item.createdAt,
        sortId: item.id,
        sourceRef: { kind: "knowledge", id: item.id, version: item.version, hash: sha256Hex(item.text) },
        sectionText: `[知识 v${item.version}]\n${item.text}`,
      });
    }

    const planRows = store.db.prepare(
      "SELECT * FROM collaboration_plans WHERE project_id = ? AND task_id = ? AND round_id = ? ORDER BY created_at ASC, plan_id ASC, version ASC",
    ).all(store.projectId, taskId, roundId) as Array<Record<string, unknown>>;
    const latestPlanById = new Map<string, Record<string, unknown>>();
    for (const row of planRows) {
      latestPlanById.set(String(row.plan_id), row);
    }
    for (const row of latestPlanById.values()) {
      const visibility = parseJsonArray(row.visibility_json);
      if (!isSourceVisibleToTargetScope(visibility, targetVisibility, roleId)) continue;
      const planId = String(row.plan_id);
      const version = Number(row.version);
      const title = String(row.title);
      const body = String(row.body);
      const state = String(row.state);
      const fingerprint = String(row.fingerprint);
      const createdAt = String(row.created_at);
      candidates.push({
        sortCreatedAt: createdAt,
        sortId: `${planId}:v${version}`,
        sourceRef: { kind: "plan", id: planId, version, hash: fingerprint },
        sectionText: `[方案 v${version}] ${title}\n${body}`,
      });
    }

    // Default implicit context only includes messages explicitly bound to (taskId, roundId)
    const boundMsgIds = collectTaskBoundMessageIds(store, taskId, roundId);
    if (boundMsgIds.size > 0) {
      const msgRows = store.db.prepare(
        "SELECT id, author, body, audience, created_at FROM messages " +
        "WHERE id IN (SELECT value FROM json_each(?)) AND (audience = '' OR instr(','||audience||',', ','||?||',') > 0) " +
        "ORDER BY created_at ASC, id ASC",
      ).all(JSON.stringify([...boundMsgIds]), roleId) as Array<Record<string, unknown>>;
      for (const row of msgRows) {
        const id = String(row.id);
        const audienceRaw = typeof row.audience === "string" ? row.audience.trim() : "";
        const audience = audienceRaw.length === 0 ? [] : audienceRaw.split(",").filter(Boolean);
        if (!isSourceVisibleToTargetScope(audience, targetVisibility, roleId)) continue;
        const createdAt = String(row.created_at);
        const body = contextMessageBody(store, id, String(row.body), roleId, targetVisibility);
        const author = String(row.author);
        candidates.push({
          sortCreatedAt: createdAt,
          sortId: id,
          sourceRef: { kind: "message", id, version: 1, hash: sha256Hex(body) },
          sectionText: `[${author}]\n${body}`,
        });
      }
    }
  }

  candidates.sort((left, right) => {
    const timeCmp = left.sortCreatedAt.localeCompare(right.sortCreatedAt);
    return timeCmp !== 0 ? timeCmp : left.sortId.localeCompare(right.sortId);
  });

  const filtered = cursor
    ? candidates.filter((item) =>
      item.sortCreatedAt > cursor.createdAt ||
      (item.sortCreatedAt === cursor.createdAt && item.sortId > cursor.id))
    : candidates;

  const header = `[context task=${taskId} round=${roundId} role=${roleId}]`;
  let text = header;
  const includedSources: ContextSourceRef[] = [];
  let nextCursor: ContextCursor | null = cursor;
  let truncated = false;
  let omitted = 0;

  for (let idx = 0; idx < filtered.length; idx++) {
    const item = filtered[idx];
    const addition = `\n\n${item.sectionText}`;
    const candidateText = text + addition;
    if (Buffer.byteLength(candidateText, "utf8") <= maxBytes) {
      text = candidateText;
      includedSources.push(item.sourceRef);
      nextCursor = { createdAt: item.sortCreatedAt, id: item.sortId };
      continue;
    }
    truncated = true;
    if (includedSources.length === 0) {
      // Single item exceeds maxBytes: safely trim UTF-8 codepoints without advancing cursor past an undelivered item.
      text = truncateUtf8Safe(candidateText, maxBytes);
      includedSources.push(item.sourceRef);
      omitted = filtered.length - 1;
    } else {
      omitted = filtered.length - idx;
    }
    break;
  }

  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    text = truncateUtf8Safe(text, maxBytes);
    truncated = true;
  }
  const bytes = Buffer.byteLength(text, "utf8");

  // Bind explicit knowledge version/status state so invalidated parent/child never reuses an old snapshot id
  const explicitKnowledgeState = explicitSourceIds
    ? explicitSourceIds.map((sid) => {
        const kRow = store.db.prepare(
          "SELECT id, version, status, source_refs_json FROM project_knowledge WHERE id = ? AND project_id = ?",
        ).get(sid, store.projectId) as Record<string, unknown> | undefined;
        if (!kRow) return null;
        const parsed = parseKnowledgeRow(kRow);
        return {
          id: parsed.id,
          version: parsed.version,
          status: parsed.status,
          currentlyValid: isKnowledgeCurrentlyValid(store, parsed),
        };
      })
    : null;

  const inputHash = sha256Hex(
    canonicalJson({
      schema: "p3-context-snapshot-v2",
      projectId: store.projectId,
      roleId,
      taskId,
      roundId,
      cursor,
      explicitSourceIds,
      explicitKnowledgeState,
      targetVisibility: targetVisibility ?? null,
      maxBytes,
      sources: includedSources,
      text,
      bytes,
      truncated,
      omitted,
      nextCursor,
    }),
  );

  const existingRow = store.db.prepare(
    "SELECT * FROM context_snapshots WHERE project_id = ? AND role_id = ? AND task_id = ? AND round_id = ? AND input_hash = ? ORDER BY created_at DESC LIMIT 1",
  ).get(store.projectId, roleId, taskId, roundId, inputHash) as Record<string, unknown> | undefined;
  if (existingRow) {
    return parseSnapshotRow(existingRow);
  }

  const createdAt = nowIso();
  const snapshot: ContextSnapshot = {
    id: store.workspaceMode === "restored-read-only" || input.persist === false ? `snap_${inputHash.slice(0, 24)}` : randomUUID(),
    projectId: store.projectId,
    roleId,
    taskId,
    roundId,
    text,
    bytes,
    sources: includedSources,
    cursor: nextCursor,
    truncated,
    omitted,
    inputHash,
    createdAt,
  };

  if (store.workspaceMode !== "restored-read-only" && input.persist !== false) {
    store.db.prepare(
      "INSERT INTO context_snapshots (id, project_id, role_id, task_id, round_id, text, bytes, sources_json, cursor_json, truncated, omitted, input_hash, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      snapshot.id,
      snapshot.projectId,
      snapshot.roleId,
      snapshot.taskId,
      snapshot.roundId,
      snapshot.text,
      snapshot.bytes,
      JSON.stringify(snapshot.sources),
      snapshot.cursor ? JSON.stringify(snapshot.cursor) : null,
      snapshot.truncated ? 1 : 0,
      snapshot.omitted,
      snapshot.inputHash,
      snapshot.createdAt,
    );
  }
  return snapshot;
}

export function getContextSnapshot(store: WorkspaceStore, id: string): ContextSnapshot {
  const row = store.db.prepare(
    "SELECT * FROM context_snapshots WHERE id = ? AND project_id = ?",
  ).get(id, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new CollaborationError("not_found", `context snapshot not found: ${id}`);
  }
  return parseSnapshotRow(row);
}

export function normalizeContextCursorQuery(raw: string | null): ContextCursor | null {
  const text = optionalNonEmptyString(raw, "cursor");
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CollaborationError("invalid_input", "cursor query parameter must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CollaborationError("invalid_input", "cursor must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  return {
    createdAt: requireNonEmptyString(obj.createdAt, "cursor.createdAt"),
    id: requireNonEmptyString(obj.id, "cursor.id"),
  };
}

// ============================================================================
// P3-T03: Project Context Incremental Delivery & Session Rebuild Ledger
// ============================================================================

export interface PrepareContextDeliveryInput {
  roleId: string;
  taskId: string;
  roundId: string;
  purpose: AgentPurpose;
  candidateId: string;
  requestId: string;
  sessionId: string | null;
  backend?: string;
  memberConfigVersion?: number;
  memberConfigFingerprint?: string | null;
  sourceIds?: string[];
  /** Project chat only. A complete current turn may use spare prompt space,
   * never extra space for history, plans or independent review evidence. */
  chatTurn?: { triggerId: string; availableBytes: number };
  targetVisibility?: string[];
  maxBytes?: number;
  rebuild?: boolean;
  rebuildReason?: string | null;
}

export interface ListContextDeliveriesQuery {
  roleId?: string;
  taskId?: string;
  roundId?: string;
  limit?: number;
}

interface DeliveryCandidateSource {
  kind: "message" | "plan" | "knowledge";
  id: string;
  version: number;
  hash: string;
  effectiveStatus: string;
  sortCreatedAt: string;
  sortId: string;
  visibility: string[];
  sectionText: string;
}

function hasContextDeliveryTables(store: WorkspaceStore): boolean {
  const rows = store.db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('context_deliveries','context_delivery_items')",
    )
    .all() as Array<{ name?: string }>;
  return rows.length === 2;
}

export function sliceUtf8Safe(
  buf: Buffer,
  start: number,
  maxBytes: number,
): { text: string; start: number; end: number } {
  const safeStart = Math.max(0, Math.min(start, buf.length));
  if (maxBytes <= 0 || safeStart >= buf.length) {
    return { text: "", start: safeStart, end: safeStart };
  }
  let end = Math.min(buf.length, safeStart + maxBytes);
  if (end < buf.length) {
    // Never split a multi-byte UTF-8 sequence (continuation bytes have top bits 10xxxxxx)
    while (end > safeStart && (buf[end] & 0xc0) === 0x80) {
      end -= 1;
    }
  }
  return {
    text: buf.subarray(safeStart, end).toString("utf8"),
    start: safeStart,
    end,
  };
}

function parseDeliveryProjectionRow(
  row: Record<string, unknown>,
  items: ContextDeliveryItem[],
): ContextDeliveryProjection {
  const omissions = (() => {
    try {
      const parsed = JSON.parse(String(row.omissions_json ?? "[]"));
      return Array.isArray(parsed) ? (parsed as ContextDeliveryOmission[]) : [];
    } catch {
      return [];
    }
  })();

  return {
    id: String(row.id),
    projectId: String(row.project_id),
    roleId: String(row.role_id),
    taskId: String(row.task_id),
    roundId: String(row.round_id),
    candidateId: String(row.candidate_id),
    purpose: String(row.purpose) as AgentPurpose,
    sessionId: row.session_id == null ? null : String(row.session_id),
    threadId: row.thread_id == null ? null : String(row.thread_id),
    generationId: String(row.generation_id),
    backend: String(row.backend),
    memberConfigVersion: Number(row.member_config_version ?? 1),
    memberConfigFingerprint: row.member_config_fingerprint == null ? null : String(row.member_config_fingerprint),
    requestId: String(row.request_id),
    agentRequestId: row.agent_request_id == null ? null : String(row.agent_request_id),
    attemptId: row.attempt_id == null ? null : String(row.attempt_id),
    turnId: row.turn_id == null ? null : String(row.turn_id),
    mode: String(row.mode) as ContextDeliveryMode,
    state: String(row.state) as ContextDeliveryState,
    rebuildReason: row.rebuild_reason == null ? null : String(row.rebuild_reason),
    contextBytes: Number(row.context_bytes ?? 0),
    promptBytes: row.prompt_bytes == null ? null : Number(row.prompt_bytes),
    payloadHash: row.payload_hash == null ? null : String(row.payload_hash),
    sources: items.map((item) => ({
      kind: item.kind,
      id: item.sourceId,
      version: item.version,
      hash: item.hash,
      effectiveStatus: item.effectiveStatus,
      changeType: item.changeType,
      segmentStart: item.segmentStart,
      segmentEnd: item.segmentEnd,
      totalBytes: item.totalBytes,
      complete: item.complete,
    })),
    omissions,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    acknowledgedAt: row.acknowledged_at == null ? null : String(row.acknowledged_at),
  };
}

function loadDeliveryItems(store: WorkspaceStore, deliveryId: string): ContextDeliveryItem[] {
  const rows = store.db
    .prepare(
      "SELECT * FROM context_delivery_items WHERE delivery_id = ? AND project_id = ? ORDER BY rowid ASC",
    )
    .all(deliveryId, store.projectId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row.id),
    deliveryId: String(row.delivery_id),
    kind: String(row.source_kind) as ContextDeliveryItem["kind"],
    sourceId: String(row.source_id),
    version: Number(row.source_version),
    hash: String(row.source_hash),
    effectiveStatus: String(row.effective_status),
    changeType: String(row.change_type) as ContextDeliveryItem["changeType"],
    segmentStart: Number(row.segment_start),
    segmentEnd: Number(row.segment_end),
    totalBytes: Number(row.total_bytes),
    complete: Number(row.complete) === 1,
    visibility: parseJsonArray(row.visibility_json),
    createdAt: String(row.created_at),
  }));
}

function collectDeliveryCandidates(
  store: WorkspaceStore,
  roleId: string,
  taskId: string,
  roundId: string,
  explicitSourceIds: string[] | null,
  targetVisibility: readonly string[] | undefined,
): DeliveryCandidateSource[] {
  const candidates: DeliveryCandidateSource[] = [];
  if (explicitSourceIds && explicitSourceIds.length > 0) {
    for (const sourceId of explicitSourceIds) {
      const msgRow = store.db
        .prepare("SELECT id, role_id, author, body, audience, created_at FROM messages WHERE id = ?")
        .get(sourceId) as Record<string, unknown> | undefined;
      if (msgRow) {
        const audienceRaw = typeof msgRow.audience === "string" ? msgRow.audience.trim() : "";
        const audience = audienceRaw.length === 0 ? [] : audienceRaw.split(",").filter(Boolean);
        if (!isSourceVisibleToTargetScope(audience, targetVisibility, roleId)) {
          throw new CollaborationError("forbidden", "requested context source is not visible to this role");
        }
        const id = String(msgRow.id);
        const body = contextMessageBody(store, id, String(msgRow.body), roleId, targetVisibility);
        const author = String(msgRow.author);
        candidates.push({
          kind: "message",
          id,
          version: 1,
          hash: sha256Hex(body),
          effectiveStatus: "active",
          sortCreatedAt: String(msgRow.created_at),
          sortId: id,
          visibility: audience,
          sectionText: `[${author}]\n${body}`,
        });
        continue;
      }

      const planRow = store.db
        .prepare("SELECT * FROM collaboration_plans WHERE plan_id = ? AND project_id = ? ORDER BY version DESC LIMIT 1")
        .get(sourceId, store.projectId) as Record<string, unknown> | undefined;
      if (planRow) {
        const visibility = parseJsonArray(planRow.visibility_json);
        if (!isSourceVisibleToTargetScope(visibility, targetVisibility, roleId)) {
          throw new CollaborationError("forbidden", "requested context source is not visible to this role");
        }
        if (String(planRow.task_id) !== taskId || String(planRow.round_id) !== roundId) {
          continue;
        }
        const planId = String(planRow.plan_id);
        const version = Number(planRow.version);
        const title = String(planRow.title);
        const body = String(planRow.body);
        const state = String(planRow.state);
        const fingerprint = String(planRow.fingerprint);
        candidates.push({
          kind: "plan",
          id: planId,
          version,
          hash: fingerprint,
          effectiveStatus: state,
          sortCreatedAt: String(planRow.created_at),
          sortId: `${planId}:v${version}`,
          visibility,
          sectionText: `[方案 v${version}] ${title}\n${body}`,
        });
        continue;
      }

      const knowledgeRow = store.db
        .prepare("SELECT * FROM project_knowledge WHERE id = ? AND project_id = ?")
        .get(sourceId, store.projectId) as Record<string, unknown> | undefined;
      if (knowledgeRow) {
        const item = parseKnowledgeRow(knowledgeRow);
        if (!isSourceVisibleToTargetScope(item.visibility, targetVisibility, roleId)) {
          throw new CollaborationError("forbidden", "requested context source is not visible to this role");
        }
        if (!isKnowledgeCurrentlyValid(store, item)) {
          continue;
        }
        candidates.push({
          kind: "knowledge",
          id: item.id,
          version: item.version,
          hash: sha256Hex(item.text),
          effectiveStatus: "confirmed",
          sortCreatedAt: item.createdAt,
          sortId: item.id,
          visibility: item.visibility,
          sectionText: `[知识 v${item.version}]\n${item.text}`,
        });
        continue;
      }

      const discussionRow = store.db
        .prepare("SELECT visibility_json FROM collaboration_discussions WHERE id = ? AND project_id = ?")
        .get(sourceId, store.projectId) as Record<string, unknown> | undefined;
      if (discussionRow) {
        const visibility = parseJsonArray(discussionRow.visibility_json);
        if (!isSourceVisibleToTargetScope(visibility, targetVisibility, roleId)) {
          throw new CollaborationError("forbidden", "requested context source is not visible to this role");
        }
        continue;
      }

      throw new CollaborationError("not_found", `requested context source not found: ${sourceId}`);
    }
  } else {
    const knowledgeItems = listKnowledge(store, roleId).filter(
      (item) =>
        isSourceVisibleToTargetScope(item.visibility, targetVisibility, roleId) &&
        isKnowledgeCurrentlyValid(store, item),
    );
    for (const item of knowledgeItems) {
      candidates.push({
        kind: "knowledge",
        id: item.id,
        version: item.version,
        hash: sha256Hex(item.text),
        effectiveStatus: "confirmed",
        sortCreatedAt: item.createdAt,
        sortId: item.id,
        visibility: item.visibility,
        sectionText: `[知识 v${item.version}]\n${item.text}`,
      });
    }

    const planRows = store.db
      .prepare(
        "SELECT * FROM collaboration_plans WHERE project_id = ? AND task_id = ? AND round_id = ? ORDER BY created_at ASC, plan_id ASC, version ASC",
      )
      .all(store.projectId, taskId, roundId) as Array<Record<string, unknown>>;
    const latestPlanById = new Map<string, Record<string, unknown>>();
    for (const row of planRows) {
      latestPlanById.set(String(row.plan_id), row);
    }
    for (const row of latestPlanById.values()) {
      const visibility = parseJsonArray(row.visibility_json);
      if (!isSourceVisibleToTargetScope(visibility, targetVisibility, roleId)) continue;
      if (String(row.state) === "rejected") continue;
      const planId = String(row.plan_id);
      const version = Number(row.version);
      const title = String(row.title);
      const body = String(row.body);
      const state = String(row.state);
      const fingerprint = String(row.fingerprint);
      candidates.push({
        kind: "plan",
        id: planId,
        version,
        hash: fingerprint,
        effectiveStatus: state,
        sortCreatedAt: String(row.created_at),
        sortId: `${planId}:v${version}`,
        visibility,
        sectionText: `[方案 v${version}] ${title}\n${body}`,
      });
    }

    const boundMsgIds = collectTaskBoundMessageIds(store, taskId, roundId);
    if (boundMsgIds.size > 0) {
      const msgRows = store.db
        .prepare(
          "SELECT id, author, body, audience, created_at FROM messages " +
            "WHERE id IN (SELECT value FROM json_each(?)) AND (audience = '' OR instr(','||audience||',', ','||?||',') > 0) " +
            "ORDER BY created_at ASC, id ASC",
        )
        .all(JSON.stringify([...boundMsgIds]), roleId) as Array<Record<string, unknown>>;
      for (const row of msgRows) {
        const id = String(row.id);
        const audienceRaw = typeof row.audience === "string" ? row.audience.trim() : "";
        const audience = audienceRaw.length === 0 ? [] : audienceRaw.split(",").filter(Boolean);
        if (!isSourceVisibleToTargetScope(audience, targetVisibility, roleId)) continue;
        const body = contextMessageBody(store, id, String(row.body), roleId, targetVisibility);
        const author = String(row.author);
        candidates.push({
          kind: "message",
          id,
          version: 1,
          hash: sha256Hex(body),
          effectiveStatus: "active",
          sortCreatedAt: String(row.created_at),
          sortId: id,
          visibility: audience,
          sectionText: `[${author}]\n${body}`,
        });
      }
    }
  }

  candidates.sort((left, right) => {
    const timeCmp = left.sortCreatedAt.localeCompare(right.sortCreatedAt);
    return timeCmp !== 0 ? timeCmp : left.sortId.localeCompare(right.sortId);
  });
  return candidates;
}

function checkCurrentSourceVisibilityAndValidity(
  store: WorkspaceStore,
  kind: "message" | "plan" | "knowledge",
  sourceId: string,
  roleId: string,
  targetVisibility: readonly string[] | undefined,
): { visible: boolean; valid: boolean; currentVersion: number; currentHash?: string; redacted?: boolean; reason?: string } {
  if (kind === "message") {
    const audience = store.getMessageAudience(sourceId);
    if (audience === null) return { visible: true, valid: false, currentVersion: 1, reason: "message_removed" };
    const msgRow = store.db
      .prepare("SELECT body FROM messages WHERE id = ?")
      .get(sourceId) as { body?: string } | undefined;
    const visible = isSourceVisibleToTargetScope(audience, targetVisibility, roleId);
    const raw = String(msgRow?.body ?? "");
    const body = contextMessageBody(store, sourceId, raw, roleId, targetVisibility);
    return {
      visible,
      valid: Boolean(msgRow),
      currentVersion: 1,
      currentHash: msgRow ? sha256Hex(body) : undefined,
      redacted: raw !== body,
    };
  }
  if (kind === "plan") {
    const row = store.db
      .prepare("SELECT version, state, fingerprint, visibility_json FROM collaboration_plans WHERE plan_id = ? AND project_id = ? ORDER BY version DESC LIMIT 1")
      .get(sourceId, store.projectId) as
      | { version?: number; state?: string; fingerprint?: string; visibility_json?: string }
      | undefined;
    if (!row) return { visible: true, valid: false, currentVersion: 1, reason: "plan_removed" };
    const vis = parseJsonArray(row.visibility_json);
    const visible = isSourceVisibleToTargetScope(vis, targetVisibility, roleId);
    const valid = String(row.state) !== "rejected";
    return {
      visible,
      valid,
      currentVersion: Number(row.version ?? 1),
      currentHash: row.fingerprint ? String(row.fingerprint) : undefined,
      reason: valid ? undefined : "plan_rejected",
    };
  }
  const kRow = store.db
    .prepare("SELECT * FROM project_knowledge WHERE id = ? AND project_id = ?")
    .get(sourceId, store.projectId) as Record<string, unknown> | undefined;
  if (!kRow) return { visible: true, valid: false, currentVersion: 1, reason: "knowledge_removed" };
  const item = parseKnowledgeRow(kRow);
  const visible = isSourceVisibleToTargetScope(item.visibility, targetVisibility, roleId);
  const valid = isKnowledgeCurrentlyValid(store, item);
  return {
    visible,
    valid,
    currentVersion: item.version,
    currentHash: sha256Hex(item.text),
    reason: valid ? undefined : item.invalidatedReason || "parent_or_self_invalidated",
  };
}

function verifyPreparedDeliveryStillValid(
  store: WorkspaceStore,
  row: Record<string, unknown>,
  items: ContextDeliveryItem[],
): { ok: true } | { ok: false; reason: string } {
  const roleId = String(row.role_id);
  const purpose = String(row.purpose) as AgentPurpose;
  if (!store.hasRole(roleId)) {
    return { ok: false, reason: "role_removed" };
  }
  const sessionId = row.session_id == null ? null : String(row.session_id);
  if (sessionId !== null) {
    const sess = store.db
      .prepare("SELECT role_id, purpose, status, native_available, backend, member_config_version, member_config_fingerprint FROM agent_sessions WHERE id = ? AND project_id = ?")
      .get(sessionId, store.projectId) as Record<string, unknown> | undefined;
    if (!sess) return { ok: false, reason: "session_missing" };
    if (String(sess.status) !== "active" || Number(sess.native_available) !== 1) {
      return { ok: false, reason: "session_inactive" };
    }
    if (String(sess.role_id) !== roleId || String(sess.purpose) !== purpose) {
      return { ok: false, reason: "session_identity_mismatch" };
    }
    if (
      String(sess.backend) !== String(row.backend) ||
      Number(sess.member_config_version ?? 1) !== Number(row.member_config_version ?? 1) ||
      (sess.member_config_fingerprint == null ? null : String(sess.member_config_fingerprint)) !==
        (row.member_config_fingerprint == null ? null : String(row.member_config_fingerprint))
    ) {
      return { ok: false, reason: "member_config_changed" };
    }
  }

  const targetVisibility = parseJsonArray(row.visibility_json);
  for (const item of items) {
    if (item.effectiveStatus === "invalidated") continue;
    const check = checkCurrentSourceVisibilityAndValidity(store, item.kind, item.sourceId, roleId, targetVisibility);
    if (!check.visible) {
      return { ok: false, reason: "visibility_revoked" };
    }
    if (!check.valid) {
      return { ok: false, reason: check.reason ? `source_invalidated:${check.reason}` : "source_invalidated" };
    }
    if (check.currentVersion !== item.version) {
      return { ok: false, reason: "source_version_changed" };
    }
    if (check.currentHash !== undefined && check.currentHash !== item.hash) {
      return { ok: false, reason: "source_content_changed" };
    }
  }
  return { ok: true };
}

function deliveryResourceRelativePath(deliveryId: string): string {
  return `.personal-agent/runtime/context-deliveries/${deliveryId}.json`;
}

function deliveryConsumerId(deliveryId: string): string {
  return `context-delivery:${deliveryId}`;
}

const DELIVERY_METADATA_KEYS = [
  "schemaVersion",
  "deliveryId",
  "projectId",
  "roleId",
  "taskId",
  "roundId",
  "purpose",
  "sessionId",
  "generationId",
  "mode",
  "state",
  "rebuildReason",
  "contextBytes",
  "promptBytes",
  "payloadHash",
  "sources",
  "omissions",
  "updatedAt",
  "acknowledgedAt",
] as const;

const DELIVERY_SOURCE_KEYS = [
  "kind",
  "id",
  "version",
  "hash",
  "effectiveStatus",
  "changeType",
  "segmentStart",
  "segmentEnd",
  "totalBytes",
  "complete",
] as const;

const DELIVERY_OMISSION_ALLOWED_KEYS = new Set([
  "kind",
  "id",
  "version",
  "reason",
  "totalBytes",
  "deliveredBytes",
]);

function buildDeliveryMetadataPayload(projection: ContextDeliveryProjection) {
  return {
    schemaVersion: 1,
    deliveryId: projection.id,
    projectId: projection.projectId,
    roleId: projection.roleId,
    taskId: projection.taskId,
    roundId: projection.roundId,
    purpose: projection.purpose,
    sessionId: projection.sessionId,
    generationId: projection.generationId,
    mode: projection.mode,
    state: projection.state,
    rebuildReason: projection.rebuildReason,
    contextBytes: projection.contextBytes,
    promptBytes: projection.promptBytes,
    payloadHash: projection.payloadHash,
    sources: projection.sources,
    omissions: projection.omissions,
    updatedAt: projection.updatedAt,
    acknowledgedAt: projection.acknowledgedAt,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function validateDeliveryMetadataAgainstProjection(
  parsed: unknown,
  projection: ContextDeliveryProjection,
  relPath: string,
): { needsSync: boolean } {
  if (!isPlainRecord(parsed)) {
    throw new CollaborationError(
      "conflict",
      `context delivery metadata file '${relPath}' must be a JSON object`,
    );
  }

  // 1. Strict required key presence and no unexpected keys
  for (const key of DELIVERY_METADATA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) {
      throw new CollaborationError(
        "conflict",
        `context delivery metadata file '${relPath}' is missing required field '${key}'`,
      );
    }
  }
  const actualKeys = Object.keys(parsed);
  if (actualKeys.length !== DELIVERY_METADATA_KEYS.length) {
    throw new CollaborationError(
      "conflict",
      `context delivery metadata file '${relPath}' contains unexpected fields`,
    );
  }

  // 2. Strict field type validation
  if (parsed.schemaVersion !== 1) {
    throw new CollaborationError(
      "conflict",
      `context delivery metadata file '${relPath}' has invalid schemaVersion`,
    );
  }
  for (const strKey of [
    "deliveryId",
    "projectId",
    "roleId",
    "taskId",
    "roundId",
    "purpose",
    "generationId",
    "mode",
    "state",
    "updatedAt",
  ] as const) {
    if (typeof parsed[strKey] !== "string") {
      throw new CollaborationError(
        "conflict",
        `context delivery metadata file '${relPath}' field '${strKey}' must be a string`,
      );
    }
  }
  for (const nullableStrKey of ["sessionId", "rebuildReason", "payloadHash", "acknowledgedAt"] as const) {
    const val = parsed[nullableStrKey];
    if (val !== null && typeof val !== "string") {
      throw new CollaborationError(
        "conflict",
        `context delivery metadata file '${relPath}' field '${nullableStrKey}' must be a string or null`,
      );
    }
  }
  if (!isNonNegativeInt(parsed.contextBytes)) {
    throw new CollaborationError(
      "conflict",
      `context delivery metadata file '${relPath}' field 'contextBytes' must be a non-negative integer`,
    );
  }
  if (parsed.promptBytes !== null && !isNonNegativeInt(parsed.promptBytes)) {
    throw new CollaborationError(
      "conflict",
      `context delivery metadata file '${relPath}' field 'promptBytes' must be a non-negative integer or null`,
    );
  }
  if (!Array.isArray(parsed.sources)) {
    throw new CollaborationError(
      "conflict",
      `context delivery metadata file '${relPath}' field 'sources' must be an array`,
    );
  }
  for (let i = 0; i < parsed.sources.length; i += 1) {
    const src = parsed.sources[i];
    if (!isPlainRecord(src)) {
      throw new CollaborationError(
        "conflict",
        `context delivery metadata file '${relPath}' sources[${i}] must be an object`,
      );
    }
    for (const sk of DELIVERY_SOURCE_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(src, sk)) {
        throw new CollaborationError(
          "conflict",
          `context delivery metadata file '${relPath}' sources[${i}] missing field '${sk}'`,
        );
      }
    }
    if (
      Object.keys(src).length !== DELIVERY_SOURCE_KEYS.length ||
      typeof src.kind !== "string" ||
      typeof src.id !== "string" ||
      !isNonNegativeInt(src.version) ||
      typeof src.hash !== "string" ||
      typeof src.effectiveStatus !== "string" ||
      typeof src.changeType !== "string" ||
      !isNonNegativeInt(src.segmentStart) ||
      !isNonNegativeInt(src.segmentEnd) ||
      !isNonNegativeInt(src.totalBytes) ||
      typeof src.complete !== "boolean"
    ) {
      throw new CollaborationError(
        "conflict",
        `context delivery metadata file '${relPath}' sources[${i}] has invalid structure or field types`,
      );
    }
  }
  if (!Array.isArray(parsed.omissions)) {
    throw new CollaborationError(
      "conflict",
      `context delivery metadata file '${relPath}' field 'omissions' must be an array`,
    );
  }
  for (let i = 0; i < parsed.omissions.length; i += 1) {
    const om = parsed.omissions[i];
    if (!isPlainRecord(om) || typeof om.reason !== "string") {
      throw new CollaborationError(
        "conflict",
        `context delivery metadata file '${relPath}' omissions[${i}] has invalid structure`,
      );
    }
    for (const ok of Object.keys(om)) {
      if (!DELIVERY_OMISSION_ALLOWED_KEYS.has(ok)) {
        throw new CollaborationError(
          "conflict",
          `context delivery metadata file '${relPath}' omissions[${i}] contains unexpected field '${ok}'`,
        );
      }
    }
  }

  // 3. Semantic equality against authoritative DB projection (format & key-order independent)
  const expected = buildDeliveryMetadataPayload(projection);
  if (canonicalJson(parsed) === canonicalJson(expected)) {
    return { needsSync: false };
  }

  // 4. Provably legitimate pre-flight -> in_flight recovery condition:
  //    All immutable identity/content/binding fields MUST match authoritative DB exactly,
  //    and only the in_flight transition fields (state, sessionId, generationId, updatedAt) may lag at 'planned'.
  const immutableMatches =
    parsed.schemaVersion === expected.schemaVersion &&
    parsed.deliveryId === expected.deliveryId &&
    parsed.projectId === expected.projectId &&
    parsed.roleId === expected.roleId &&
    parsed.taskId === expected.taskId &&
    parsed.roundId === expected.roundId &&
    parsed.purpose === expected.purpose &&
    parsed.mode === expected.mode &&
    parsed.rebuildReason === expected.rebuildReason &&
    parsed.contextBytes === expected.contextBytes &&
    parsed.promptBytes === expected.promptBytes &&
    parsed.payloadHash === expected.payloadHash &&
    parsed.acknowledgedAt === expected.acknowledgedAt &&
    canonicalJson(parsed.sources) === canonicalJson(expected.sources) &&
    canonicalJson(parsed.omissions) === canonicalJson(expected.omissions);

  if (
    immutableMatches &&
    expected.state === "in_flight" &&
    parsed.state === "planned" &&
    (parsed.sessionId === expected.sessionId || (parsed.sessionId === null && expected.sessionId !== null)) &&
    (parsed.generationId === expected.generationId || parsed.generationId === `pending:${projection.requestId}`) &&
    typeof parsed.updatedAt === "string" &&
    parsed.updatedAt >= projection.createdAt &&
    parsed.updatedAt <= projection.updatedAt
  ) {
    return { needsSync: true };
  }

  throw new CollaborationError(
    "conflict",
    `context delivery metadata file '${relPath}' does not match authoritative database projection (tampered or misbound)`,
  );
}

function writeDeliveryMetadataFile(store: WorkspaceStore, projection: ContextDeliveryProjection): string {
  const relPath = deliveryResourceRelativePath(projection.id);
  const absPath = join(store.root, relPath);
  fs.mkdirSync(join(store.root, ".personal-agent", "runtime", "context-deliveries"), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(buildDeliveryMetadataPayload(projection), null, 2), "utf8");
  return relPath;
}

function ensureContextDeliveryResourceRegistered(
  store: WorkspaceStore,
  projection: ContextDeliveryProjection,
): void {
  if (store.workspaceMode === "restored-read-only") return;
  const relPath = deliveryResourceRelativePath(projection.id);
  const absPath = join(store.root, relPath);
  const expectedProducerId = `context-delivery:${projection.id}`;
  const expectedConsumerId = deliveryConsumerId(projection.id);

  // 1. Inspect existing ResourceStore records at relPath for misbinding or duplication
  const existingResources = readAllStoredResources(store).filter(
    (r) => r.projectId === store.projectId && r.path === relPath,
  );
  if (existingResources.length > 1) {
    throw new CollaborationError(
      "conflict",
      `duplicate ResourceStore records detected for context delivery '${projection.id}'`,
    );
  }
  let resourceId: string;
  let materialized: boolean;
  const existingRec = existingResources[0];
  if (existingRec) {
    if (
      existingRec.producerId !== expectedProducerId ||
      existingRec.taskId !== projection.taskId ||
      existingRec.roundId !== projection.roundId
    ) {
      throw new CollaborationError(
        "conflict",
        `ResourceStore record at '${relPath}' is bound to a different producer/task/round`,
      );
    }
  }

  // 2. Inspect existing metadata file on disk against authoritative DB projection; write only if absent or provably lagging in_flight
  if (fs.existsSync(absPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(absPath, "utf8"));
    } catch {
      throw new CollaborationError(
        "conflict",
        `context delivery metadata file '${relPath}' is corrupted or unreadable`,
      );
    }
    const { needsSync } = validateDeliveryMetadataAgainstProjection(parsed, projection, relPath);
    if (needsSync) {
      writeDeliveryMetadataFile(store, projection);
    }
  } else {
    writeDeliveryMetadataFile(store, projection);
  }

  // 3. Ensure ResourceStore registration + active own consumer (idempotent, no duplicates)
  const resStore = new ResourceStore(store);
  if (!existingRec) {
    const created = resStore.register({
      projectId: store.projectId,
      taskId: projection.taskId,
      roundId: projection.roundId,
      operationId: `ctx-del-reg:${projection.id}`,
      kind: "temporary",
      producerId: expectedProducerId,
      path: relPath,
      consumer: {
        consumerId: expectedConsumerId,
        taskId: projection.taskId,
        roundId: projection.roundId,
        reason: "active context delivery metadata and recovery ledger",
        releaseCondition: "delivery acknowledged complete or explicitly closed/disposed",
        nextTrigger: "context_delivery_reconcile_or_close",
      },
    });
    resourceId = created.resourceId;
    materialized = created.materialized;
  } else {
    resourceId = existingRec.resourceId;
    materialized = existingRec.materialized;
    const hasOwnConsumer = existingRec.consumers.some((c) => c.consumerId === expectedConsumerId);
    if (
      !hasOwnConsumer &&
      (projection.state === "planned" || projection.state === "in_flight" || projection.state === "unknown")
    ) {
      const retained = resStore.retain({
        projectId: store.projectId,
        resourceId: existingRec.resourceId,
        operationId: `ctx-del-ret:${projection.id}`,
        consumer: {
          consumerId: expectedConsumerId,
          taskId: projection.taskId,
          roundId: projection.roundId,
          reason: "active context delivery metadata and recovery ledger",
          releaseCondition: "delivery acknowledged complete or explicitly closed/disposed",
          nextTrigger: "context_delivery_reconcile_or_close",
        },
      });
      materialized = retained.materialized;
    }
  }

  // 4. Ensure materialized === true
  if (!materialized) {
    resStore.markMaterialized(resourceId);
  }
}

export function releaseContextDeliveryResource(
  store: WorkspaceStore,
  deliveryId: string,
  operationId?: string,
): boolean {
  if (store.workspaceMode === "restored-read-only") return false;
  const relPath = deliveryResourceRelativePath(deliveryId);
  const resources = readAllStoredResources(store);
  const rec = resources.find((r) => r.projectId === store.projectId && r.path === relPath);
  if (!rec) return false;
  const consumerId = deliveryConsumerId(deliveryId);
  const active = rec.consumers.find((c) => c.consumerId === consumerId && c.state === "active");
  if (!active) return false;
  const resStore = new ResourceStore(store);
  resStore.release({
    projectId: store.projectId,
    resourceId: rec.resourceId,
    operationId: operationId ?? `ctx-del-rel:${deliveryId}`,
    consumerId,
  });
  return true;
}

export function releaseContextDeliveryResourcesForSession(store: WorkspaceStore, sessionId: string): number {
  if (store.workspaceMode === "restored-read-only" || !hasContextDeliveryTables(store)) return 0;
  const rows = store.db
    .prepare(
      "SELECT id, state FROM context_deliveries WHERE project_id = ? AND session_id = ? AND state != 'unknown'",
    )
    .all(store.projectId, sessionId) as Array<{ id?: string; state?: string }>;
  let released = 0;
  for (const row of rows) {
    if (!row.id) continue;
    if (releaseContextDeliveryResource(store, row.id, `ctx-del-session-close:${sessionId}:${row.id}`)) {
      released += 1;
    }
  }
  return released;
}

export function hasRebuildRequiredDelivery(
  store: WorkspaceStore,
  sessionId: string,
  purpose: AgentPurpose,
): boolean {
  if (!hasContextDeliveryTables(store)) return false;
  const row = store.db
    .prepare(
      "SELECT 1 AS found FROM context_deliveries WHERE project_id = ? AND session_id = ? AND purpose = ? AND state = 'rebuild_required' LIMIT 1",
    )
    .get(store.projectId, sessionId, purpose) as { found?: number } | undefined;
  return Boolean(row?.found);
}

export function prepareContextDelivery(
  store: WorkspaceStore,
  input: PrepareContextDeliveryInput,
): PreparedContextDelivery {
  assertWritableForCollaboration(store, "prepareContextDelivery");
  const roleId = requireNonEmptyString(input.roleId, "roleId");
  const taskId = requireNonEmptyString(input.taskId, "taskId");
  const roundId = requireNonEmptyString(input.roundId, "roundId");
  const candidateId = requireNonEmptyString(input.candidateId, "candidateId");
  const requestId = requireNonEmptyString(input.requestId, "requestId");
  const purpose: AgentPurpose = input.purpose === "execute" ? "execute" : input.purpose === "planning" ? "planning" : (() => {
    throw new CollaborationError("invalid_input", `invalid delivery purpose: ${String(input.purpose)}`);
  })();

  if (!store.hasRole(roleId)) {
    throw new CollaborationError("invalid_input", `unknown roleId: ${roleId}`);
  }
  if (!store.hasTask(taskId) || !store.hasRound(taskId, roundId)) {
    throw new CollaborationError("not_found", `task/round not found: ${taskId}/${roundId}`);
  }
  const role = store.getRole(roleId)!;

  const sessionId = input.sessionId === null || input.sessionId === undefined ? null : requireNonEmptyString(input.sessionId, "sessionId");
  let sessionRow: Record<string, unknown> | undefined;
  if (sessionId !== null) {
    sessionRow = store.db
      .prepare("SELECT * FROM agent_sessions WHERE id = ? AND project_id = ?")
      .get(sessionId, store.projectId) as Record<string, unknown> | undefined;
    if (!sessionRow) {
      throw new CollaborationError("not_found", `agent session not found: ${sessionId}`);
    }
    if (String(sessionRow.role_id) !== roleId || String(sessionRow.purpose) !== purpose) {
      throw new CollaborationError("forbidden", "agent session does not match roleId/purpose");
    }
  }

  const backend = optionalNonEmptyString(input.backend, "backend") ?? (sessionRow ? String(sessionRow.backend) : role.backend || "codex-app-server");
  const memberConfigVersion =
    input.memberConfigVersion !== undefined
      ? validatePositiveInt(input.memberConfigVersion, "memberConfigVersion", 1, Number.MAX_SAFE_INTEGER)
      : (sessionRow ? Number(sessionRow.member_config_version ?? 1) : (role.configVersion ?? 1));
  const memberConfigFingerprint =
    input.memberConfigFingerprint !== undefined
      ? input.memberConfigFingerprint
      : (sessionRow && sessionRow.member_config_fingerprint != null ? String(sessionRow.member_config_fingerprint) : null);

  const maxBytes = validatePositiveInt(
    input.maxBytes,
    "maxBytes",
    256,
    MAX_CONTEXT_UTF8_BYTES,
    MAX_CONTEXT_UTF8_BYTES,
  );
  const explicitSourceIds = input.sourceIds
    ? normalizeStringArray(input.sourceIds, "sourceIds", { allowEmpty: true, unique: true })
    : null;
  const targetVisibility = input.targetVisibility
    ? normalizeStringArray(input.targetVisibility, "targetVisibility", { allowEmpty: true, unique: true })
    : undefined;

  const inputHash = sha256Hex(
    canonicalJson({
      schema: "p3-context-delivery-v1",
      projectId: store.projectId,
      roleId,
      taskId,
      roundId,
      candidateId,
      purpose,
      sessionId,
      backend,
      memberConfigVersion,
      memberConfigFingerprint,
      explicitSourceIds,
      ...(input.chatTurn ? { chatTurn: input.chatTurn } : {}),
      targetVisibility: targetVisibility ?? null,
      maxBytes,
      rebuild: Boolean(input.rebuild),
    }),
  );

  // Idempotent lookup by requestId (CTX-F02: re-validate live freshness before reusing planned delivery)
  const existingRow = store.db
    .prepare("SELECT * FROM context_deliveries WHERE request_id = ? AND project_id = ?")
    .get(requestId, store.projectId) as Record<string, unknown> | undefined;
  if (existingRow) {
    if (String(existingRow.input_hash) !== inputHash) {
      throw new CollaborationError("conflict", "context delivery requestId reused with different input");
    }
    const existingState = String(existingRow.state) as ContextDeliveryState;
    const items = loadDeliveryItems(store, String(existingRow.id));
    if (existingState === "rebuild_required") {
      throw new CollaborationError(
        "conflict",
        `prepared context delivery requires rebuild (${String(existingRow.rebuild_reason ?? "stale")})`,
      );
    }
    if (existingState === "planned") {
      const freshness = verifyPreparedDeliveryStillValid(store, existingRow, items);
      if (!freshness.ok) {
        const staleTs = nowIso();
        store.db
          .prepare(
            "UPDATE context_deliveries SET state = 'rebuild_required', rebuild_reason = ?, updated_at = ? " +
              "WHERE id = ? AND project_id = ? AND state = 'planned'",
          )
          .run(freshness.reason, staleTs, String(existingRow.id), store.projectId);
        const updatedRow = store.db
          .prepare("SELECT * FROM context_deliveries WHERE id = ?")
          .get(String(existingRow.id)) as Record<string, unknown>;
        writeDeliveryMetadataFile(store, parseDeliveryProjectionRow(updatedRow, items));
        throw new CollaborationError(
          "conflict",
          `prepared context delivery is stale (${freshness.reason}); rebuild required with a new requestId`,
        );
      }
    }
    const projection = parseDeliveryProjectionRow(existingRow, items);
    if (existingState === "planned" || existingState === "in_flight" || existingState === "unknown") {
      ensureContextDeliveryResourceRegistered(store, projection);
    }
    return {
      ...projection,
      contextText: String(existingRow.context_text),
    };
  }

  // Determine mode, generationId, rebuildReason, and prior acknowledged items (strictly scoped to this session + purpose)
  let mode: ContextDeliveryMode = input.rebuild ? "rebuild" : "initial";
  let state: ContextDeliveryState = "planned";
  let rebuildReason: string | null = input.rebuild ? (input.rebuildReason ?? "explicit_rebuild") : null;
  let generationId = sessionId ? `gen:${sessionId}` : `pending:${requestId}`;
  const threadId = sessionRow && sessionRow.thread_id != null ? String(sessionRow.thread_id) : null;

  const priorAckItemsByKey = new Map<string, ContextDeliveryItem>();
  const priorReplies = new Set<string>();
  const priorOmissions = new Set<string>();

  if (sessionId !== null) {
    const priorAckDeliveries = store.db
      .prepare(
        "SELECT d.id, d.generation_id, d.backend, d.member_config_version, d.member_config_fingerprint, " +
          "d.omissions_json, a.result_message_id FROM context_deliveries d " +
          "LEFT JOIN agent_attempts a ON a.id = d.attempt_id AND a.agent_request_id = d.agent_request_id " +
          "AND a.session_id = d.session_id AND a.state = 'succeeded' " +
          "WHERE d.project_id = ? AND d.session_id = ? AND d.purpose = ? AND d.state = 'acknowledged' " +
          "ORDER BY d.acknowledged_at ASC, d.rowid ASC",
      )
      .all(store.projectId, sessionId, purpose) as Array<Record<string, unknown>>;

    if (priorAckDeliveries.length === 0) {
      // Check if this is a legacy session that already ran attempts without a delivery ledger
      const legacyAttempt = store.db
        .prepare("SELECT 1 AS found FROM agent_attempts WHERE project_id = ? AND session_id = ? LIMIT 1")
        .get(store.projectId, sessionId) as { found?: number } | undefined;
      if (legacyAttempt?.found) {
        mode = "rebuild";
        rebuildReason = "legacy-no-ledger";
        generationId = `gen:${sessionId}:baseline`;
      } else {
        mode = input.rebuild ? "rebuild" : "initial";
      }
    } else {
      const latestAck = priorAckDeliveries[priorAckDeliveries.length - 1];
      const latestGenId = String(latestAck.generation_id);
      const sameConfig =
        String(latestAck.backend) === backend &&
        Number(latestAck.member_config_version ?? 1) === memberConfigVersion &&
        (latestAck.member_config_fingerprint == null ? null : String(latestAck.member_config_fingerprint)) ===
          memberConfigFingerprint;

      // Collect all acknowledged items from the latest generation of this session
      const ackDeliveryIds = priorAckDeliveries
        .filter((d) => String(d.generation_id) === latestGenId)
        .map((d) => String(d.id));
      for (const did of ackDeliveryIds) {
        for (const item of loadDeliveryItems(store, did)) {
          priorAckItemsByKey.set(`${item.kind}:${item.sourceId}`, item);
        }
      }

      // Check visibility revocation across ALL previously delivered items in this session!
      let visibilityRevoked = false;
      for (const prevItem of priorAckItemsByKey.values()) {
        if (prevItem.effectiveStatus === "invalidated") continue;
        const check = checkCurrentSourceVisibilityAndValidity(
          store,
          prevItem.kind,
          prevItem.sourceId,
          roleId,
          targetVisibility,
        );
        // The source remains public when only its inherited title becomes
        // private. A native session that saw that title must also be retired.
        if (!check.visible || (check.redacted && prevItem.hash !== check.currentHash)) {
          visibilityRevoked = true;
          break;
        }
      }

      if (visibilityRevoked) {
        mode = "rebuild";
        state = "rebuild_required";
        rebuildReason = "visibility_revoked";
        generationId = `rebuild:${randomUUID()}`;
      } else if (input.rebuild || !sameConfig) {
        mode = "rebuild";
        rebuildReason = input.rebuild ? (input.rebuildReason ?? "explicit_rebuild") : "member_config_changed";
        generationId = `gen:${sessionId}:${randomUUID().slice(0, 8)}`;
        priorAckItemsByKey.clear();
      } else {
        mode = "delta";
        generationId = latestGenId;
        if (input.chatTurn) {
          // Native sessions already know their own successful replies. Identity
          // comes from the acknowledged attempt, never from author or text.
          for (const d of priorAckDeliveries) {
            if (d.generation_id === latestGenId && d.result_message_id) priorReplies.add(String(d.result_message_id));
          }
          for (const entry of JSON.parse(String(latestAck.omissions_json)) as ContextDeliveryOmission[]) {
            if (entry.kind === "message" && entry.id && !entry.deliveredBytes &&
              (entry.reason === "budget_exceeded" || entry.reason === "prior_budget_exceeded")) priorOmissions.add(entry.id);
          }
        }
      }
    }
  }

  const ts = nowIso();
  const deliveryId = randomUUID();

  // If visibility was revoked on this session, persist rebuild_required record immediately and do NOT include any private payload
  if (state === "rebuild_required") {
    const notice = `[context delivery rebuild_required reason=visibility_revoked task=${taskId} round=${roundId} role=${roleId}]`;
    const contextBytes = Buffer.byteLength(notice, "utf8");
    const omissions: ContextDeliveryOmission[] = [
      { reason: "visibility_revoked_rebuild_required" },
    ];
    store.db
      .prepare(
        "INSERT INTO context_deliveries (" +
          "id, project_id, role_id, task_id, round_id, candidate_id, purpose, session_id, thread_id, generation_id, " +
          "backend, member_config_version, member_config_fingerprint, request_id, agent_request_id, attempt_id, turn_id, " +
          "mode, state, rebuild_reason, input_hash, context_text, context_bytes, payload_hash, prompt_bytes, " +
          "visibility_json, sources_json, omissions_json, created_at, updated_at, acknowledged_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, '[]', ?, ?, ?, NULL)",
      )
      .run(
        deliveryId,
        store.projectId,
        roleId,
        taskId,
        roundId,
        candidateId,
        purpose,
        sessionId,
        threadId,
        generationId,
        backend,
        memberConfigVersion,
        memberConfigFingerprint,
        requestId,
        mode,
        state,
        rebuildReason,
        inputHash,
        notice,
        contextBytes,
        JSON.stringify(targetVisibility ?? [roleId]),
        JSON.stringify(omissions),
        ts,
        ts,
      );
    const savedRow = store.db
      .prepare("SELECT * FROM context_deliveries WHERE id = ?")
      .get(deliveryId) as Record<string, unknown>;
    return {
      ...parseDeliveryProjectionRow(savedRow, []),
      contextText: notice,
    };
  }

  // Collect currently eligible sources
  const candidates = collectDeliveryCandidates(store, roleId, taskId, roundId, explicitSourceIds, targetVisibility);

  interface PlannedSourceChunk {
    kind: "message" | "plan" | "knowledge";
    sourceId: string;
    version: number;
    hash: string;
    effectiveStatus: string;
    changeType: ContextDeliveryItem["changeType"];
    visibility: string[];
    fullBuf: Buffer;
    segmentStart: number;
  }

  const plannedQueue: PlannedSourceChunk[] = [];
  const currentKeys = new Set<string>();

  for (const cand of candidates) {
    const key = `${cand.kind}:${cand.id}`;
    currentKeys.add(key);
    if (cand.kind === "message" && priorReplies.has(cand.id) && cand.id !== input.chatTurn?.triggerId) continue;
    const prev = mode === "delta" ? priorAckItemsByKey.get(key) : undefined;
    if (!prev) {
      plannedQueue.push({
        kind: cand.kind,
        sourceId: cand.id,
        version: cand.version,
        hash: cand.hash,
        effectiveStatus: cand.effectiveStatus,
        changeType: mode === "rebuild" ? "rebuilt" : "new",
        visibility: cand.visibility,
        fullBuf: Buffer.from(cand.sectionText, "utf8"),
        segmentStart: 0,
      });
    } else if (prev.version !== cand.version || prev.hash !== cand.hash) {
      // Source version or content changed: invalidate incomplete old segment and deliver updated version from byte 0
      plannedQueue.push({
        kind: cand.kind,
        sourceId: cand.id,
        version: cand.version,
        hash: cand.hash,
        effectiveStatus: cand.effectiveStatus,
        changeType: "updated",
        visibility: cand.visibility,
        fullBuf: Buffer.from(cand.sectionText, "utf8"),
        segmentStart: 0,
      });
    } else if (!prev.complete) {
      // Resume UTF-8 safe chunking from previous segmentEnd
      plannedQueue.push({
        kind: cand.kind,
        sourceId: cand.id,
        version: cand.version,
        hash: cand.hash,
        effectiveStatus: cand.effectiveStatus,
        changeType: "continuation",
        visibility: cand.visibility,
        fullBuf: Buffer.from(cand.sectionText, "utf8"),
        segmentStart: prev.segmentEnd,
      });
    }
    // else: already completely delivered with matching version & hash -> skip!
  }

  // In delta mode, emit corrections for previously delivered sources that are now invalidated
  if (mode === "delta") {
    for (const [key, prev] of priorAckItemsByKey.entries()) {
      if (currentKeys.has(key)) continue;
      if (prev.effectiveStatus === "invalidated") continue;
      const check = checkCurrentSourceVisibilityAndValidity(store, prev.kind, prev.sourceId, roleId, targetVisibility);
      if (check.visible && !check.valid) {
        const noticeText = `[correction invalidated ${prev.kind} ${prev.sourceId} v${check.currentVersion} reason=${check.reason ?? "invalidated"}]`;
        plannedQueue.push({
          kind: prev.kind,
          sourceId: prev.sourceId,
          version: check.currentVersion,
          hash: sha256Hex(noticeText),
          effectiveStatus: "invalidated",
          changeType: "invalidated",
          visibility: prev.visibility,
          fullBuf: Buffer.from(noticeText, "utf8"),
          segmentStart: 0,
        });
      }
    }
  }

  const header = `[context delivery mode=${mode}${rebuildReason ? ` reason=${rebuildReason}` : ""} task=${taskId} round=${roundId} role=${roleId}]`;
  let contextText = header;
  const deliveredItems: ContextDeliveryItem[] = [];
  const omissions: ContextDeliveryOmission[] = [];
  let deliveryLimit = maxBytes;
  if (input.chatTurn) {
    const { triggerId, availableBytes } = input.chatTurn;
    if (!explicitSourceIds?.includes(triggerId) || purpose !== "planning" || candidates.some(c => c.kind !== "message")) {
      throw new CollaborationError("invalid_input", "chat turn requires explicit discussion messages");
    }
    const trigger = plannedQueue.find(item => item.sourceId === triggerId);
    const size = (item: PlannedSourceChunk) => 2 + item.fullBuf.length - item.segmentStart;
    const mandatory = Buffer.byteLength(header) + (trigger ? size(trigger) : 0);
    deliveryLimit = Math.min(availableBytes, Math.max(maxBytes, mandatory));
    // Reserve complete instructions before allocating space to the newest
    // eligible messages. Keep chronological order and never mark a skipped
    // source as delivered. Other workflows retain their cursor/chunk policy.
    let remaining = deliveryLimit - mandatory;
    for (let idx = plannedQueue.length - 1; idx >= 0; idx--) {
      const item = plannedQueue[idx];
      if (item === trigger) continue;
      const stale = item.changeType === "new" && priorOmissions.has(item.sourceId);
      if (!stale && size(item) <= remaining) {
        remaining -= size(item);
      } else {
        omissions.push({ kind: item.kind, id: item.sourceId, version: item.version,
          reason: stale ? "prior_budget_exceeded" : "budget_exceeded",
          totalBytes: item.fullBuf.length, deliveredBytes: item.segmentStart });
        plannedQueue.splice(idx, 1);
      }
    }
  }

  for (let idx = 0; idx < plannedQueue.length; idx += 1) {
    const item = plannedQueue[idx];
    const totalBytes = item.fullBuf.length;
    const remainingSourceBytes = totalBytes - item.segmentStart;
    if (remainingSourceBytes <= 0) continue;

    const currentBytes = Buffer.byteLength(contextText, "utf8");
    const sep = "\n\n";
    const sepBytes = Buffer.byteLength(sep, "utf8");
    const availForContent = deliveryLimit - currentBytes - sepBytes;

    if (availForContent <= 0) {
      omissions.push({
        kind: item.kind,
        id: item.sourceId,
        version: item.version,
        reason: "budget_exceeded",
        totalBytes,
        deliveredBytes: item.segmentStart,
      });
      continue;
    }

    if (remainingSourceBytes <= availForContent) {
      const chunkText = item.fullBuf.subarray(item.segmentStart, totalBytes).toString("utf8");
      contextText += `${sep}${chunkText}`;
      deliveredItems.push({
        id: randomUUID(),
        deliveryId,
        kind: item.kind,
        sourceId: item.sourceId,
        version: item.version,
        hash: item.hash,
        effectiveStatus: item.effectiveStatus,
        changeType: item.changeType,
        segmentStart: item.segmentStart,
        segmentEnd: totalBytes,
        totalBytes,
        complete: true,
        visibility: item.visibility,
        createdAt: ts,
      });
    } else {
      // UTF-8 safe partial chunk; do NOT mark complete until segmentEnd === totalBytes
      const sliced = sliceUtf8Safe(item.fullBuf, item.segmentStart, availForContent);
      if (sliced.end > sliced.start) {
        contextText += `${sep}${sliced.text}`;
        const isComplete = sliced.end === totalBytes;
        deliveredItems.push({
          id: randomUUID(),
          deliveryId,
          kind: item.kind,
          sourceId: item.sourceId,
          version: item.version,
          hash: item.hash,
          effectiveStatus: item.effectiveStatus,
          changeType: item.changeType,
          segmentStart: sliced.start,
          segmentEnd: sliced.end,
          totalBytes,
          complete: isComplete,
          visibility: item.visibility,
          createdAt: ts,
        });
        if (!isComplete) {
          omissions.push({
            kind: item.kind,
            id: item.sourceId,
            version: item.version,
            reason: "budget_chunked",
            totalBytes,
            deliveredBytes: sliced.end,
          });
        }
      } else {
        omissions.push({
          kind: item.kind,
          id: item.sourceId,
          version: item.version,
          reason: "budget_exceeded",
          totalBytes,
          deliveredBytes: item.segmentStart,
        });
      }
      // Record remaining queued items as omitted
      for (let rest = idx + 1; rest < plannedQueue.length; rest += 1) {
        const rem = plannedQueue[rest];
        omissions.push({
          kind: rem.kind,
          id: rem.sourceId,
          version: rem.version,
          reason: "budget_exceeded",
          totalBytes: rem.fullBuf.length,
          deliveredBytes: rem.segmentStart,
        });
      }
      break;
    }
  }

  if (Buffer.byteLength(contextText, "utf8") > deliveryLimit) {
    contextText = truncateUtf8Safe(contextText, deliveryLimit);
  }
  const contextBytes = Buffer.byteLength(contextText, "utf8");

  const sourcesSummary = deliveredItems.map((i) => ({
    kind: i.kind,
    id: i.sourceId,
    version: i.version,
    hash: i.hash,
    effectiveStatus: i.effectiveStatus,
    changeType: i.changeType,
    segmentStart: i.segmentStart,
    segmentEnd: i.segmentEnd,
    totalBytes: i.totalBytes,
    complete: i.complete,
  }));

  const nested = Boolean((store.db as { isTransaction?: boolean }).isTransaction);
  if (!nested) store.db.exec("BEGIN IMMEDIATE");
  try {
    store.db
      .prepare(
        "INSERT INTO context_deliveries (" +
          "id, project_id, role_id, task_id, round_id, candidate_id, purpose, session_id, thread_id, generation_id, " +
          "backend, member_config_version, member_config_fingerprint, request_id, agent_request_id, attempt_id, turn_id, " +
          "mode, state, rebuild_reason, input_hash, context_text, context_bytes, payload_hash, prompt_bytes, " +
          "visibility_json, sources_json, omissions_json, created_at, updated_at, acknowledged_at" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL)",
      )
      .run(
        deliveryId,
        store.projectId,
        roleId,
        taskId,
        roundId,
        candidateId,
        purpose,
        sessionId,
        threadId,
        generationId,
        backend,
        memberConfigVersion,
        memberConfigFingerprint,
        requestId,
        mode,
        state,
        rebuildReason,
        inputHash,
        contextText,
        contextBytes,
        JSON.stringify(targetVisibility ?? [roleId]),
        JSON.stringify(sourcesSummary),
        JSON.stringify(omissions),
        ts,
        ts,
      );

    const insertItem = store.db.prepare(
      "INSERT INTO context_delivery_items (" +
        "id, delivery_id, project_id, session_id, purpose, generation_id, source_kind, source_id, " +
        "source_version, source_hash, effective_status, change_type, segment_start, segment_end, total_bytes, complete, visibility_json, created_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const item of deliveredItems) {
      insertItem.run(
        item.id,
        deliveryId,
        store.projectId,
        sessionId,
        purpose,
        generationId,
        item.kind,
        item.sourceId,
        item.version,
        item.hash,
        item.effectiveStatus,
        item.changeType,
        item.segmentStart,
        item.segmentEnd,
        item.totalBytes,
        item.complete ? 1 : 0,
        JSON.stringify(item.visibility),
        ts,
      );
    }
    if (!nested) store.db.exec("COMMIT");
  } catch (err) {
    if (!nested) {
      try {
        store.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    }
    throw err;
  }

  const savedRow = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ?")
    .get(deliveryId) as Record<string, unknown>;
  const projection = parseDeliveryProjectionRow(savedRow, deliveredItems);
  ensureContextDeliveryResourceRegistered(store, projection);
  return {
    ...projection,
    contextText,
  };
}

export interface BindContextDeliveryInput {
  agentRequestId: string;
  prompt: string;
  projectId?: string;
  roleId?: string;
  taskId?: string;
  roundId?: string;
  candidateId?: string;
  purpose?: AgentPurpose;
  sessionId?: string | null;
  backend?: string;
  memberConfigVersion?: number;
  memberConfigFingerprint?: string | null;
}

export function markContextDeliveryRebuildRequired(
  store: WorkspaceStore,
  deliveryId: string,
  reason: string,
): void {
  if (store.workspaceMode === "restored-read-only" || !hasContextDeliveryTables(store)) return;
  const ts = nowIso();
  store.db
    .prepare(
      "UPDATE context_deliveries SET state = 'rebuild_required', rebuild_reason = ?, updated_at = ? " +
        "WHERE id = ? AND project_id = ? AND state = 'planned'",
    )
    .run(reason, ts, deliveryId, store.projectId);
  const row = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ? AND project_id = ?")
    .get(deliveryId, store.projectId) as Record<string, unknown> | undefined;
  if (row) {
    writeDeliveryMetadataFile(store, parseDeliveryProjectionRow(row, loadDeliveryItems(store, deliveryId)));
  }
}

export function bindContextDeliveryToRequest(
  store: WorkspaceStore,
  deliveryId: string,
  input: BindContextDeliveryInput,
): void {
  if (store.workspaceMode === "restored-read-only" || !hasContextDeliveryTables(store)) return;
  const row = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ? AND project_id = ?")
    .get(deliveryId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new CollaborationError("not_found", `context delivery not found: ${deliveryId}`);
  }
  const currentState = String(row.state) as ContextDeliveryState;
  if (currentState !== "planned") {
    throw new CollaborationError(
      "conflict",
      `context delivery '${deliveryId}' cannot be bound in state '${currentState}'`,
    );
  }
  if (row.agent_request_id != null && String(row.agent_request_id) !== input.agentRequestId) {
    throw new CollaborationError(
      "conflict",
      `context delivery '${deliveryId}' is already bound to another agent request`,
    );
  }

  // CTX-F01: Strict identity binding verification
  if (input.projectId !== undefined && input.projectId !== String(row.project_id)) {
    throw new CollaborationError("conflict", "context delivery projectId mismatch");
  }
  if (input.roleId !== undefined && input.roleId !== String(row.role_id)) {
    throw new CollaborationError("conflict", "context delivery roleId mismatch");
  }
  if (input.taskId !== undefined && input.taskId !== String(row.task_id)) {
    throw new CollaborationError("conflict", "context delivery taskId mismatch");
  }
  if (input.roundId !== undefined && input.roundId !== String(row.round_id)) {
    throw new CollaborationError("conflict", "context delivery roundId mismatch");
  }
  if (input.candidateId !== undefined && input.candidateId !== String(row.candidate_id)) {
    throw new CollaborationError("conflict", "context delivery candidateId mismatch");
  }
  if (input.purpose !== undefined && input.purpose !== String(row.purpose)) {
    throw new CollaborationError("conflict", "context delivery purpose mismatch");
  }
  if (input.backend !== undefined && input.backend !== String(row.backend)) {
    throw new CollaborationError("conflict", "context delivery backend mismatch");
  }
  if (
    input.memberConfigVersion !== undefined &&
    input.memberConfigVersion !== Number(row.member_config_version ?? 1)
  ) {
    throw new CollaborationError("conflict", "context delivery memberConfigVersion mismatch");
  }
  if (
    input.memberConfigFingerprint !== undefined &&
    (input.memberConfigFingerprint ?? null) !==
      (row.member_config_fingerprint == null ? null : String(row.member_config_fingerprint))
  ) {
    throw new CollaborationError("conflict", "context delivery memberConfigFingerprint mismatch");
  }
  const storedSessionId = row.session_id == null ? null : String(row.session_id);
  if (storedSessionId !== null && input.sessionId !== undefined && input.sessionId !== storedSessionId) {
    throw new CollaborationError("conflict", "context delivery sessionId mismatch");
  }

  // CTX-F02: Re-verify live source freshness before allowing request binding/sending
  const items = loadDeliveryItems(store, deliveryId);
  const freshness = verifyPreparedDeliveryStillValid(store, row, items);
  if (!freshness.ok) {
    const staleTs = nowIso();
    store.db
      .prepare(
        "UPDATE context_deliveries SET state = 'rebuild_required', rebuild_reason = ?, updated_at = ? " +
          "WHERE id = ? AND project_id = ? AND state = 'planned'",
      )
      .run(freshness.reason, staleTs, deliveryId, store.projectId);
    const updatedStale = store.db
      .prepare("SELECT * FROM context_deliveries WHERE id = ?")
      .get(deliveryId) as Record<string, unknown>;
    writeDeliveryMetadataFile(store, parseDeliveryProjectionRow(updatedStale, items));
    throw new CollaborationError(
      "conflict",
      `prepared context delivery is stale (${freshness.reason}); rebuild required before binding request`,
    );
  }

  // CTX-F01: Outbound prompt MUST contain the complete prepared contextText verbatim (no omission, truncation, or alteration)
  const expectedContextText = String(row.context_text);
  if (typeof input.prompt !== "string" || !input.prompt.includes(expectedContextText)) {
    throw new CollaborationError(
      "conflict",
      "outbound prompt does not contain the complete prepared contextText verbatim",
    );
  }

  const payloadHash = sha256Hex(input.prompt);
  const promptBytes = Buffer.byteLength(input.prompt, "utf8");
  const ts = nowIso();
  store.db
    .prepare(
      "UPDATE context_deliveries SET agent_request_id = ?, payload_hash = ?, prompt_bytes = ?, " +
        "session_id = COALESCE(session_id, ?), updated_at = ? " +
        "WHERE id = ? AND project_id = ? AND state = 'planned'",
    )
    .run(
      input.agentRequestId,
      payloadHash,
      promptBytes,
      input.sessionId ?? null,
      ts,
      deliveryId,
      store.projectId,
    );
  const boundRow = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ?")
    .get(deliveryId) as Record<string, unknown>;
  writeDeliveryMetadataFile(store, parseDeliveryProjectionRow(boundRow, items));
}

export interface VerifyBoundDeliveryRequest {
  id: string;
  projectId: string;
  roleId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  purpose: AgentPurpose;
  sessionId: string | null;
  backend: string;
  memberConfigVersion: number;
  memberConfigFingerprint: string | null;
  prompt: string;
}

export function verifyBoundDeliveryForExecution(
  store: WorkspaceStore,
  deliveryId: string,
  req: VerifyBoundDeliveryRequest,
): void {
  if (!hasContextDeliveryTables(store)) {
    throw new CollaborationError("conflict", "context delivery tables are unavailable");
  }
  const row = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ? AND project_id = ?")
    .get(deliveryId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new CollaborationError("not_found", `context delivery not found: ${deliveryId}`);
  }
  const currentState = String(row.state) as ContextDeliveryState;
  if (currentState === "unknown") {
    throw new CollaborationError(
      "conflict",
      `context delivery '${deliveryId}' is in unknown state and cannot be auto-resent`,
    );
  }
  if (currentState !== "planned" && currentState !== "in_flight") {
    throw new CollaborationError(
      "conflict",
      `context delivery '${deliveryId}' cannot execute in state '${currentState}'`,
    );
  }
  if (row.agent_request_id == null || String(row.agent_request_id) !== req.id) {
    throw new CollaborationError(
      "conflict",
      `context delivery '${deliveryId}' is not bound to agent request '${req.id}'`,
    );
  }

  // Identity binding verification
  if (
    String(row.project_id) !== req.projectId ||
    String(row.role_id) !== req.roleId ||
    String(row.task_id) !== req.taskId ||
    String(row.round_id) !== req.roundId ||
    String(row.candidate_id) !== req.candidateId ||
    String(row.purpose) !== req.purpose ||
    String(row.backend) !== req.backend ||
    Number(row.member_config_version ?? 1) !== req.memberConfigVersion ||
    (row.member_config_fingerprint == null ? null : String(row.member_config_fingerprint)) !==
      (req.memberConfigFingerprint ?? null)
  ) {
    throw new CollaborationError(
      "conflict",
      `context delivery '${deliveryId}' identity does not match bound agent request '${req.id}'`,
    );
  }
  const storedSessionId = row.session_id == null ? null : String(row.session_id);
  if (req.sessionId !== null && storedSessionId !== null && storedSessionId !== req.sessionId) {
    throw new CollaborationError(
      "conflict",
      `context delivery '${deliveryId}' sessionId does not match bound agent request '${req.id}'`,
    );
  }

  // Prompt verbatim & payload hash verification
  const expectedContextText = String(row.context_text ?? "");
  if (!req.prompt.includes(expectedContextText)) {
    throw new CollaborationError(
      "conflict",
      `bound agent request '${req.id}' prompt does not contain prepared contextText verbatim`,
    );
  }
  const storedPayloadHash = row.payload_hash == null ? null : String(row.payload_hash);
  if (storedPayloadHash === null || storedPayloadHash !== sha256Hex(req.prompt)) {
    throw new CollaborationError(
      "conflict",
      `bound agent request '${req.id}' payload hash does not match context delivery '${deliveryId}'`,
    );
  }

  // CTX-F02: Pre-send live source freshness verification before returning executable request/prompt
  const items = loadDeliveryItems(store, deliveryId);
  const freshness = verifyPreparedDeliveryStillValid(store, row, items);
  if (!freshness.ok) {
    if (currentState === "planned") {
      markContextDeliveryRebuildRequired(store, deliveryId, freshness.reason);
    }
    throw new CollaborationError(
      "conflict",
      `prepared context delivery '${deliveryId}' is stale (${freshness.reason}); rebuild required before execution`,
    );
  }
}

export function markContextDeliveryInFlight(
  store: WorkspaceStore,
  input: { agentRequestId: string; sessionId: string; threadId: string; attemptId: string },
): void {
  if (store.workspaceMode === "restored-read-only" || !hasContextDeliveryTables(store)) return;
  const row = store.db
    .prepare(
      "SELECT id, session_id, generation_id, state FROM context_deliveries WHERE agent_request_id = ? AND project_id = ?",
    )
    .get(input.agentRequestId, store.projectId) as
    | { id?: string; session_id?: string | null; generation_id?: string; state?: string }
    | undefined;
  if (!row?.id || (row.state !== "planned" && row.state !== "in_flight")) return;

  const ts = nowIso();
  const nextGenId =
    row.generation_id && row.generation_id.startsWith("pending:")
      ? `gen:${input.sessionId}`
      : String(row.generation_id ?? `gen:${input.sessionId}`);
  store.db
    .prepare(
      "UPDATE context_deliveries SET state = 'in_flight', session_id = COALESCE(session_id, ?), " +
        "thread_id = COALESCE(thread_id, ?), generation_id = ?, attempt_id = ?, updated_at = ? " +
        "WHERE id = ? AND project_id = ? AND state IN ('planned','in_flight')",
    )
    .run(input.sessionId, input.threadId, nextGenId, input.attemptId, ts, row.id, store.projectId);

  store.db
    .prepare(
      "UPDATE context_delivery_items SET session_id = COALESCE(session_id, ?), generation_id = ? " +
        "WHERE delivery_id = ? AND project_id = ?",
    )
    .run(input.sessionId, nextGenId, row.id, store.projectId);

  const updatedRow = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ? AND project_id = ?")
    .get(row.id, store.projectId) as Record<string, unknown> | undefined;
  if (updatedRow) {
    writeDeliveryMetadataFile(store, parseDeliveryProjectionRow(updatedRow, loadDeliveryItems(store, row.id)));
  }
}

export function reconcileContextDelivery(
  store: WorkspaceStore,
  id: string,
): ContextDeliveryProjection {
  assertWritableForCollaboration(store, "reconcileContextDelivery");
  const deliveryId = requireNonEmptyString(id, "id");
  const row = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ? AND project_id = ?")
    .get(deliveryId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new CollaborationError("not_found", `context delivery not found: ${deliveryId}`);
  }
  const currentState = String(row.state) as ContextDeliveryState;
  if (currentState === "acknowledged" || currentState === "rebuild_required") {
    return parseDeliveryProjectionRow(row, loadDeliveryItems(store, deliveryId));
  }

  const agentRequestId = row.agent_request_id == null ? null : String(row.agent_request_id);
  if (!agentRequestId) {
    return parseDeliveryProjectionRow(row, loadDeliveryItems(store, deliveryId));
  }

  const reqRow = store.db
    .prepare("SELECT * FROM agent_requests WHERE id = ? AND project_id = ?")
    .get(agentRequestId, store.projectId) as Record<string, unknown> | undefined;
  if (!reqRow) {
    return parseDeliveryProjectionRow(row, loadDeliveryItems(store, deliveryId));
  }

  const attemptId = row.attempt_id == null ? null : String(row.attempt_id);
  const attemptRow = attemptId
    ? (store.db
        .prepare("SELECT * FROM agent_attempts WHERE id = ? AND project_id = ?")
        .get(attemptId, store.projectId) as Record<string, unknown> | undefined)
    : (store.db
        .prepare("SELECT * FROM agent_attempts WHERE agent_request_id = ? AND project_id = ? ORDER BY attempt DESC LIMIT 1")
        .get(agentRequestId, store.projectId) as Record<string, unknown> | undefined);

  if (!attemptRow) {
    return parseDeliveryProjectionRow(row, loadDeliveryItems(store, deliveryId));
  }

  const attemptState = String(attemptRow.state);
  if (attemptState === "starting" || attemptState === "running") {
    return parseDeliveryProjectionRow(row, loadDeliveryItems(store, deliveryId));
  }

  const sessionRow = store.db
    .prepare("SELECT * FROM agent_sessions WHERE id = ? AND project_id = ?")
    .get(String(attemptRow.session_id), store.projectId) as Record<string, unknown> | undefined;

  const ts = nowIso();
  const resolvedAttemptId = String(attemptRow.id);
  const resolvedSessionId = String(attemptRow.session_id);
  const resolvedThreadId = String(attemptRow.thread_id ?? "");
  const resolvedTurnId = attemptRow.turn_id == null ? "" : String(attemptRow.turn_id).trim();
  const storedSessionId = row.session_id == null ? null : String(row.session_id);
  const storedPayloadHash = row.payload_hash == null ? null : String(row.payload_hash);
  const actualPrompt = String(reqRow.prompt ?? "");
  const actualPromptHash = sha256Hex(actualPrompt);
  const expectedContextText = String(row.context_text ?? "");

  const identityConsistent =
    Boolean(sessionRow) &&
    String(reqRow.project_id) === String(row.project_id) &&
    String(reqRow.role_id) === String(row.role_id) &&
    String(reqRow.task_id) === String(row.task_id) &&
    String(reqRow.round_id) === String(row.round_id) &&
    String(reqRow.candidate_id) === String(row.candidate_id) &&
    String(reqRow.purpose) === String(row.purpose) &&
    String(reqRow.backend) === String(row.backend) &&
    Number(reqRow.member_config_version ?? 1) === Number(row.member_config_version ?? 1) &&
    (reqRow.member_config_fingerprint == null ? null : String(reqRow.member_config_fingerprint)) ===
      (row.member_config_fingerprint == null ? null : String(row.member_config_fingerprint)) &&
    String(sessionRow!.role_id) === String(row.role_id) &&
    String(sessionRow!.purpose) === String(row.purpose) &&
    (storedSessionId === null || storedSessionId === resolvedSessionId) &&
    resolvedThreadId.length > 0 &&
    resolvedThreadId === String(sessionRow!.thread_id) &&
    storedPayloadHash !== null &&
    storedPayloadHash === actualPromptHash &&
    actualPrompt.includes(expectedContextText);

  const nested = Boolean((store.db as { isTransaction?: boolean }).isTransaction);
  if (!nested) store.db.exec("BEGIN IMMEDIATE");
  try {
    if (attemptState === "succeeded") {
      if (identityConsistent && resolvedTurnId.length > 0) {
        const nextGenId =
          String(row.generation_id).startsWith("pending:")
            ? `gen:${resolvedSessionId}`
            : String(row.generation_id);
        store.db
          .prepare(
            "UPDATE context_deliveries SET state = 'acknowledged', session_id = ?, thread_id = ?, generation_id = ?, " +
              "attempt_id = ?, turn_id = ?, acknowledged_at = COALESCE(acknowledged_at, ?), updated_at = ? " +
              "WHERE id = ? AND project_id = ? AND state IN ('planned','in_flight')",
          )
          .run(
            resolvedSessionId,
            resolvedThreadId,
            nextGenId,
            resolvedAttemptId,
            resolvedTurnId,
            ts,
            ts,
            deliveryId,
            store.projectId,
          );
        store.db
          .prepare(
            "UPDATE context_delivery_items SET session_id = COALESCE(session_id, ?), generation_id = ? " +
              "WHERE delivery_id = ? AND project_id = ?",
          )
          .run(resolvedSessionId, nextGenId, deliveryId, store.projectId);
      } else {
        store.db
          .prepare(
            "UPDATE context_deliveries SET state = 'unknown', attempt_id = COALESCE(attempt_id, ?), updated_at = ? " +
              "WHERE id = ? AND project_id = ? AND state IN ('planned','in_flight')",
          )
          .run(resolvedAttemptId, ts, deliveryId, store.projectId);
      }
    } else if (attemptState === "failed" || attemptState === "cancelled" || attemptState === "timed_out") {
      store.db
        .prepare(
          "UPDATE context_deliveries SET state = 'failed', session_id = COALESCE(session_id, ?), " +
            "thread_id = COALESCE(thread_id, ?), attempt_id = COALESCE(attempt_id, ?), updated_at = ? " +
            "WHERE id = ? AND project_id = ? AND state IN ('planned','in_flight')",
        )
        .run(resolvedSessionId, resolvedThreadId || null, resolvedAttemptId, ts, deliveryId, store.projectId);
    } else {
      store.db
        .prepare(
          "UPDATE context_deliveries SET state = 'unknown', session_id = COALESCE(session_id, ?), " +
            "thread_id = COALESCE(thread_id, ?), attempt_id = COALESCE(attempt_id, ?), updated_at = ? " +
            "WHERE id = ? AND project_id = ? AND state IN ('planned','in_flight')",
        )
        .run(resolvedSessionId, resolvedThreadId || null, resolvedAttemptId, ts, deliveryId, store.projectId);
    }
    if (!nested) store.db.exec("COMMIT");
  } catch (err) {
    if (!nested) {
      try {
        store.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
    }
    throw err;
  }

  const updated = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ? AND project_id = ?")
    .get(deliveryId, store.projectId) as Record<string, unknown>;
  const finalItems = loadDeliveryItems(store, deliveryId);
  const projection = parseDeliveryProjectionRow(updated, finalItems);
  writeDeliveryMetadataFile(store, projection);

  // CTX-F03: Release delivery consumer ONLY when acknowledged AND all source segments are complete;
  // keep consumer active for unknown or incomplete chunks!
  if (projection.state === "acknowledged") {
    const allComplete = finalItems.every((i) => i.complete);
    if (allComplete) {
      releaseContextDeliveryResource(store, deliveryId);
    }
    // If this delivery completed any source that had earlier incomplete chunks in the same session generation, release those superseded deliveries
    const completedKeys = new Set(
      finalItems.filter((i) => i.complete).map((i) => `${i.kind}:${i.sourceId}`),
    );
    if (completedKeys.size > 0 && projection.sessionId) {
      const priorRows = store.db
        .prepare(
          "SELECT id FROM context_deliveries WHERE project_id = ? AND session_id = ? AND purpose = ? AND generation_id = ? AND state = 'acknowledged' AND id != ?",
        )
        .all(store.projectId, projection.sessionId, projection.purpose, projection.generationId, deliveryId) as Array<{
        id?: string;
      }>;
      for (const pr of priorRows) {
        if (!pr.id) continue;
        const pItems = loadDeliveryItems(store, pr.id);
        const allNowDone = pItems.every((pi) => pi.complete || completedKeys.has(`${pi.kind}:${pi.sourceId}`));
        if (allNowDone) {
          releaseContextDeliveryResource(store, pr.id, `ctx-del-rel-superseded:${pr.id}`);
        }
      }
    }
  }
  return projection;
}

export function reconcileDeliveryByAgentRequestId(
  store: WorkspaceStore,
  agentRequestId: string,
): ContextDeliveryProjection | null {
  if (store.workspaceMode === "restored-read-only" || !hasContextDeliveryTables(store)) return null;
  const row = store.db
    .prepare("SELECT id FROM context_deliveries WHERE agent_request_id = ? AND project_id = ? LIMIT 1")
    .get(agentRequestId, store.projectId) as { id?: string } | undefined;
  if (!row?.id) return null;
  return reconcileContextDelivery(store, row.id);
}

export function reconcilePendingContextDeliveries(store: WorkspaceStore): number {
  if (store.workspaceMode === "restored-read-only" || !hasContextDeliveryTables(store)) return 0;
  const rows = store.db
    .prepare(
      "SELECT id FROM context_deliveries WHERE project_id = ? AND state IN ('planned','in_flight') AND agent_request_id IS NOT NULL",
    )
    .all(store.projectId) as Array<{ id?: string }>;
  let count = 0;
  for (const r of rows) {
    if (!r.id) continue;
    const before = store.db
      .prepare("SELECT state FROM context_deliveries WHERE id = ?")
      .get(r.id) as { state?: string } | undefined;
    const after = reconcileContextDelivery(store, r.id);
    if (before?.state !== after.state) count += 1;
  }
  return count;
}

export function getContextDelivery(
  store: WorkspaceStore,
  id: string,
  viewerRoleId?: string,
): ContextDeliveryProjection {
  const deliveryId = requireNonEmptyString(id, "id");
  if (viewerRoleId !== undefined && !store.hasRole(viewerRoleId)) {
    throw new CollaborationError("invalid_input", `unknown roleId: ${viewerRoleId}`);
  }
  if (!hasContextDeliveryTables(store)) {
    throw new CollaborationError("not_found", `context delivery not found: ${deliveryId}`);
  }
  const row = store.db
    .prepare("SELECT * FROM context_deliveries WHERE id = ? AND project_id = ?")
    .get(deliveryId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new CollaborationError("not_found", `context delivery not found: ${deliveryId}`);
  }
  const deliveryVis = parseJsonArray(row.visibility_json);
  if (viewerRoleId !== undefined) {
    const ownerRole = String(row.role_id);
    if (ownerRole !== viewerRoleId && !isVisibleToRole(deliveryVis, viewerRoleId)) {
      throw new CollaborationError("forbidden", "context delivery is not visible to this role");
    }
  }
  const items = loadDeliveryItems(store, deliveryId).filter(
    (item) => viewerRoleId === undefined || isVisibleToRole(item.visibility, viewerRoleId),
  );
  return parseDeliveryProjectionRow(row, items);
}

export function listContextDeliveries(
  store: WorkspaceStore,
  query: ListContextDeliveriesQuery = {},
): { available: boolean; items: ContextDeliveryProjection[] } {
  if (query.roleId !== undefined && !store.hasRole(query.roleId)) {
    throw new CollaborationError("invalid_input", `unknown roleId: ${query.roleId}`);
  }
  if (query.taskId !== undefined && !store.hasTask(query.taskId)) {
    throw new CollaborationError("not_found", `task not found: ${query.taskId}`);
  }
  if (query.roundId !== undefined && query.taskId !== undefined && !store.hasRound(query.taskId, query.roundId)) {
    throw new CollaborationError("not_found", `round not found: ${query.roundId}`);
  }
  if (!hasContextDeliveryTables(store)) {
    return { available: false, items: [] };
  }

  const limit = Math.min(50, Math.max(1, query.limit ?? 50));
  const conditions = ["project_id = ?"];
  const params: Array<string | number> = [store.projectId];
  if (query.roleId !== undefined) {
    conditions.push("role_id = ?");
    params.push(query.roleId);
  }
  if (query.taskId !== undefined) {
    conditions.push("task_id = ?");
    params.push(query.taskId);
  }
  if (query.roundId !== undefined) {
    conditions.push("round_id = ?");
    params.push(query.roundId);
  }
  params.push(limit);

  const rows = store.db
    .prepare(
      `SELECT * FROM context_deliveries WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...params) as Array<Record<string, unknown>>;

  const items = rows.map((row) => {
    const dItems = loadDeliveryItems(store, String(row.id)).filter(
      (item) => query.roleId === undefined || isVisibleToRole(item.visibility, query.roleId),
    );
    return parseDeliveryProjectionRow(row, dItems);
  });
  return { available: true, items };
}
