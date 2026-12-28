import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import {
  isResourceClaimedByPendingCleanup,
  readAllStoredResources,
  ResourceStore,
  type CleanedResourceMetadata,
  type ResourceRecord,
} from "../memory/resource-store.ts";
import { assertContained, type WorkspaceStore } from "./project-store.ts";

const {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} = fs;

export type WorkspaceErrorCode =
  | "INVALID_INPUT"
  | "PATH_UNSAFE"
  | "IDENTITY_MISMATCH"
  | "REQUEST_CONFLICT"
  | "SOURCE_CHANGED"
  | "LEASE_HELD"
  | "LEASE_MISMATCH"
  | "INCOMPLETE"
  | "NOT_FOUND"
  | "RESOURCE_BUSY"
  | "READ_ONLY_RESTORE";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export interface CandidateRequest {
  projectId: string;
  taskId: string;
  roundId: string;
  operationId: string;
  inputs: string[];
  exclusions: string[];
}

export interface CreateCandidateOptions {
  beforeCommit?: () => void | Promise<void>;
  afterReadyMetadata?: () => void | Promise<void>;
}

export interface BaselineFileEntry {
  path: string;
  type: "file";
  bytes: number;
  sha256: string;
}

export interface CandidateBaseline {
  schemaVersion: 1;
  projectId: string;
  taskId: string;
  roundId: string;
  candidateId: string;
  operationId: string;
  requestFingerprint: string;
  inputs: string[];
  exclusions: string[];
  directories: string[];
  pathTypes: Record<string, "file" | "directory">;
  entries: BaselineFileEntry[];
  createdAt: string;
}

export interface CandidateRecord {
  candidateId: string;
  projectId: string;
  taskId: string;
  roundId: string;
  operationId: string;
  state: "ready";
  inputs: string[];
  exclusions: string[];
  sourcePath: string;
  metadataPath: string;
  baselinePath: string;
  createdAt: string;
  materialsCleaned?: true;
  cleanupNote?: string;
  cleaned?: CleanedResourceMetadata;
}

export interface CandidateChange {
  path: string;
  operation: "add" | "modify" | "delete";
}

export interface CandidateComparison {
  sourceChanges: CandidateChange[];
  candidateChanges: CandidateChange[];
}

interface ScannedFile {
  path: string;
  type: "file";
  bytes: number;
  sha256: string;
  content?: Buffer;
}

interface ScannedScope {
  directories: string[];
  pathTypes: Record<string, "file" | "directory">;
  files: ScannedFile[];
}

export interface StoredCandidateState {
  candidateId: string;
  projectId: string;
  taskId: string;
  roundId: string;
  operationId: string;
  requestFingerprint: string;
  state: "pending" | "committing" | "ready" | "incomplete";
  attemptId: string;
  inputs: string[];
  exclusions: string[];
  metadataSha256: string | null;
  expectedMetaSha256?: string | null;
  expectedReadyMetaSha256: string | null;
  baselineSha256: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

interface StoredCandidateOpIndex {
  candidateId: string;
  projectId: string;
  operationId: string;
  requestFingerprint: string;
  state?: StoredCandidateState;
}

const CANDIDATE_OP_KEY_PREFIX = "__pa_internal__:candidate_op:";
const CANDIDATE_ID_KEY_PREFIX = "__pa_internal__:candidate_id:";
const FORBIDDEN_SEGMENTS = new Set([".git", ".personal-agent", "node_modules"]);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function now(): string {
  return new Date().toISOString();
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256Json(value: unknown): string {
  return sha256Bytes(new TextEncoder().encode(JSON.stringify(value)));
}

function encodeJsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

function atomicWriteBytes(targetPath: string, bytes: Uint8Array): string {
  const tmp = `${targetPath}.tmp-${randomUUID()}`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, targetPath);
  return sha256Bytes(bytes);
}

function atomicWriteJson(targetPath: string, value: unknown): string {
  return atomicWriteBytes(targetPath, encodeJsonBytes(value));
}

export function assertWorkspaceIntact(workspace: WorkspaceStore): void {
  if (!workspace || typeof workspace !== "object" || !workspace.db || !workspace.root || !workspace.dataPath) {
    throw new WorkspaceError("INVALID_INPUT", "valid WorkspaceStore is required");
  }
  try {
    assertContained(workspace.root, workspace.dataPath);
    const metaPath = join(workspace.dataPath, "metadata.json");
    assertContained(workspace.root, metaPath);
    if (!existsSync(metaPath)) {
      throw new Error("workspace metadata is missing");
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    if (meta.status !== "committed" || meta.projectId !== workspace.projectId || meta.root !== workspace.root) {
      throw new Error("workspace identity mismatch");
    }
    workspace.assertIntact();
    const row = workspace.db.prepare("SELECT id FROM workspace LIMIT 1").get() as { id?: string } | undefined;
    if (!row || row.id !== workspace.projectId) {
      throw new Error("workspace database identity mismatch");
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/link|reparse|escapes/i.test(msg)) {
      throw new WorkspaceError("PATH_UNSAFE", msg);
    }
    throw new WorkspaceError("IDENTITY_MISMATCH", msg);
  }
}

function hasTaskInDb(workspace: WorkspaceStore, taskId: string): boolean {
  return Boolean(workspace.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(taskId));
}

function hasRoundInDb(workspace: WorkspaceStore, taskId: string, roundId: string): boolean {
  return Boolean(workspace.db.prepare("SELECT 1 FROM rounds WHERE id = ? AND task_id = ?").get(roundId, taskId));
}

function readCandidateOp(workspace: WorkspaceStore, operationId: string): StoredCandidateOpIndex | null {
  const row = workspace.db.prepare(
    "SELECT fingerprint, result FROM requests WHERE key = ?",
  ).get(`${CANDIDATE_OP_KEY_PREFIX}${operationId}`) as { fingerprint: string; result: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.result) as StoredCandidateOpIndex;
  } catch {
    throw new WorkspaceError("IDENTITY_MISMATCH", "corrupt candidate operation record");
  }
}

export function readCandidateState(workspace: WorkspaceStore, candidateId: string): StoredCandidateState | null {
  const row = workspace.db.prepare(
    "SELECT fingerprint, result FROM requests WHERE key = ?",
  ).get(`${CANDIDATE_ID_KEY_PREFIX}${candidateId}`) as { fingerprint: string; result: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.result) as StoredCandidateState;
  } catch {
    throw new WorkspaceError("IDENTITY_MISMATCH", "corrupt candidate state record");
  }
}

function writeCandidateState(workspace: WorkspaceStore, state: StoredCandidateState): void {
  const opIndex: StoredCandidateOpIndex = {
    candidateId: state.candidateId,
    projectId: state.projectId,
    operationId: state.operationId,
    requestFingerprint: state.requestFingerprint,
    state,
  };
  let inTx = false;
  workspace.db.exec("BEGIN IMMEDIATE");
  inTx = true;
  try {
    workspace.db.prepare(
      "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
    ).run(
      `${CANDIDATE_OP_KEY_PREFIX}${state.operationId}`,
      state.requestFingerprint,
      JSON.stringify(opIndex),
    );
    workspace.db.prepare(
      "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
    ).run(
      `${CANDIDATE_ID_KEY_PREFIX}${state.candidateId}`,
      state.requestFingerprint,
      JSON.stringify(state),
    );
    workspace.db.exec("COMMIT");
    inTx = false;
  } catch (error) {
    if (inTx) {
      try {
        workspace.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
    }
    throw error;
  }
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

function normalizeRelativePath(raw: unknown, field: string): string {
  if (typeof raw !== "string") {
    throw new WorkspaceError("INVALID_INPUT", `${field} entry must be a string`);
  }
  if (raw.length === 0 || raw.length > 260 || raw.trim().length === 0 || raw.trim() !== raw) {
    throw new WorkspaceError("INVALID_INPUT", `${field} entry must be a non-empty relative path`);
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new WorkspaceError("PATH_UNSAFE", `${field} entry contains control characters`);
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    throw new WorkspaceError("PATH_UNSAFE", `${field} entry must be relative, not absolute: ${raw}`);
  }
  if (raw.includes("//") || raw.includes("\\\\") || raw.endsWith("/") || raw.endsWith("\\")) {
    throw new WorkspaceError("PATH_UNSAFE", `${field} entry has empty path segments: ${raw}`);
  }
  const segments = raw.split(/[\\/]/);
  for (const segment of segments) {
    if (!segment || segment === ".") {
      throw new WorkspaceError("INVALID_INPUT", `${field} entry contains invalid segment: ${raw}`);
    }
    if (segment === "..") {
      throw new WorkspaceError("PATH_UNSAFE", `${field} entry cannot traverse upward: ${raw}`);
    }
    if (/[<>:"|?*]/.test(segment) || segment.endsWith(".") || segment.endsWith(" ")) {
      throw new WorkspaceError("PATH_UNSAFE", `${field} entry contains invalid Windows path segment: ${raw}`);
    }
    if (WINDOWS_RESERVED.test(segment)) {
      throw new WorkspaceError("PATH_UNSAFE", `${field} entry uses reserved Windows device name: ${raw}`);
    }
    if (FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) {
      throw new WorkspaceError("PATH_UNSAFE", `${field} entry cannot reference restricted directory: ${raw}`);
    }
  }
  return segments.join("/");
}

function validatePathList(rawList: unknown, field: string, allowEmpty: boolean): string[] {
  if (!Array.isArray(rawList)) {
    throw new WorkspaceError("INVALID_INPUT", `${field} must be an array of strings`);
  }
  if (!allowEmpty && rawList.length === 0) {
    throw new WorkspaceError("INVALID_INPUT", `${field} must not be empty`);
  }
  const normalized = rawList.map((item) => normalizeRelativePath(item, field));
  for (let i = 0; i < normalized.length; i += 1) {
    const a = normalized[i].toLowerCase();
    for (let j = i + 1; j < normalized.length; j += 1) {
      const b = normalized[j].toLowerCase();
      if (a === b) {
        throw new WorkspaceError("INVALID_INPUT", `${field} contains duplicate or case-conflicting paths`);
      }
      if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
        throw new WorkspaceError("INVALID_INPUT", `${field} contains overlapping parent/child paths`);
      }
    }
  }
  return normalized;
}

function validateRequestAndOptions(
  request: unknown,
  options: unknown,
  allowEmptyInputs = false,
): {
  projectId: string;
  taskId: string;
  roundId: string;
  operationId: string;
  inputs: string[];
  exclusions: string[];
  beforeCommit?: () => void | Promise<void>;
  afterReadyMetadata?: () => void | Promise<void>;
} {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new WorkspaceError("INVALID_INPUT", "candidate request must be an object");
  }
  const reqRecord = request as Record<string, unknown>;
  const allowedKeys = new Set(["projectId", "taskId", "roundId", "operationId", "inputs", "exclusions"]);
  for (const key of Object.keys(reqRecord)) {
    if (!allowedKeys.has(key)) {
      throw new WorkspaceError("INVALID_INPUT", `unexpected field in candidate request: ${key}`);
    }
  }
  if (options !== undefined) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new WorkspaceError("INVALID_INPUT", "options must be an object");
    }
    const optRecord = options as Record<string, unknown>;
    const allowedOptions = new Set(["beforeCommit", "afterReadyMetadata"]);
    for (const key of Object.keys(optRecord)) {
      if (!allowedOptions.has(key)) {
        throw new WorkspaceError("INVALID_INPUT", `unexpected option: ${key}`);
      }
    }
    if (optRecord.beforeCommit !== undefined && typeof optRecord.beforeCommit !== "function") {
      throw new WorkspaceError("INVALID_INPUT", "options.beforeCommit must be a function");
    }
    if (optRecord.afterReadyMetadata !== undefined && typeof optRecord.afterReadyMetadata !== "function") {
      throw new WorkspaceError("INVALID_INPUT", "options.afterReadyMetadata must be a function");
    }
  }

  const projectId = assertNonEmptyString(reqRecord.projectId, "projectId");
  const taskId = assertNonEmptyString(reqRecord.taskId, "taskId");
  const roundId = assertNonEmptyString(reqRecord.roundId, "roundId");
  const operationId = assertNonEmptyString(reqRecord.operationId, "operationId");
  const inputs = validatePathList(reqRecord.inputs, "inputs", allowEmptyInputs);
  const exclusions = validatePathList(reqRecord.exclusions, "exclusions", true);

  for (const ex of exclusions) {
    const exLower = ex.toLowerCase();
    for (const inp of inputs) {
      if (exLower === inp.toLowerCase()) {
        throw new WorkspaceError("INVALID_INPUT", `exclusion cannot exclude explicit input itself: ${ex}`);
      }
    }
    const coveredByInput = inputs.some((inp) => exLower.startsWith(`${inp.toLowerCase()}/`));
    if (!coveredByInput) {
      throw new WorkspaceError("INVALID_INPUT", `exclusion must be strictly inside an explicit input: ${ex}`);
    }
  }

  return {
    projectId,
    taskId,
    roundId,
    operationId,
    inputs,
    exclusions,
    beforeCommit: (options as CreateCandidateOptions | undefined)?.beforeCommit,
    afterReadyMetadata: (options as CreateCandidateOptions | undefined)?.afterReadyMetadata,
  };
}

function assertRealPathSegment(rootReal: string, relPath: string, requireExists: boolean): {
  exists: boolean;
  fullPath: string;
  isDirectory: boolean;
  isFile: boolean;
} {
  const segments = relPath.split("/");
  let current = rootReal;
  const walked: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    walked.push(seg);
    current = join(current, seg);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        if (requireExists) {
          throw new WorkspaceError("INVALID_INPUT", `input path does not exist: ${relPath}`);
        }
        return { exists: false, fullPath: current, isDirectory: false, isFile: false };
      }
      throw new WorkspaceError("PATH_UNSAFE", `cannot stat path ${relPath}: ${String(error)}`);
    }
    if (st.isSymbolicLink()) {
      throw new WorkspaceError("PATH_UNSAFE", `symbolic link or junction is not allowed: ${walked.join("/")}`);
    }
    const real = realpathSync.native(current);
    const expected = join(rootReal, ...walked);
    if (real !== expected) {
      throw new WorkspaceError("PATH_UNSAFE", `path escapes root, uses reparse point, or mismatches case: ${walked.join("/")}`);
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      if (requireExists) {
        throw new WorkspaceError("INVALID_INPUT", `parent segment is not a directory: ${walked.join("/")}`);
      }
      return { exists: false, fullPath: current, isDirectory: false, isFile: false };
    }
    if (i === segments.length - 1) {
      return {
        exists: true,
        fullPath: current,
        isDirectory: st.isDirectory(),
        isFile: st.isFile(),
      };
    }
  }
  return { exists: false, fullPath: current, isDirectory: false, isFile: false };
}

function isExcluded(relPath: string, exclusionsLower: Set<string>): boolean {
  const lower = relPath.toLowerCase();
  if (exclusionsLower.has(lower)) return true;
  for (const ex of exclusionsLower) {
    if (lower.startsWith(`${ex}/`)) return true;
  }
  return false;
}

function scanScope(
  rootDir: string,
  inputs: string[],
  exclusions: string[],
  options: { requireInputsExist: boolean; keepContent: boolean },
): ScannedScope {
  const rootReal = realpathSync.native(rootDir);
  if (fs.lstatSync(rootDir).isSymbolicLink()) {
    throw new WorkspaceError("PATH_UNSAFE", "root directory cannot be a symbolic link or junction");
  }
  const exclusionsLower = new Set(exclusions.map((item) => item.toLowerCase()));

  const directories = new Set<string>();
  const pathTypes: Record<string, "file" | "directory"> = {};
  const filesMap = new Map<string, ScannedFile>();

  const visitDirectory = (dirRel: string, dirFull: string) => {
    directories.add(dirRel);
    pathTypes[dirRel] = "directory";
    const entries = fs.readdirSync(dirFull, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (FORBIDDEN_SEGMENTS.has(entry.name.toLowerCase())) {
        continue;
      }
      const childRel = `${dirRel}/${entry.name}`;
      if (isExcluded(childRel, exclusionsLower)) {
        continue;
      }
      const childFull = join(dirFull, entry.name);
      const st = fs.lstatSync(childFull);
      if (st.isSymbolicLink()) {
        throw new WorkspaceError("PATH_UNSAFE", `symbolic link or junction is not allowed: ${childRel}`);
      }
      const real = realpathSync.native(childFull);
      if (real !== childFull) {
        throw new WorkspaceError("PATH_UNSAFE", `reparse point or case mismatch detected: ${childRel}`);
      }
      if (st.isDirectory()) {
        visitDirectory(childRel, childFull);
      } else if (st.isFile()) {
        const content = fs.readFileSync(childFull);
        const digest = sha256Bytes(content);
        pathTypes[childRel] = "file";
        filesMap.set(childRel, {
          path: childRel,
          type: "file",
          bytes: content.length,
          sha256: digest,
          content: options.keepContent ? content : undefined,
        });
      } else {
        throw new WorkspaceError("PATH_UNSAFE", `unsupported filesystem entry at ${childRel}`);
      }
    }
  };

  for (const inputRel of inputs) {
    const target = assertRealPathSegment(rootReal, inputRel, options.requireInputsExist);
    if (!target.exists) continue;
    const parts = inputRel.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const ancestorRel = parts.slice(0, i).join("/");
      directories.add(ancestorRel);
      pathTypes[ancestorRel] = "directory";
    }
    if (target.isDirectory) {
      visitDirectory(inputRel, target.fullPath);
    } else if (target.isFile) {
      const content = fs.readFileSync(target.fullPath);
      const digest = sha256Bytes(content);
      pathTypes[inputRel] = "file";
      filesMap.set(inputRel, {
        path: inputRel,
        type: "file",
        bytes: content.length,
        sha256: digest,
        content: options.keepContent ? content : undefined,
      });
    } else {
      throw new WorkspaceError("PATH_UNSAFE", `unsupported input entry type: ${inputRel}`);
    }
  }

  const sortedDirs = Array.from(directories).sort();
  const sortedFiles = Array.from(filesMap.values()).sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const sortedPathTypes: Record<string, "file" | "directory"> = {};
  for (const key of Object.keys(pathTypes).sort()) {
    sortedPathTypes[key] = pathTypes[key];
  }

  return {
    directories: sortedDirs,
    pathTypes: sortedPathTypes,
    files: sortedFiles,
  };
}

function scopesEqual(a: ScannedScope, b: ScannedScope): boolean {
  if (a.directories.length !== b.directories.length) return false;
  for (let i = 0; i < a.directories.length; i += 1) {
    if (a.directories[i] !== b.directories[i]) return false;
  }
  const aKeys = Object.keys(a.pathTypes);
  const bKeys = Object.keys(b.pathTypes);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const k = aKeys[i];
    if (k !== bKeys[i] || a.pathTypes[k] !== b.pathTypes[k]) return false;
  }
  if (a.files.length !== b.files.length) return false;
  for (let i = 0; i < a.files.length; i += 1) {
    const fa = a.files[i];
    const fb = b.files[i];
    if (fa.path !== fb.path || fa.bytes !== fb.bytes || fa.sha256 !== fb.sha256) return false;
  }
  return true;
}

function baselineMatchesScope(baseline: CandidateBaseline, scope: ScannedScope): boolean {
  return scopesEqual(
    {
      directories: baseline.directories,
      pathTypes: baseline.pathTypes,
      files: baseline.entries.map((entry) => ({
        path: entry.path,
        type: "file",
        bytes: entry.bytes,
        sha256: entry.sha256,
      })),
    },
    scope,
  );
}

function ensureWorkspacesRoot(workspace: WorkspaceStore, create = true): string {
  const workspacesRoot = join(workspace.dataPath, "workspaces");
  try {
    assertContained(workspace.root, workspace.dataPath);
    assertContained(workspace.root, workspacesRoot);
  } catch (error) {
    throw new WorkspaceError("PATH_UNSAFE", error instanceof Error ? error.message : String(error));
  }
  if (create && workspace.workspaceMode !== "restored-read-only") {
    mkdirSync(workspacesRoot, { recursive: true });
  } else if (!existsSync(workspacesRoot)) {
    return workspacesRoot;
  }
  try {
    assertContained(workspace.root, workspacesRoot);
  } catch (error) {
    throw new WorkspaceError("PATH_UNSAFE", error instanceof Error ? error.message : String(error));
  }
  if (realpathSync.native(workspacesRoot) !== resolve(workspacesRoot)) {
    throw new WorkspaceError("PATH_UNSAFE", "workspaces directory uses a reparse point");
  }
  return workspacesRoot;
}

function validateCandidateId(candidateId: unknown): string {
  if (typeof candidateId !== "string" || candidateId.trim().length === 0) {
    throw new WorkspaceError("INVALID_INPUT", "candidateId must be a non-empty string");
  }
  if (
    candidateId.includes("/") ||
    candidateId.includes("\\") ||
    candidateId.includes("..") ||
    candidateId.includes(":")
  ) {
    throw new WorkspaceError("PATH_UNSAFE", "candidateId must not contain path separators or traversal");
  }
  if (!SAFE_ID_PATTERN.test(candidateId)) {
    throw new WorkspaceError("INVALID_INPUT", "candidateId has invalid format");
  }
  return candidateId;
}

function persistReconciledState(workspace: WorkspaceStore, state: StoredCandidateState): StoredCandidateState {
  if (workspace.workspaceMode !== "restored-read-only") {
    writeCandidateState(workspace, state);
  }
  return state;
}

function reconcileCandidateState(
  workspace: WorkspaceStore,
  stored: StoredCandidateState,
): StoredCandidateState {
  const workspacesRoot = ensureWorkspacesRoot(workspace);
  const candidateDir = join(workspacesRoot, stored.candidateId);
  const sourcePath = join(candidateDir, "source");
  const metadataPath = join(candidateDir, "metadata.json");
  const baselinePath = join(candidateDir, "baseline.json");

  if (stored.state === "committing") {
    if (!existsSync(metadataPath)) {
      throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata is missing");
    }
    if (fs.lstatSync(metadataPath).isSymbolicLink()) {
      throw new WorkspaceError("PATH_UNSAFE", "candidate metadata is a symbolic link");
    }
    const rawMetaBytes = fs.readFileSync(metadataPath);
    const diskMetaSha = sha256Bytes(rawMetaBytes);

    if (stored.expectedReadyMetaSha256 && diskMetaSha === stored.expectedReadyMetaSha256) {
      if (!existsSync(baselinePath) || fs.lstatSync(baselinePath).isSymbolicLink()) {
        throw new WorkspaceError("IDENTITY_MISMATCH", "candidate baseline is missing or invalid during commit recovery");
      }
      const rawBaselineBytes = fs.readFileSync(baselinePath);
      if (!stored.baselineSha256 || sha256Bytes(rawBaselineBytes) !== stored.baselineSha256) {
        throw new WorkspaceError("IDENTITY_MISMATCH", "candidate baseline hash mismatch during commit recovery");
      }
      let baseline: CandidateBaseline;
      try {
        baseline = JSON.parse(rawBaselineBytes.toString("utf8")) as CandidateBaseline;
      } catch {
        throw new WorkspaceError("IDENTITY_MISMATCH", "candidate baseline is corrupt");
      }
      if (!existsSync(sourcePath) || fs.lstatSync(sourcePath).isSymbolicLink()) {
        const fallback: StoredCandidateState = {
          ...stored,
          state: "incomplete",
          metadataSha256: diskMetaSha,
          expectedMetaSha256: null,
          failureReason: "interrupted before source promotion completed",
          updatedAt: now(),
        };
        return persistReconciledState(workspace, fallback);
      }
      const copiedScope = scanScope(sourcePath, stored.inputs, stored.exclusions, {
        requireInputsExist: false,
        keepContent: false,
      });
      if (baselineMatchesScope(baseline, copiedScope)) {
        const promoted: StoredCandidateState = {
          ...stored,
          state: "ready",
          metadataSha256: diskMetaSha,
          expectedMetaSha256: null,
          updatedAt: now(),
        };
        return persistReconciledState(workspace, promoted);
      }
      const incompleteState: StoredCandidateState = {
        ...stored,
        state: "incomplete",
        metadataSha256: diskMetaSha,
        expectedMetaSha256: null,
        failureReason: "copied candidate tree incomplete on commit recovery",
        updatedAt: now(),
      };
      return persistReconciledState(workspace, incompleteState);
    }

    if (stored.metadataSha256 && diskMetaSha === stored.metadataSha256) {
      const reverted: StoredCandidateState = {
        ...stored,
        state: "pending",
        expectedMetaSha256: null,
        expectedReadyMetaSha256: null,
        updatedAt: now(),
      };
      return persistReconciledState(workspace, reverted);
    }

    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata was externally modified");
  }

  if (stored.state === "pending" || stored.state === "incomplete") {
    if (!existsSync(metadataPath)) {
      if (stored.metadataSha256 === null) {
        return stored;
      }
      throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata is missing");
    }
    if (fs.lstatSync(metadataPath).isSymbolicLink()) {
      throw new WorkspaceError("PATH_UNSAFE", "candidate metadata is a symbolic link");
    }
    const rawMetaBytes = fs.readFileSync(metadataPath);
    const diskMetaSha = sha256Bytes(rawMetaBytes);
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(rawMetaBytes.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata is corrupt");
    }
    if (
      meta.projectId !== workspace.projectId ||
      meta.candidateId !== stored.candidateId ||
      meta.taskId !== stored.taskId ||
      meta.roundId !== stored.roundId ||
      meta.operationId !== stored.operationId ||
      meta.requestFingerprint !== stored.requestFingerprint
    ) {
      throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata disagrees with database");
    }

    const expectedSha = stored.expectedMetaSha256 ?? null;
    if (expectedSha && diskMetaSha === expectedSha) {
      if (meta.state !== "pending" && meta.state !== "incomplete") {
        throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata state invalid during recovery");
      }
      const advanced: StoredCandidateState = {
        ...stored,
        state: meta.state,
        metadataSha256: diskMetaSha,
        expectedMetaSha256: null,
        updatedAt: now(),
      };
      return persistReconciledState(workspace, advanced);
    }

    if (stored.metadataSha256 && diskMetaSha === stored.metadataSha256) {
      if (meta.state !== "pending" && meta.state !== "incomplete") {
        throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata state disagrees with database");
      }
      if (expectedSha !== null || stored.state !== meta.state) {
        const aligned: StoredCandidateState = {
          ...stored,
          state: meta.state,
          expectedMetaSha256: null,
          updatedAt: now(),
        };
        return persistReconciledState(workspace, aligned);
      }
      return stored;
    }

    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata was externally modified");
  }

  return stored;
}

function ensureCandidateResource(
  workspace: WorkspaceStore,
  candidateId: string,
  taskId: string,
  roundId: string,
): ResourceRecord {
  const store = new ResourceStore(workspace);
  return store.register({
    projectId: workspace.projectId,
    taskId,
    roundId,
    operationId: `candidate:${candidateId}:register`,
    kind: "candidate",
    producerId: candidateId,
    path: `.personal-agent/workspaces/${candidateId}`,
    consumer: {
      consumerId: `candidate:${candidateId}`,
      taskId,
      roundId,
      reason: "active candidate workspace awaiting review and adoption decision",
      releaseCondition: "candidate explicitly adopted or discarded after review",
      nextTrigger: "on candidate review or round closure",
    },
  });
}

export async function createCandidate(
  workspace: WorkspaceStore,
  request: CandidateRequest,
  options?: CreateCandidateOptions,
): Promise<CandidateRecord> {
  return createCandidateInternal(workspace, request, options, false);
}

export async function createSnapshotCandidate(
  workspace: WorkspaceStore,
  request: CandidateRequest,
  options?: CreateCandidateOptions,
): Promise<CandidateRecord> {
  return createCandidateInternal(workspace, request, options, true);
}

export async function createProjectDiscussionCandidate(
  workspace: WorkspaceStore,
  input: { projectId: string; taskId: string; roundId: string; operationId: string },
  options?: CreateCandidateOptions,
): Promise<CandidateRecord> {
  if (!workspace.isSystemDiscussionTask(input.taskId) || !workspace.isSystemDiscussionRound(input.roundId)) {
    throw new WorkspaceError(
      "IDENTITY_MISMATCH",
      "project discussion candidate requires a system_project_discussion task and round",
    );
  }
  return createCandidateInternal(
    workspace,
    {
      projectId: input.projectId,
      taskId: input.taskId,
      roundId: input.roundId,
      operationId: input.operationId,
      inputs: [],
      exclusions: [],
    },
    options,
    true,
  );
}

export function isSystemDiscussionCandidate(workspace: WorkspaceStore, candidateId: string): boolean {
  const state = readCandidateState(workspace, candidateId);
  if (!state) return false;
  return workspace.isSystemDiscussionTask(state.taskId) || workspace.isSystemDiscussionRound(state.roundId);
}

export function isSystemDiscussionContainer(
  workspace: WorkspaceStore,
  refs: { taskId?: string | null; roundId?: string | null; candidateId?: string | null },
): boolean {
  if (refs.taskId && workspace.isSystemDiscussionTask(refs.taskId)) return true;
  if (refs.roundId && workspace.isSystemDiscussionRound(refs.roundId)) return true;
  if (refs.candidateId && isSystemDiscussionCandidate(workspace, refs.candidateId)) return true;
  return false;
}

async function createCandidateInternal(
  workspace: WorkspaceStore,
  request: CandidateRequest,
  options?: CreateCandidateOptions,
  allowEmptyInputs = false,
): Promise<CandidateRecord> {
  assertWorkspaceIntact(workspace);
  workspace.assertWritable("createCandidate");
  const parsed = validateRequestAndOptions(request, options, allowEmptyInputs);

  if (parsed.projectId !== workspace.projectId) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "request projectId does not match bound workspace");
  }
  if (!hasTaskInDb(workspace, parsed.taskId)) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "task does not exist in workspace");
  }
  if (!hasRoundInDb(workspace, parsed.taskId, parsed.roundId)) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "round does not belong to task in workspace");
  }

  const canonicalInputs = parsed.inputs.slice().sort();
  const canonicalExclusions = parsed.exclusions.slice().sort();
  const requestFingerprint = sha256Json({
    projectId: parsed.projectId,
    taskId: parsed.taskId,
    roundId: parsed.roundId,
    inputs: canonicalInputs,
    exclusions: canonicalExclusions,
  });

  const existingOp = readCandidateOp(workspace, parsed.operationId);
  let existingState: StoredCandidateState | null = null;

  if (existingOp) {
    if (existingOp.projectId !== workspace.projectId) {
      throw new WorkspaceError("IDENTITY_MISMATCH", "candidate operation belongs to another project");
    }
    if (existingOp.requestFingerprint !== requestFingerprint) {
      throw new WorkspaceError("REQUEST_CONFLICT", "operationId reused with different candidate request");
    }
    const rawState = readCandidateState(workspace, existingOp.candidateId) ?? existingOp.state ?? null;
    if (!rawState) {
      throw new WorkspaceError("IDENTITY_MISMATCH", "candidate state missing for existing operationId");
    }
    const existingRes = readAllStoredResources(workspace).find(
      (r) => r.kind === "candidate" && r.producerId === existingOp.candidateId,
    );
    if (existingRes) {
      if (isResourceClaimedByPendingCleanup(workspace, existingRes.resourceId, existingRes.path)) {
        throw new WorkspaceError("RESOURCE_BUSY", "candidate is currently claimed by cleanup");
      }
      if (existingRes.cleanupState === "cleaned") {
        throw new WorkspaceError("REQUEST_CONFLICT", "原运行材料已清理，不能重建或复用已清理候选");
      }
    }
    existingState = reconcileCandidateState(workspace, rawState);
    if (existingState.state === "ready") {
      const resource = ensureCandidateResource(
        workspace,
        existingState.candidateId,
        existingState.taskId,
        existingState.roundId,
      );
      new ResourceStore(workspace).markMaterialized(resource.resourceId);
      return getCandidate(workspace, existingState.candidateId);
    }
  }

  const initialScan = scanScope(workspace.root, parsed.inputs, parsed.exclusions, {
    requireInputsExist: true,
    keepContent: true,
  });

  const workspacesRoot = ensureWorkspacesRoot(workspace);
  const candidateId = existingState ? existingState.candidateId : randomUUID();
  const attemptId = randomUUID();
  const candidateDir = join(workspacesRoot, candidateId);
  const stagingPath = join(candidateDir, `staging-${attemptId}`);
  const sourcePath = join(candidateDir, "source");
  const metadataPath = join(candidateDir, "metadata.json");
  const baselinePath = join(candidateDir, "baseline.json");

  try {
    assertContained(workspace.root, candidateDir);
  } catch (error) {
    throw new WorkspaceError("PATH_UNSAFE", error instanceof Error ? error.message : String(error));
  }

  const createdAt = existingState ? existingState.createdAt : now();
  const pendingUpdatedAt = now();
  const pendingMeta = {
    schemaVersion: 1,
    projectId: workspace.projectId,
    taskId: parsed.taskId,
    roundId: parsed.roundId,
    candidateId,
    operationId: parsed.operationId,
    requestFingerprint,
    attemptId,
    state: "pending" as const,
    inputs: parsed.inputs,
    exclusions: parsed.exclusions,
    createdAt,
    updatedAt: pendingUpdatedAt,
  };
  const pendingMetaBytes = encodeJsonBytes(pendingMeta);
  const pendingMetaSha = sha256Bytes(pendingMetaBytes);

  const pendingIntentRecord: StoredCandidateState = {
    candidateId,
    projectId: workspace.projectId,
    taskId: parsed.taskId,
    roundId: parsed.roundId,
    operationId: parsed.operationId,
    requestFingerprint,
    state: "pending",
    attemptId,
    inputs: parsed.inputs,
    exclusions: parsed.exclusions,
    metadataSha256: existingState ? existingState.metadataSha256 : null,
    expectedMetaSha256: pendingMetaSha,
    expectedReadyMetaSha256: null,
    baselineSha256: null,
    failureReason: null,
    createdAt,
    updatedAt: pendingUpdatedAt,
  };
  writeCandidateState(workspace, pendingIntentRecord);
  const candidateResource = ensureCandidateResource(
    workspace,
    candidateId,
    parsed.taskId,
    parsed.roundId,
  );

  mkdirSync(candidateDir, { recursive: true });
  if (fs.lstatSync(candidateDir).isSymbolicLink() || realpathSync.native(candidateDir) !== resolve(candidateDir)) {
    throw new WorkspaceError("PATH_UNSAFE", "candidate directory is a symbolic link or reparse point");
  }
  new ResourceStore(workspace).markMaterialized(candidateResource.resourceId);

  atomicWriteBytes(metadataPath, pendingMetaBytes);

  const pendingStateRecord: StoredCandidateState = {
    ...pendingIntentRecord,
    metadataSha256: pendingMetaSha,
    expectedMetaSha256: null,
  };
  writeCandidateState(workspace, pendingStateRecord);

  try {
    mkdirSync(stagingPath, { recursive: true });
    if (fs.lstatSync(stagingPath).isSymbolicLink() || realpathSync.native(stagingPath) !== resolve(stagingPath)) {
      throw new WorkspaceError("PATH_UNSAFE", "candidate staging path uses a link or reparse point");
    }

    for (const dirRel of initialScan.directories) {
      const targetDir = join(stagingPath, ...dirRel.split("/"));
      mkdirSync(targetDir, { recursive: true });
    }
    for (const file of initialScan.files) {
      const targetFile = join(stagingPath, ...file.path.split("/"));
      mkdirSync(resolve(targetFile, ".."), { recursive: true });
      writeFileSync(targetFile, file.content ?? Buffer.alloc(0));
    }

    if (parsed.beforeCommit) {
      await parsed.beforeCommit();
    }

    const latestBeforeVerify = readCandidateState(workspace, candidateId);
    if (!latestBeforeVerify || latestBeforeVerify.state === "ready" || latestBeforeVerify.attemptId !== attemptId) {
      throw new WorkspaceError("INCOMPLETE", "candidate creation attempt was superseded by a newer attempt");
    }

    const copiedScan = scanScope(stagingPath, parsed.inputs, parsed.exclusions, {
      requireInputsExist: true,
      keepContent: false,
    });
    if (!scopesEqual(initialScan, copiedScan)) {
      throw new WorkspaceError("INCOMPLETE", "copied candidate tree does not match initial snapshot");
    }

    const postSourceScan = scanScope(workspace.root, parsed.inputs, parsed.exclusions, {
      requireInputsExist: true,
      keepContent: false,
    });
    if (!scopesEqual(initialScan, postSourceScan)) {
      throw new WorkspaceError("SOURCE_CHANGED", "source workspace changed during candidate creation");
    }

    const latestBeforePromote = readCandidateState(workspace, candidateId);
    if (!latestBeforePromote || latestBeforePromote.state === "ready" || latestBeforePromote.attemptId !== attemptId) {
      throw new WorkspaceError("INCOMPLETE", "candidate creation attempt was superseded by a newer attempt");
    }

    if (existsSync(sourcePath)) {
      if (fs.lstatSync(sourcePath).isSymbolicLink()) {
        throw new WorkspaceError("PATH_UNSAFE", "candidate source directory is a symbolic link or junction");
      }
      rmSync(sourcePath, { recursive: true, force: true });
    }
    renameSync(stagingPath, sourcePath);
    if (fs.lstatSync(sourcePath).isSymbolicLink() || realpathSync.native(sourcePath) !== resolve(sourcePath)) {
      throw new WorkspaceError("PATH_UNSAFE", "candidate source path uses a link or reparse point");
    }

    const baselineDoc: CandidateBaseline = {
      schemaVersion: 1,
      projectId: workspace.projectId,
      taskId: parsed.taskId,
      roundId: parsed.roundId,
      candidateId,
      operationId: parsed.operationId,
      requestFingerprint,
      inputs: parsed.inputs,
      exclusions: parsed.exclusions,
      directories: initialScan.directories,
      pathTypes: initialScan.pathTypes,
      entries: initialScan.files.map((item) => ({
        path: item.path,
        type: "file",
        bytes: item.bytes,
        sha256: item.sha256,
      })),
      createdAt,
    };
    const baselineSha = atomicWriteJson(baselinePath, baselineDoc);
    const committedAt = now();
    const readyMeta = {
      schemaVersion: 1,
      projectId: workspace.projectId,
      taskId: parsed.taskId,
      roundId: parsed.roundId,
      candidateId,
      operationId: parsed.operationId,
      requestFingerprint,
      attemptId,
      state: "ready" as const,
      inputs: parsed.inputs,
      exclusions: parsed.exclusions,
      baselineSha256: baselineSha,
      createdAt,
      updatedAt: committedAt,
    };
    const readyMetaBytes = encodeJsonBytes(readyMeta);
    const readyMetaSha = sha256Bytes(readyMetaBytes);

    writeCandidateState(workspace, {
      ...pendingStateRecord,
      state: "committing",
      expectedMetaSha256: readyMetaSha,
      expectedReadyMetaSha256: readyMetaSha,
      baselineSha256: baselineSha,
      updatedAt: committedAt,
    });

    atomicWriteBytes(metadataPath, readyMetaBytes);

    writeCandidateState(workspace, {
      ...pendingStateRecord,
      state: "ready",
      metadataSha256: readyMetaSha,
      expectedMetaSha256: null,
      expectedReadyMetaSha256: readyMetaSha,
      baselineSha256: baselineSha,
      updatedAt: committedAt,
    });

    if (parsed.afterReadyMetadata) {
      await parsed.afterReadyMetadata();
    }

    return {
      candidateId,
      projectId: workspace.projectId,
      taskId: parsed.taskId,
      roundId: parsed.roundId,
      operationId: parsed.operationId,
      state: "ready",
      inputs: parsed.inputs,
      exclusions: parsed.exclusions,
      sourcePath,
      metadataPath,
      baselinePath,
      createdAt,
    };
  } catch (error) {
    const failedAt = now();
    const reason = error instanceof Error ? error.message : String(error);
    try {
      if (existsSync(stagingPath) && !fs.lstatSync(stagingPath).isSymbolicLink()) {
        rmSync(stagingPath, { recursive: true, force: true });
      }
      const current = readCandidateState(workspace, candidateId);
      if (current && current.attemptId === attemptId && current.state !== "ready") {
        if (existsSync(sourcePath) && !fs.lstatSync(sourcePath).isSymbolicLink()) {
          rmSync(sourcePath, { recursive: true, force: true });
        }
        if (existsSync(baselinePath) && !fs.lstatSync(baselinePath).isSymbolicLink()) {
          rmSync(baselinePath, { force: true });
        }
        const incompleteMeta = {
          schemaVersion: 1,
          projectId: workspace.projectId,
          taskId: parsed.taskId,
          roundId: parsed.roundId,
          candidateId,
          operationId: parsed.operationId,
          requestFingerprint,
          attemptId,
          state: "incomplete" as const,
          failureReason: reason,
          inputs: parsed.inputs,
          exclusions: parsed.exclusions,
          createdAt,
          updatedAt: failedAt,
        };
        const incMetaBytes = encodeJsonBytes(incompleteMeta);
        const incMetaSha = sha256Bytes(incMetaBytes);
        writeCandidateState(workspace, {
          ...pendingStateRecord,
          state: "incomplete",
          metadataSha256: current.metadataSha256,
          expectedMetaSha256: incMetaSha,
          expectedReadyMetaSha256: null,
          baselineSha256: null,
          failureReason: reason,
          updatedAt: failedAt,
        });
        mkdirSync(candidateDir, { recursive: true });
        atomicWriteBytes(metadataPath, incMetaBytes);
        writeCandidateState(workspace, {
          ...pendingStateRecord,
          state: "incomplete",
          metadataSha256: incMetaSha,
          expectedMetaSha256: null,
          expectedReadyMetaSha256: null,
          baselineSha256: null,
          failureReason: reason,
          updatedAt: failedAt,
        });
      }
    } catch {
      /* preserve original error */
    }
    if (error instanceof WorkspaceError) {
      throw error;
    }
    throw new WorkspaceError("INCOMPLETE", reason);
  }
}

export async function getCandidate(
  workspace: WorkspaceStore,
  candidateId: string,
): Promise<CandidateRecord> {
  return readCandidate(workspace, candidateId, true);
}

// Safe to call inside a review transaction. Do not create directories, repair
// an interrupted snapshot, or start a nested transaction during revalidation.
export function inspectCandidate(workspace: WorkspaceStore, candidateId: string): CandidateRecord {
  return readCandidate(workspace, candidateId, false);
}

function readCandidate(workspace: WorkspaceStore, candidateId: string, reconcile: boolean): CandidateRecord {
  assertWorkspaceIntact(workspace);
  const validId = validateCandidateId(candidateId);
  const workspacesRoot = ensureWorkspacesRoot(workspace, reconcile);
  const candidateDir = join(workspacesRoot, validId);
  const sourcePath = join(candidateDir, "source");
  const metadataPath = join(candidateDir, "metadata.json");
  const baselinePath = join(candidateDir, "baseline.json");

  try {
    assertContained(workspace.root, candidateDir);
  } catch (error) {
    throw new WorkspaceError("PATH_UNSAFE", error instanceof Error ? error.message : String(error));
  }

  const rawStored = readCandidateState(workspace, validId);

  if (!rawStored) {
    if (existsSync(candidateDir)) {
      throw new WorkspaceError("IDENTITY_MISMATCH", "unregistered candidate directory in workspace");
    }
    throw new WorkspaceError("NOT_FOUND", `candidate not found: ${validId}`);
  }

  if (rawStored.projectId !== workspace.projectId) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate belongs to a different project");
  }

  const candidateResource = readAllStoredResources(workspace).find(
    (r) => r.kind === "candidate" && r.producerId === validId,
  );
  if (candidateResource?.cleanupState === "cleaned") {
    if (existsSync(candidateDir)) {
      throw new WorkspaceError("IDENTITY_MISMATCH", "cleaned candidate directory unexpectedly exists on disk");
    }
    return {
      candidateId: validId,
      projectId: workspace.projectId,
      taskId: rawStored.taskId,
      roundId: rawStored.roundId,
      operationId: rawStored.operationId,
      state: "ready",
      inputs: rawStored.inputs,
      exclusions: rawStored.exclusions,
      sourcePath,
      metadataPath,
      baselinePath,
      createdAt: rawStored.createdAt,
      materialsCleaned: true,
      cleanupNote: "原运行材料已清理",
      cleaned: candidateResource.cleaned,
    };
  }

  const stored = reconcile ? reconcileCandidateState(workspace, rawStored) : rawStored;

  if (stored.state !== "ready" && stored.metadataSha256 === null && !existsSync(metadataPath)) {
    throw new WorkspaceError("INCOMPLETE", `candidate is not ready (state=${stored.state})`);
  }

  if (!existsSync(candidateDir)) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate directory is missing");
  }
  if (fs.lstatSync(candidateDir).isSymbolicLink() || realpathSync.native(candidateDir) !== resolve(candidateDir)) {
    throw new WorkspaceError("PATH_UNSAFE", "candidate directory is a symbolic link or reparse point");
  }

  if (!existsSync(metadataPath)) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata is missing");
  }
  if (fs.lstatSync(metadataPath).isSymbolicLink()) {
    throw new WorkspaceError("PATH_UNSAFE", "candidate metadata is a symbolic link");
  }
  const rawMetaBytes = fs.readFileSync(metadataPath);
  if (!stored.metadataSha256 || sha256Bytes(rawMetaBytes) !== stored.metadataSha256) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata hash mismatch");
  }
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(rawMetaBytes.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata is corrupt");
  }

  if (
    meta.projectId !== workspace.projectId ||
    meta.candidateId !== validId ||
    meta.taskId !== stored.taskId ||
    meta.roundId !== stored.roundId ||
    meta.operationId !== stored.operationId ||
    meta.requestFingerprint !== stored.requestFingerprint ||
    meta.state !== stored.state
  ) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate metadata disagrees with database");
  }

  if (stored.state !== "ready") {
    throw new WorkspaceError("INCOMPLETE", `candidate is not ready (state=${stored.state})`);
  }

  if (!existsSync(baselinePath)) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate baseline is missing");
  }
  if (fs.lstatSync(baselinePath).isSymbolicLink()) {
    throw new WorkspaceError("PATH_UNSAFE", "candidate baseline is a symbolic link");
  }
  const rawBaselineBytes = fs.readFileSync(baselinePath);
  const baselineSha = sha256Bytes(rawBaselineBytes);
  if (
    !stored.baselineSha256 ||
    baselineSha !== stored.baselineSha256 ||
    meta.baselineSha256 !== baselineSha
  ) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate baseline hash mismatch");
  }

  let baseline: CandidateBaseline;
  try {
    baseline = JSON.parse(rawBaselineBytes.toString("utf8")) as CandidateBaseline;
  } catch {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate baseline is corrupt");
  }

  if (
    baseline.projectId !== workspace.projectId ||
    baseline.candidateId !== validId ||
    baseline.taskId !== stored.taskId ||
    baseline.roundId !== stored.roundId ||
    baseline.operationId !== stored.operationId ||
    baseline.requestFingerprint !== stored.requestFingerprint ||
    !Array.isArray(baseline.entries) ||
    !Array.isArray(baseline.inputs) ||
    !Array.isArray(baseline.exclusions)
  ) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate baseline identity mismatch");
  }

  if (!existsSync(sourcePath)) {
    throw new WorkspaceError("IDENTITY_MISMATCH", "candidate source directory is missing");
  }
  const sourceStat = fs.lstatSync(sourcePath);
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory() || realpathSync.native(sourcePath) !== resolve(sourcePath)) {
    throw new WorkspaceError("PATH_UNSAFE", "candidate source directory was replaced or uses a link");
  }

  return {
    candidateId: validId,
    projectId: workspace.projectId,
    taskId: stored.taskId,
    roundId: stored.roundId,
    operationId: stored.operationId,
    state: "ready",
    inputs: stored.inputs,
    exclusions: stored.exclusions,
    sourcePath,
    metadataPath,
    baselinePath,
    createdAt: stored.createdAt,
  };
}

function diffAgainstBaseline(
  baselineEntries: BaselineFileEntry[],
  currentScope: ScannedScope,
): CandidateChange[] {
  const baselineMap = new Map<string, BaselineFileEntry>();
  for (const entry of baselineEntries) {
    baselineMap.set(entry.path, entry);
  }
  const currentMap = new Map<string, ScannedFile>();
  for (const file of currentScope.files) {
    currentMap.set(file.path, file);
  }

  const allPaths = Array.from(new Set([...baselineMap.keys(), ...currentMap.keys()])).sort();
  const changes: CandidateChange[] = [];
  for (const relPath of allPaths) {
    const base = baselineMap.get(relPath);
    const cur = currentMap.get(relPath);
    if (base && !cur) {
      changes.push({ path: relPath, operation: "delete" });
    } else if (!base && cur) {
      changes.push({ path: relPath, operation: "add" });
    } else if (base && cur && (base.sha256 !== cur.sha256 || base.bytes !== cur.bytes)) {
      changes.push({ path: relPath, operation: "modify" });
    }
  }
  return changes;
}

export async function compareCandidate(
  workspace: WorkspaceStore,
  candidateId: string,
): Promise<CandidateComparison> {
  const record = await getCandidate(workspace, candidateId);
  if (record.materialsCleaned) {
    throw new WorkspaceError("REQUEST_CONFLICT", "原运行材料已清理，无法执行候选对比");
  }
  const baseline = JSON.parse(fs.readFileSync(record.baselinePath, "utf8")) as CandidateBaseline;

  const sourceScope = scanScope(workspace.root, baseline.inputs, baseline.exclusions, {
    requireInputsExist: false,
    keepContent: false,
  });
  const candidateScope = scanScope(record.sourcePath, baseline.inputs, baseline.exclusions, {
    requireInputsExist: false,
    keepContent: false,
  });

  return {
    sourceChanges: diffAgainstBaseline(baseline.entries, sourceScope),
    candidateChanges: diffAgainstBaseline(baseline.entries, candidateScope),
  };
}
