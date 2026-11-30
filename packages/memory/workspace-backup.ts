import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import {
  COLLABORATION_TABLES,
  computePlanFingerprint,
  MAX_CONTEXT_UTF8_BYTES,
  MAX_DISCUSSION_TURNS,
  MIN_DISCUSSION_TURNS,
  type PlanBudget,
} from "../collaboration/contracts.ts";
import { computeQueueInputHash, validateCommandRecordShape } from "../execution/backend.ts";
import { computeAgentRequestInputHash } from "../execution/provider-store.ts";
import { assertContained, type WorkspaceStore } from "../workspace/project-store.ts";

export type WorkspaceBackupErrorCode =
  | "INVALID_INPUT"
  | "PATH_UNSAFE"
  | "NOT_FOUND"
  | "IDENTITY_MISMATCH"
  | "REQUEST_CONFLICT"
  | "RESOURCE_BUSY"
  | "RECOVERY_REQUIRED"
  | "UNSUPPORTED"
  | "LIMIT_EXCEEDED";

export class WorkspaceBackupError extends Error {
  readonly code: WorkspaceBackupErrorCode;

  constructor(code: WorkspaceBackupErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceBackupError";
    this.code = code;
  }
}

export type BackupStage = "db_snapshot" | "payload_copied" | "manifest_written" | "published";

type InternalPendingStage = "pending_claimed" | BackupStage;

export interface CreateBackupRequest {
  projectId: string;
  operationId: string;
  destinationRoot: string;
  includeProjectPaths: string[];
}

export interface RecoverBackupRequest {
  projectId: string;
  operationId: string;
  destinationRoot: string;
}

export interface VerifyBackupRequest {
  backupPath: string;
  expectedProjectId: string;
  expectedManifestHash: string;
}

export interface BackupCostReceipt {
  scope: "current-invocation";
  operation: "create" | "recover";
  projectId: string;
  operationId: string;
  backupId: string;
  copiedBytes: number;
  hashedBytes: number;
  scannedFiles: number;
  elapsedMs: number;
  historicalScans: 0;
  wholeObjectStoreScans: 0;
}

export interface BackupOptions {
  onStage?: (stage: BackupStage) => void;
  onCost?: (receipt: BackupCostReceipt) => void;
}

export interface BackupCounts {
  logicalFiles: number;
  uniqueBlobs: number;
  payloadBytes: number;
}

export interface BackupResult {
  status: "complete";
  backupId: string;
  projectId: string;
  backupPath: string;
  manifestPath: string;
  manifestHash: string;
  coverage: "selected-current-state";
  counts: BackupCounts;
}

export interface BackupVerification extends BackupResult {
  verified: true;
}

interface BackupFileEntry {
  path: string;
  bytes: number;
  sha256: string;
  blob: string;
}

interface SourceIdentity {
  dev: string;
  ino: string;
  birthtimeNs: string;
}

interface BackupManifest {
  formatVersion: 1;
  status: "complete";
  backupId: string;
  projectId: string;
  operationId: string;
  requestFingerprint: string;
  sourceRoot: string;
  originalDestinationRoot: string;
  sourceIdentity: SourceIdentity;
  createdAt: string;
  includeProjectPaths: string[];
  coverage: "selected-current-state";
  sourceStateHash: string;
  database: {
    path: "state.sqlite";
    bytes: number;
    sha256: string;
    userVersion: 2;
  };
  metadata: {
    path: "metadata.json";
    bytes: number;
    sha256: string;
  };
  files: BackupFileEntry[];
  directories: string[];
  counts: BackupCounts;
  excluded: string[];
  cost: {
    copiedBytes: number;
    hashedBytes: number;
    scannedFiles: number;
    elapsedMs: number;
    historicalScans: 0;
    wholeObjectStoreScans: 0;
    scope?: string;
    elapsedMsScope?: string;
  };
}

interface CostTracker {
  copiedBytes: number;
  hashedBytes: number;
  scannedFiles: number;
}

interface CapturedPayloadSource {
  path: string;
  bytes: number;
  sha256: string;
  blob: string;
  sourceAbs: string;
}

interface PendingBackupRecord {
  schemaVersion: 1;
  formatVersion: 1;
  stage: InternalPendingStage;
  backupId: string;
  projectId: string;
  operationId: string;
  requestFingerprint: string;
  includeProjectPaths: string[];
  sourceRoot: string;
  destinationRoot: string;
  sourceIdentity: SourceIdentity;
  destinationIdentity: SourceIdentity;
  stageIdentity: SourceIdentity | null;
  ownerPid: number;
  ownerToken: string;
  createdAt: string;
  updatedAt: string;
  snapshotNonMessageHash: string | null;
  sourceStateHash: string | null;
  database: {
    path: "state.sqlite";
    bytes: number;
    sha256: string;
    userVersion: 2;
  } | null;
  metadata: {
    path: "metadata.json";
    bytes: number;
    sha256: string;
  } | null;
  files: BackupFileEntry[];
  directories: string[];
  counts: BackupCounts | null;
  manifestHash: string | null;
  cost: {
    copiedBytes: number;
    hashedBytes: number;
    scannedFiles: number;
  };
}

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const GLOB_CHAR_RE = /[*?\[\]{}]/;
const WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"/\\|?*]/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const MAX_MANIFEST_OR_PENDING_BYTES = 1 * 1024 * 1024;
const MAX_SINGLE_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_LOGICAL_FILES = 4096;
const MAX_DIRECTORIES = 4096;
const MAX_REQUESTS_ROWS = 10000;
const MAX_INCLUDE_PATHS = 64;
const MAX_MARKDOWN_BYTES = 16384;

const FORBIDDEN_INCLUDE_SEGMENTS = new Set([
  ".personal-agent",
  ".git",
  "node_modules",
  "artifacts",
  "task_interactions",
  "temp",
  ".tmp",
  ".env",
  "credentials",
  "secrets",
  "id_rsa",
  "id_ed25519",
]);

const KNOWN_INTERNAL_PREFIXES = [
  "__pa_internal__:candidate_op:",
  "__pa_internal__:candidate_id:",
  "__pa_internal__:lease_project:",
  "__pa_internal__:lease_id:",
  "__pa_internal__:lease_op:",
  "__pa_internal__:resource:",
  "__pa_internal__:resource_op:",
  "__pa_internal__:cleanup:plan:",
  "__pa_internal__:cleanup:pending:",
  "__pa_internal__:cleanup:result:",
  "__pa_internal__:summary:current:",
  "__pa_internal__:summary:pending:",
] as const;

const TERMINAL_OR_UNKNOWN_RUN_STATES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted_unknown",
]);

const VALID_QUEUE_STATES = new Set([
  "queued",
  "starting",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted_unknown",
]);

const FIXED_EXCLUDED = [
  "not-selected-project-paths",
  "closed-history",
  "unreferenced-objects",
  "credentials-and-runtime-environment",
];

const activeInProcessOwners = new Set<string>();

function now(): string {
  return new Date().toISOString();
}

function sha256Bytes(bytes: Uint8Array, tracker?: CostTracker): string {
  if (tracker) tracker.hashedBytes += bytes.byteLength;
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256Text(value: string, tracker?: CostTracker): string {
  if (tracker) tracker.hashedBytes += Buffer.byteLength(value, "utf8");
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertExactKeys(obj: unknown, requiredKeys: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainObject(obj)) {
    throw new WorkspaceBackupError("INVALID_INPUT", `${label} must be a plain object`);
  }
  const keys = Object.keys(obj);
  if (keys.length !== requiredKeys.length) {
    throw new WorkspaceBackupError("INVALID_INPUT", `${label} has unexpected or missing keys`);
  }
  const allowed = new Set(requiredKeys);
  for (const key of keys) {
    if (!allowed.has(key)) {
      throw new WorkspaceBackupError("INVALID_INPUT", `${label} has unexpected key '${key}'`);
    }
  }
  return obj;
}

function assertStrictId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() !== value || !ID_RE.test(value)) {
    throw new WorkspaceBackupError("INVALID_INPUT", `${field} must match [A-Za-z0-9_-]{1,128}`);
  }
  return value;
}

function assertOptions(options: unknown): BackupOptions {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    throw new WorkspaceBackupError("INVALID_INPUT", "options must be a plain object");
  }
  for (const key of Object.keys(options)) {
    if (key !== "onStage" && key !== "onCost") {
      throw new WorkspaceBackupError("INVALID_INPUT", `options has unexpected key '${key}'`);
    }
  }
  if (options.onStage !== undefined && typeof options.onStage !== "function") {
    throw new WorkspaceBackupError("INVALID_INPUT", "options.onStage must be a function");
  }
  if (options.onCost !== undefined && typeof options.onCost !== "function") {
    throw new WorkspaceBackupError("INVALID_INPUT", "options.onCost must be a function");
  }
  return {
    onStage: options.onStage as ((stage: BackupStage) => void) | undefined,
    onCost: options.onCost as ((receipt: BackupCostReceipt) => void) | undefined,
  };
}

function emitCostReceipt(
  onCost: ((receipt: BackupCostReceipt) => void) | undefined,
  operation: "create" | "recover",
  projectId: string,
  operationId: string,
  backupId: string,
  tracker: CostTracker,
  startedMs: number,
): void {
  if (!onCost) return;
  onCost({
    scope: "current-invocation",
    operation,
    projectId,
    operationId,
    backupId,
    copiedBytes: tracker.copiedBytes,
    hashedBytes: tracker.hashedBytes,
    scannedFiles: tracker.scannedFiles,
    elapsedMs: Math.max(0, Date.now() - startedMs),
    historicalScans: 0,
    wholeObjectStoreScans: 0,
  });
}

/** Strict recursive-descent JSON parser rejecting duplicate keys and non-finite numbers. */
function strictParseJson(rawText: string, label: string): unknown {
  let pos = 0;
  const len = rawText.length;

  function skipWs(): void {
    while (pos < len) {
      const ch = rawText.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function parseString(): string {
    if (rawText[pos] !== '"') {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} expected JSON string`);
    }
    pos += 1;
    let out = "";
    let chunkStart = pos;
    while (pos < len) {
      const ch = rawText.charCodeAt(pos);
      if (ch === 0x22) {
        out += rawText.slice(chunkStart, pos);
        pos += 1;
        return out;
      }
      if (ch < 0x20) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} unescaped control char in JSON string`);
      }
      if (ch === 0x5c) {
        out += rawText.slice(chunkStart, pos);
        pos += 1;
        if (pos >= len) throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} unterminated JSON escape`);
        const esc = rawText[pos];
        pos += 1;
        if (esc === '"' || esc === "\\" || esc === "/") out += esc;
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else if (esc === "u") {
          const hex = rawText.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} invalid unicode escape`);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 4;
        } else {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} invalid JSON escape`);
        }
        chunkStart = pos;
      } else {
        pos += 1;
      }
    }
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} unterminated JSON string`);
  }

  function parseNumber(): number {
    const start = pos;
    if (rawText[pos] === "-") pos += 1;
    if (pos >= len) throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} invalid JSON number`);
    if (rawText[pos] === "0") {
      pos += 1;
    } else if (rawText[pos] >= "1" && rawText[pos] <= "9") {
      while (pos < len && rawText[pos] >= "0" && rawText[pos] <= "9") pos += 1;
    } else {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} invalid JSON number`);
    }
    if (pos < len && rawText[pos] === ".") {
      pos += 1;
      if (pos >= len || rawText[pos] < "0" || rawText[pos] > "9") {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} invalid JSON fraction`);
      }
      while (pos < len && rawText[pos] >= "0" && rawText[pos] <= "9") pos += 1;
    }
    if (pos < len && (rawText[pos] === "e" || rawText[pos] === "E")) {
      pos += 1;
      if (pos < len && (rawText[pos] === "+" || rawText[pos] === "-")) pos += 1;
      if (pos >= len || rawText[pos] < "0" || rawText[pos] > "9") {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} invalid JSON exponent`);
      }
      while (pos < len && rawText[pos] >= "0" && rawText[pos] <= "9") pos += 1;
    }
    const num = Number(rawText.slice(start, pos));
    if (!Number.isFinite(num)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} non-finite JSON number`);
    }
    return num;
  }

  function parseValue(): unknown {
    skipWs();
    if (pos >= len) throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} unexpected end of JSON`);
    const ch = rawText[pos];
    if (ch === '"') return parseString();
    if (ch === "{") {
      pos += 1;
      skipWs();
      const obj: Record<string, unknown> = {};
      if (rawText[pos] === "}") {
        pos += 1;
        return obj;
      }
      const seen = new Set<string>();
      while (true) {
        skipWs();
        const key = parseString();
        if (seen.has(key)) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} contains duplicate JSON key '${key}'`);
        }
        seen.add(key);
        skipWs();
        if (rawText[pos] !== ":") {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} expected ':' after key`);
        }
        pos += 1;
        const val = parseValue();
        Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true });
        skipWs();
        if (rawText[pos] === "}") {
          pos += 1;
          return obj;
        }
        if (rawText[pos] !== ",") {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} expected ',' or '}'`);
        }
        pos += 1;
      }
    }
    if (ch === "[") {
      pos += 1;
      skipWs();
      const arr: unknown[] = [];
      if (rawText[pos] === "]") {
        pos += 1;
        return arr;
      }
      while (true) {
        arr.push(parseValue());
        skipWs();
        if (rawText[pos] === "]") {
          pos += 1;
          return arr;
        }
        if (rawText[pos] !== ",") {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} expected ',' or ']'`);
        }
        pos += 1;
      }
    }
    if (ch === "t" && rawText.startsWith("true", pos)) {
      pos += 4;
      return true;
    }
    if (ch === "f" && rawText.startsWith("false", pos)) {
      pos += 5;
      return false;
    }
    if (ch === "n" && rawText.startsWith("null", pos)) {
      pos += 4;
      return null;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      return parseNumber();
    }
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} unexpected JSON token`);
  }

  const parsed = parseValue();
  skipWs();
  if (pos !== len) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `${label} trailing content after JSON root`);
  }
  return parsed;
}

function readBoundedFile(
  filePath: string,
  maxBytes: number,
  label: string,
  missingCode: WorkspaceBackupErrorCode = "IDENTITY_MISMATCH",
  tracker?: CostTracker,
): Buffer {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new WorkspaceBackupError(missingCode, `${label} does not exist`);
    }
    throw new WorkspaceBackupError("PATH_UNSAFE", `cannot inspect ${label}: ${code ?? String(error)}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `${label} is a symbolic link or non-file`);
  }
  if (st.size > maxBytes) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", `${label} exceeds size limit of ${maxBytes} bytes`);
  }
  const bytes = fs.readFileSync(filePath);
  if (tracker) tracker.scannedFiles += 1;
  if (bytes.length > maxBytes) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", `${label} read bytes exceed limit of ${maxBytes} bytes`);
  }
  return bytes;
}

function atomicWriteBytes(targetPath: string, bytes: Uint8Array): void {
  const tmpPath = `${targetPath}.tmp-${randomUUID()}`;
  fs.writeFileSync(tmpPath, bytes);
  fs.renameSync(tmpPath, targetPath);
}

function isForbiddenSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (FORBIDDEN_INCLUDE_SEGMENTS.has(lower)) return true;
  if (lower.startsWith(".env.") || lower.startsWith("id_rsa.") || lower.startsWith("id_ed25519.")) {
    return true;
  }
  return false;
}

function assertSafeRelativeSegment(segment: string, fullPath: string, checkForbidden: boolean): void {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.trim() !== segment ||
    segment.endsWith(".") ||
    CONTROL_CHAR_RE.test(segment) ||
    WINDOWS_FORBIDDEN_CHAR_RE.test(segment) ||
    WINDOWS_RESERVED_NAME_RE.test(segment)
  ) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `unsafe path segment '${segment}' in '${fullPath}'`);
  }
  if (GLOB_CHAR_RE.test(segment)) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `glob characters are not allowed in '${fullPath}'`);
  }
  if (checkForbidden && isForbiddenSegment(segment)) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `restricted path segment '${segment}' in '${fullPath}'`);
  }
}

function assertSafeManifestRelPath(relPath: unknown, label: string, checkForbidden: boolean): string {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 1024 || relPath.trim() !== relPath) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `${label} '${String(relPath)}' is empty or invalid`);
  }
  if (relPath.startsWith("/") || relPath.endsWith("/") || relPath.includes("//") || relPath.includes("\\") || relPath.includes(":")) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `${label} '${relPath}' has unsafe separator or prefix`);
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    assertSafeRelativeSegment(seg, relPath, checkForbidden);
  }
  return relPath;
}

function normalizeIncludePaths(rawIncludes: unknown): string[] {
  if (!Array.isArray(rawIncludes)) {
    throw new WorkspaceBackupError("INVALID_INPUT", "includeProjectPaths must be an array");
  }
  if (rawIncludes.length > MAX_INCLUDE_PATHS) {
    throw new WorkspaceBackupError("INVALID_INPUT", `includeProjectPaths exceeds maximum of ${MAX_INCLUDE_PATHS}`);
  }
  const unique = new Set<string>();
  for (const item of rawIncludes) {
    if (typeof item !== "string") {
      throw new WorkspaceBackupError("INVALID_INPUT", "includeProjectPaths entries must be strings");
    }
    if (item.length === 0 || item.length > 260 || item.trim() !== item) {
      throw new WorkspaceBackupError("PATH_UNSAFE", `invalid include path '${item}'`);
    }
    if (CONTROL_CHAR_RE.test(item) || GLOB_CHAR_RE.test(item)) {
      throw new WorkspaceBackupError("PATH_UNSAFE", `unsafe characters in include path '${item}'`);
    }
    if (
      item.includes("\\") ||
      item.startsWith("/") ||
      item.endsWith("/") ||
      item.includes("//") ||
      item.includes(":")
    ) {
      throw new WorkspaceBackupError("PATH_UNSAFE", `include path must use clean relative forward-slash form: '${item}'`);
    }
    const segments = item.split("/");
    for (const seg of segments) {
      assertSafeRelativeSegment(seg, item, true);
    }
    unique.add(segments.join("/"));
  }
  return Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function validateRealDirectoryPath(rawPath: unknown, label: string, missingCode: WorkspaceBackupErrorCode): string {
  if (
    typeof rawPath !== "string" ||
    rawPath.trim().length === 0 ||
    rawPath.trim() !== rawPath ||
    CONTROL_CHAR_RE.test(rawPath)
  ) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `${label} must be a valid path string`);
  }
  if (!isAbsolute(rawPath)) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `${label} must be an absolute path`);
  }
  const resolved = resolve(rawPath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new WorkspaceBackupError(missingCode, `${label} does not exist`);
    }
    throw new WorkspaceBackupError("PATH_UNSAFE", `cannot inspect ${label}: ${code ?? String(error)}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `${label} must be a non-link directory`);
  }
  const real = fs.realpathSync.native(resolved);
  const parsed = parse(resolved);
  const relFromRoot = resolved.slice(parsed.root.length);
  if (relFromRoot) {
    const segments = relFromRoot.split(/[\\/]/).filter(Boolean);
    let cur = parsed.root;
    for (const seg of segments) {
      cur = join(cur, seg);
      const segStat = fs.lstatSync(cur);
      if (segStat.isSymbolicLink()) {
        throw new WorkspaceBackupError("PATH_UNSAFE", `${label} traverses a symbolic link or junction`);
      }
    }
  }
  if (process.platform === "win32") {
    if (real.slice(2) !== resolved.slice(2) || real.slice(0, 2).toUpperCase() !== resolved.slice(0, 2).toUpperCase()) {
      throw new WorkspaceBackupError("PATH_UNSAFE", `${label} resolves via alias or reparse point`);
    }
  } else if (real !== resolved) {
    throw new WorkspaceBackupError("PATH_UNSAFE", `${label} resolves via alias or reparse point`);
  }
  return real;
}

function validateDestinationRoot(sourceReal: string, destinationRoot: unknown): string {
  const destReal = validateRealDirectoryPath(destinationRoot, "destinationRoot", "NOT_FOUND");
  const srcCmp = process.platform === "win32" ? sourceReal.toLowerCase() : sourceReal;
  const dstCmp = process.platform === "win32" ? destReal.toLowerCase() : destReal;
  if (dstCmp === srcCmp) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "destinationRoot cannot equal source workspace root");
  }
  if (dstCmp.startsWith(`${srcCmp}${sep}`)) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "destinationRoot cannot lie inside source workspace root");
  }
  if (srcCmp.startsWith(`${dstCmp}${sep}`)) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "destinationRoot cannot contain source workspace root");
  }
  return destReal;
}

function inspectChildInsideRoot(
  rootReal: string,
  relPath: string,
  missingCode: WorkspaceBackupErrorCode,
): { absPath: string; stat: fs.BigIntStats } {
  const segments = relPath.split("/");
  let curAbs = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    curAbs = join(curAbs, seg);
    let st: fs.BigIntStats;
    try {
      st = fs.lstatSync(curAbs, { bigint: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        throw new WorkspaceBackupError(missingCode, `path '${relPath}' does not exist`);
      }
      throw new WorkspaceBackupError("PATH_UNSAFE", `cannot inspect '${relPath}': ${code ?? String(error)}`);
    }
    if (st.isSymbolicLink()) {
      throw new WorkspaceBackupError("PATH_UNSAFE", `path '${relPath}' traverses a symbolic link or junction`);
    }
    const realCur = fs.realpathSync.native(curAbs);
    assertContained(rootReal, realCur);
    const expected = join(rootReal, ...segments.slice(0, i + 1));
    if (realCur !== expected) {
      throw new WorkspaceBackupError("PATH_UNSAFE", `path '${relPath}' resolves via alias or reparse point`);
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new WorkspaceBackupError("PATH_UNSAFE", `ancestor of '${relPath}' is not a directory`);
    }
    if (i === segments.length - 1) {
      if (!st.isFile() && !st.isDirectory()) {
        throw new WorkspaceBackupError("PATH_UNSAFE", `unsupported filesystem type at '${relPath}'`);
      }
      return { absPath: curAbs, stat: st };
    }
  }
  throw new WorkspaceBackupError("PATH_UNSAFE", `invalid path '${relPath}'`);
}

function assertNotExistsSafe(targetPath: string, label: string, conflictCode: WorkspaceBackupErrorCode = "IDENTITY_MISMATCH"): void {
  try {
    fs.lstatSync(targetPath);
    throw new WorkspaceBackupError(conflictCode, `${label} unexpectedly exists`);
  } catch (error) {
    if (error instanceof WorkspaceBackupError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      throw new WorkspaceBackupError("PATH_UNSAFE", `failed inspecting ${label}: ${code ?? String(error)}`);
    }
  }
}

function getSourceRootIdentity(sourceReal: string): SourceIdentity {
  const st = fs.lstatSync(sourceReal, { bigint: true });
  return {
    dev: String(st.dev),
    ino: String(st.ino),
    birthtimeNs: String(st.birthtimeNs),
  };
}

function sourceIdentitiesEqual(a: SourceIdentity, b: SourceIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function verifyWorkspaceRootSafety(workspace: WorkspaceStore, tracker?: CostTracker): {
  sourceReal: string;
  sourceIdentity: SourceIdentity;
  metadataBytes: Buffer;
  metadataSha256: string;
  metadataDoc: Record<string, unknown>;
} {
  if (!workspace || typeof workspace !== "object" || !workspace.db || typeof workspace.root !== "string") {
    throw new WorkspaceBackupError("INVALID_INPUT", "a valid WorkspaceStore instance is required");
  }
  const sourceReal = validateRealDirectoryPath(workspace.root, "sourceRoot", "NOT_FOUND");
  const sourceIdentity = getSourceRootIdentity(sourceReal);

  inspectChildInsideRoot(sourceReal, ".personal-agent", "IDENTITY_MISMATCH");
  const objectsCheck = inspectChildInsideRoot(sourceReal, ".personal-agent/objects", "IDENTITY_MISMATCH");
  if (!objectsCheck.stat.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", ".personal-agent/objects is not a directory");
  }
  const metaCheck = inspectChildInsideRoot(sourceReal, ".personal-agent/metadata.json", "IDENTITY_MISMATCH");
  const metadataBytes = readBoundedFile(metaCheck.absPath, MAX_MANIFEST_OR_PENDING_BYTES, "workspace metadata.json", "IDENTITY_MISMATCH", tracker);
  const metadataSha256 = sha256Bytes(metadataBytes, tracker);
  const metaRaw = strictParseJson(metadataBytes.toString("utf8"), "workspace metadata.json");
  if (!isPlainObject(metaRaw)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "workspace metadata.json must be an object");
  }
  if (metaRaw.schemaVersion !== 2) {
    throw new WorkspaceBackupError("UNSUPPORTED", `unsupported workspace metadata schemaVersion: ${String(metaRaw.schemaVersion)}`);
  }
  if (metaRaw.status !== "committed" || metaRaw.projectId !== workspace.projectId || metaRaw.root !== sourceReal) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "workspace metadata.json disagrees with workspace store");
  }
  if (typeof metaRaw.name !== "string" || metaRaw.name.length === 0) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "workspace metadata.json missing name");
  }
  const dbCheck = inspectChildInsideRoot(sourceReal, ".personal-agent/state.sqlite", "IDENTITY_MISMATCH");
  if (!dbCheck.stat.isFile()) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "workspace state.sqlite is not a file");
  }
  if (dbCheck.stat.size > BigInt(MAX_DATABASE_BYTES)) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", "source workspace database exceeds 64 MiB limit");
  }
  const walAbs = join(sourceReal, ".personal-agent", "state.sqlite-wal");
  try {
    const walSt = fs.lstatSync(walAbs);
    if (walSt.isSymbolicLink() || !walSt.isFile()) {
      throw new WorkspaceBackupError("PATH_UNSAFE", "source database WAL path is unsafe");
    }
    if (Number(dbCheck.stat.size) + walSt.size > MAX_DATABASE_BYTES) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", "source database + WAL exceeds 64 MiB limit");
    }
  } catch (error) {
    if (error instanceof WorkspaceBackupError) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new WorkspaceBackupError("PATH_UNSAFE", "failed inspecting source database WAL");
    }
  }

  return { sourceReal, sourceIdentity, metadataBytes, metadataSha256, metadataDoc: metaRaw };
}

function tildeFenceFor(value: string): string {
  let maxRun = 3;
  const matches = value.match(/~+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return "~".repeat(maxRun + 1);
}

interface CleanupSummaryBindingRecord {
  projectId: string;
  taskId: string;
  roundId: string;
  version: number;
  path: string;
  contentHash: string;
}

interface InspectedCleanupResult {
  operationId: string;
  planId: string;
  planHash: string;
  projectId: string;
  cleanedResourceIds: string[];
  summaryBindings: CleanupSummaryBindingRecord[];
}

function hasExactKeys(obj: Record<string, unknown>, requiredKeys: readonly string[]): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== requiredKeys.length) {
    return false;
  }
  const allowed = new Set(requiredKeys);
  return keys.every((key) => allowed.has(key));
}

function computeCleanupResultFingerprint(result: Record<string, unknown>, tracker?: CostTracker): string {
  return sha256Text(
    stableJson({
      schemaVersion: result.schemaVersion,
      operationId: result.operationId,
      planId: result.planId,
      planHash: result.planHash,
      projectId: result.projectId,
      status: result.status,
      cleanedResourceIds: result.cleanedResourceIds,
      remaining: result.remaining,
      summaryBindings: result.summaryBindings,
      cost: result.cost,
      completedAt: result.completedAt,
    }),
    tracker,
  );
}

function parseSummaryMarkdownMetadata(
  markdown: string,
  expected: { projectId: string; taskId: string; roundId: string; version: number; result: string },
): { changes: string } {
  const titlePrefix = "# Round Summary: ";
  if (!markdown.startsWith(titlePrefix)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "summary markdown missing title");
  }
  const titleEnd = markdown.indexOf("\n", titlePrefix.length);
  if (titleEnd < 0) throw new WorkspaceBackupError("IDENTITY_MISMATCH", "summary markdown invalid title");
  const headerRoundId = markdown.slice(titlePrefix.length, titleEnd);
  let pos = titleEnd + 1;
  const notice = "\n存储记录，不授予验收、采纳、实施或删除权限\n\n";
  if (!markdown.startsWith(notice, pos)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "summary markdown missing authority notice");
  }
  pos += notice.length;

  const consumeMeta = (label: string): string => {
    const prefix = `- ${label}: \``;
    if (!markdown.startsWith(prefix, pos)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown missing '${label}'`);
    }
    const start = pos + prefix.length;
    const end = markdown.indexOf("`\n", start);
    if (end < 0) throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown bad '${label}'`);
    const val = markdown.slice(start, end);
    if (val.includes("`") || val.includes("\n") || val.includes("\r") || val.includes("\0")) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown invalid '${label}'`);
    }
    pos = end + 2;
    return val;
  };

  const mProj = consumeMeta("projectId");
  const mTask = consumeMeta("taskId");
  const mRound = consumeMeta("roundId");
  const mVer = consumeMeta("version");
  const mRes = consumeMeta("result");
  if (!markdown.startsWith("\n", pos)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "summary markdown missing section separator");
  }
  pos += 1;

  const headings = [
    ["Changes", false],
    ["Validation", false],
    ["Important Defects", false],
    ["Remaining", false],
    ["Limitations", true],
  ] as const;
  let changesSection = "";
  for (const [heading, isLast] of headings) {
    const prefix = `## ${heading}\n\n`;
    if (!markdown.startsWith(prefix, pos)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown missing '${heading}'`);
    }
    pos += prefix.length;
    const match = markdown.slice(pos).match(/^(~{4,})text\n/);
    if (!match) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown bad fence at '${heading}'`);
    }
    const fence = match[1];
    pos += match[0].length;
    const closeToken = `\n${fence}`;
    const closeIdx = markdown.indexOf(closeToken, pos);
    if (closeIdx < 0) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown unterminated '${heading}'`);
    }
    const val = markdown.slice(pos, closeIdx);
    if (tildeFenceFor(val) !== fence) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown mismatched fence at '${heading}'`);
    }
    if (heading === "Changes") {
      changesSection = val;
    }
    pos = closeIdx + closeToken.length;
    const trailer = isLast ? "\n" : "\n\n";
    if (!markdown.startsWith(trailer, pos)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary markdown bad trailer at '${heading}'`);
    }
    pos += trailer.length;
  }

  if (pos !== markdown.length) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "summary markdown trailing bytes");
  }
  if (
    headerRoundId !== expected.roundId ||
    mProj !== expected.projectId ||
    mTask !== expected.taskId ||
    mRound !== expected.roundId ||
    mVer !== String(expected.version) ||
    mRes !== expected.result
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "summary markdown disagrees with locator metadata");
  }
  return { changes: changesSection };
}

function verifySummaryCleanupMarkdownBinding(
  sum: { roundId: string; version: number; lastOperationId: string },
  changesMarkdown: string,
  cleanupResults: InspectedCleanupResult[],
): void {
  const matchingResults = cleanupResults.filter((res) =>
    res.summaryBindings.some((sb) => sb.roundId === sum.roundId && sb.version === sum.version),
  );
  if (matchingResults.length === 0) {
    return;
  }
  if (matchingResults.length > 1) {
    throw new WorkspaceBackupError(
      "IDENTITY_MISMATCH",
      `multiple cleanup results claim summary version ${sum.version} for round '${sum.roundId}'`,
    );
  }
  const targetRes = matchingResults[0];
  const blockMatch = changesMarkdown.match(/\[space-cleanup\]\r?\n([\s\S]*?)\r?\n\[\/space-cleanup\]/);
  if (!blockMatch) {
    throw new WorkspaceBackupError(
      "IDENTITY_MISMATCH",
      `summary '${sum.roundId}' v${sum.version} missing [space-cleanup] block for operation '${targetRes.operationId}'`,
    );
  }
  const kv = new Map<string, string>();
  for (const rawLine of blockMatch[1].split(/\r?\n/)) {
    const colonIdx = rawLine.indexOf(": ");
    if (colonIdx <= 0) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `malformed [space-cleanup] line in summary '${sum.roundId}'`);
    }
    const key = rawLine.slice(0, colonIdx);
    const value = rawLine.slice(colonIdx + 2);
    kv.set(key, value);
  }
  if (
    kv.get("operationId") !== targetRes.operationId ||
    kv.get("planId") !== targetRes.planId ||
    kv.get("planHash") !== targetRes.planHash
  ) {
    throw new WorkspaceBackupError(
      "IDENTITY_MISMATCH",
      `summary '${sum.roundId}' [space-cleanup] locator/planHash disagrees with cleanup result '${targetRes.operationId}'`,
    );
  }
  const rawCleanedIds = kv.get("cleanedResourceIds");
  const expectedSortedIds = [...targetRes.cleanedResourceIds].sort().join(", ");
  if (typeof rawCleanedIds !== "string") {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary '${sum.roundId}' missing cleanedResourceIds`);
  }
  const actualSortedIds = rawCleanedIds
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "none")
    .sort()
    .join(", ");
  if (actualSortedIds !== expectedSortedIds) {
    throw new WorkspaceBackupError(
      "IDENTITY_MISMATCH",
      `summary '${sum.roundId}' cleanedResourceIds disagrees with cleanup result '${targetRes.operationId}'`,
    );
  }
}

interface InspectedRunRecord {
  id: string;
  state: string;
  commandPath: string;
  resultPath: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutSha256: string | null;
  stderrSha256: string | null;
  logTruncated: boolean;
}

interface QueueRunBinding {
  projectId: string;
  taskId: string;
  roundId: string;
  jobId: string;
  runId: string;
  attempt: number;
  ownerToken: string;
  backend: string;
  backendVersion: string;
  inputHash: string;
  cmdFingerprint: string;
  sessionId: string | null;
}

interface InspectedDbData {
  projectName: string;
  nonMessageCanonical: string;
  nonMessageStateHash: string;
  attachmentShas: string[];
  summaries: Array<{
    roundId: string;
    taskId: string;
    version: number;
    result: string;
    path: string;
    contentHash: string;
    lastOperationId: string;
  }>;
  cleanupResults: InspectedCleanupResult[];
  candidates: Array<{
    candidateId: string;
    taskId: string;
    roundId: string;
    operationId: string;
    requestFingerprint: string;
    metadataSha256: string;
    baselineSha256: string;
  }>;
  resources: Array<{
    resourceId: string;
    kind: string;
    producerId: string;
    path: string;
    materialized: boolean;
    rootIdentity: { kind: string; dev: string; ino: string; birthtimeNs: string } | null;
  }>;
  cleanedCandidateIds: Set<string>;
  cleanedRunIds: Set<string>;
  runs: InspectedRunRecord[];
  queueRunBindings: Map<string, QueueRunBinding>;
}

function normalizeRunPathToRel(runId: string, rawPath: unknown, label: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${runId}' missing ${label}`);
  }
  const rel = rawPath.startsWith("runs/") ? `.personal-agent/${rawPath}` : rawPath;
  assertSafeManifestRelPath(rel, `run '${runId}' ${label}`, false);
  const requiredPrefix = `.personal-agent/runs/${runId}/`;
  if (!rel.startsWith(requiredPrefix) || rel.length <= requiredPrefix.length) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${runId}' ${label} '${rawPath}' escapes run directory`);
  }
  return rel;
}

function verifyRunRequiredReferences(
  runs: InspectedRunRecord[],
  getFile: (relPath: string) => { bytes: number; sha256: string } | undefined,
  cleanedRunIds?: ReadonlySet<string>,
  queueRunBindings?: ReadonlyMap<string, QueueRunBinding>,
  getFileBytes?: (relPath: string) => Buffer | undefined,
): void {
  const verifyStream = (
    run: InspectedRunRecord,
    stream: "stdout" | "stderr",
    expectedBytes: number,
    expectedSha256: string | null,
  ): void => {
    // Preserve optional/null-empty stream semantics when no output or digest was recorded
    if (expectedSha256 === null && expectedBytes === 0) {
      return;
    }
    const binEntry = getFile(`.personal-agent/runs/${run.id}/${stream}.bin`);
    const logEntry = getFile(`.personal-agent/runs/${run.id}/${stream}.log`);
    const entry = binEntry ?? logEntry;
    if (!entry) {
      throw new WorkspaceBackupError(
        "IDENTITY_MISMATCH",
        `run '${run.id}' in state '${run.state}' is missing required ${stream} artifact (.bin or .log)`,
      );
    }
    if (!run.logTruncated) {
      if (entry.bytes !== expectedBytes) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' ${stream} byte size mismatch`);
      }
      if (expectedSha256 !== null && entry.sha256 !== expectedSha256) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' ${stream} sha256 mismatch`);
      }
    } else if (entry.bytes > expectedBytes) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' truncated ${stream} exceeds recorded bytes`);
    } else if (expectedSha256 !== null && entry.bytes === expectedBytes && entry.sha256 !== expectedSha256) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' truncated ${stream} sha256 mismatch`);
    }
  };

  for (const run of runs) {
    // Preserve existing semantics for interrupted_unknown or legally space-cleaned runs
    if (run.state === "interrupted_unknown" || cleanedRunIds?.has(run.id)) {
      continue;
    }
    const cmdRel = normalizeRunPathToRel(run.id, run.commandPath, "command_path");
    if (!getFile(cmdRel)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' missing required command artifact '${cmdRel}'`);
    }
    const resRel = normalizeRunPathToRel(run.id, run.resultPath, "result_path");
    if (!getFile(resRel)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' missing required result artifact '${resRel}'`);
    }
    const binding = queueRunBindings?.get(run.id);
    if (binding && getFileBytes) {
      const cmdBuf = getFileBytes(cmdRel);
      const resBuf = getFileBytes(resRel);
      if (!cmdBuf || !resBuf) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' missing queue command/result payload bytes`);
      }
      let cmdRaw: unknown;
      let resRaw: unknown;
      try {
        cmdRaw = JSON.parse(cmdBuf.toString("utf8")) as unknown;
        resRaw = JSON.parse(resBuf.toString("utf8")) as unknown;
      } catch {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' queue command/result JSON is invalid`);
      }
      const parsedCmd = validateCommandRecordShape(cmdRaw);
      if (
        !parsedCmd ||
        parsedCmd.projectId !== binding.projectId ||
        parsedCmd.taskId !== binding.taskId ||
        parsedCmd.roundId !== binding.roundId ||
        parsedCmd.jobId !== binding.jobId ||
        parsedCmd.runId !== binding.runId ||
        parsedCmd.attempt !== binding.attempt ||
        parsedCmd.ownerToken !== binding.ownerToken ||
        parsedCmd.backend !== binding.backend ||
        parsedCmd.backendVersion !== binding.backendVersion ||
        parsedCmd.inputHash !== binding.inputHash ||
        parsedCmd.cmdFingerprint !== binding.cmdFingerprint
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' queue command binding verification failed`);
      }
      if (
        !isPlainObject(resRaw) ||
        resRaw.schemaVersion !== 1 ||
        resRaw.projectId !== binding.projectId ||
        resRaw.taskId !== binding.taskId ||
        resRaw.roundId !== binding.roundId ||
        resRaw.jobId !== binding.jobId ||
        resRaw.runId !== binding.runId ||
        resRaw.attempt !== binding.attempt ||
        resRaw.ownerToken !== binding.ownerToken ||
        resRaw.backend !== binding.backend ||
        resRaw.backendVersion !== binding.backendVersion ||
        resRaw.inputHash !== binding.inputHash ||
        resRaw.cmdFingerprint !== binding.cmdFingerprint ||
        (binding.sessionId !== null && resRaw.sessionId !== binding.sessionId)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${run.id}' queue result binding verification failed`);
      }
    }
    verifyStream(run, "stdout", run.stdoutBytes, run.stdoutSha256);
    verifyStream(run, "stderr", run.stderrBytes, run.stderrSha256);
  }
}

/**
 * Inspects a SQLite database strictly read-only for schema version, integrity,
 * quiescent state, known internal namespaces, and referenced artifact bindings.
 */
function inspectWorkspaceDatabase(
  db: DatabaseSync,
  expectedProjectId: string,
  expectedMetaName: string,
  opts?: { tracker?: CostTracker; skipHash?: boolean },
): InspectedDbData {
  const versionRow = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
  const userVersion = versionRow?.user_version;
  if (userVersion !== 2) {
    throw new WorkspaceBackupError("UNSUPPORTED", `unsupported database user_version: ${String(userVersion)}`);
  }
  const integrityRow = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined;
  if (integrityRow?.integrity_check !== "ok") {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `database integrity_check failed: ${String(integrityRow?.integrity_check)}`);
  }
  const fkErrors = db.prepare("PRAGMA foreign_key_check").all();
  if (fkErrors.length > 0) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "database foreign_key_check failed");
  }

  const wsRows = db.prepare("SELECT id, name, created_at FROM workspace ORDER BY id").all() as Array<Record<string, unknown>>;
  if (wsRows.length !== 1 || wsRows[0].id !== expectedProjectId || wsRows[0].name !== expectedMetaName) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "database workspace table disagrees with metadata");
  }

  const roles = db.prepare("SELECT id, name, kind, agent_config, provider_status, created_at FROM roles ORDER BY id").all() as Array<Record<string, unknown>>;
  const tasks = db.prepare("SELECT id, title, state, synthetic, created_at FROM tasks ORDER BY id").all() as Array<Record<string, unknown>>;
  const rounds = db.prepare("SELECT id, task_id, title, state, synthetic, created_at FROM rounds ORDER BY id").all() as Array<Record<string, unknown>>;
  const runs = db.prepare("SELECT * FROM runs ORDER BY id").all() as Array<Record<string, unknown>>;

  const taskIds = new Set(tasks.map((t) => String(t.id)));
  const roundToTask = new Map<string, string>();
  for (const r of rounds) {
    const rid = String(r.id);
    const tid = String(r.task_id);
    if (!taskIds.has(tid)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `round '${rid}' references missing task '${tid}'`);
    }
    roundToTask.set(rid, tid);
  }

  const parsedRuns: InspectedDbData["runs"] = [];
  for (const r of runs) {
    if (r.project_id !== expectedProjectId) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "run row belongs to wrong projectId");
    }
    if (!taskIds.has(String(r.task_id)) || roundToTask.get(String(r.round_id)) !== String(r.task_id)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${String(r.id)}' references invalid task/round`);
    }
    const state = String(r.state);
    if (!TERMINAL_OR_UNKNOWN_RUN_STATES.has(state)) {
      throw new WorkspaceBackupError("RESOURCE_BUSY", `active run '${String(r.id)}' in state '${state}' blocks backup`);
    }
    const runId = String(r.id);
    const commandPath = normalizeRunPathToRel(runId, r.command_path, "command_path");
    const resultPath = normalizeRunPathToRel(runId, r.result_path, "result_path");
    const stdoutBytes = Number(r.stdout_bytes);
    const stderrBytes = Number(r.stderr_bytes);
    if (!Number.isSafeInteger(stdoutBytes) || stdoutBytes < 0 || !Number.isSafeInteger(stderrBytes) || stderrBytes < 0) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${runId}' has invalid stream byte counts`);
    }
    const stdoutSha = r.stdout_sha256 === null ? null : String(r.stdout_sha256);
    const stderrSha = r.stderr_sha256 === null ? null : String(r.stderr_sha256);
    if ((stdoutSha !== null && !HASH_RE.test(stdoutSha)) || (stderrSha !== null && !HASH_RE.test(stderrSha))) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${runId}' has invalid stream digest`);
    }
    const logTruncatedRaw = Number(r.log_truncated);
    if (logTruncatedRaw !== 0 && logTruncatedRaw !== 1) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `run '${runId}' has invalid log_truncated flag`);
    }
    parsedRuns.push({
      id: runId,
      state,
      commandPath,
      resultPath,
      stdoutBytes,
      stderrBytes,
      stdoutSha256: stdoutSha,
      stderrSha256: stderrSha,
      logTruncated: logTruncatedRaw === 1,
    });
  }

  const queueTables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('run_queue_jobs', 'run_queue_attempts') ORDER BY name")
    .all() as Array<{ name?: string }>;
  if (queueTables.length === 1) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "database has incomplete queue extension schema");
  }
  const hasQueueTables = queueTables.length === 2;

  const agentTables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('agent_requests', 'agent_sessions', 'agent_attempts', 'agent_approvals') ORDER BY name",
    )
    .all() as Array<{ name?: string }>;
  if (agentTables.length > 0 && agentTables.length < 4) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "database has incomplete agent provider extension schema");
  }
  const hasAgentTables = agentTables.length === 4;
  const roleIds = new Set(roles.map((r) => String(r.id)));
  const rawRunById = new Map(runs.map((r) => [String(r.id), r]));

  let agentRequests: Array<Record<string, unknown>> = [];
  let agentSessions: Array<Record<string, unknown>> = [];
  let agentAttempts: Array<Record<string, unknown>> = [];
  let agentApprovals: Array<Record<string, unknown>> = [];
  const agentReqById = new Map<string, Record<string, unknown>>();
  const agentSessionById = new Map<string, Record<string, unknown>>();

  if (hasAgentTables) {
    agentRequests = db.prepare("SELECT * FROM agent_requests ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    agentSessions = db.prepare("SELECT * FROM agent_sessions ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    agentAttempts = db.prepare("SELECT * FROM agent_attempts ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    agentApprovals = db.prepare("SELECT * FROM agent_approvals ORDER BY id ASC").all() as Array<Record<string, unknown>>;

    for (const s of agentSessions) {
      const sid = String(s.id ?? "");
      if (
        !sid ||
        s.project_id !== expectedProjectId ||
        !roleIds.has(String(s.role_id)) ||
        typeof s.candidate_id !== "string" ||
        !s.candidate_id ||
        typeof s.thread_id !== "string" ||
        !s.thread_id ||
        !["active", "closed", "unavailable"].includes(String(s.status))
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent_session '${sid}' integrity check failed`);
      }
      agentSessionById.set(sid, s);
    }

    for (const ar of agentRequests) {
      const arid = String(ar.id ?? "");
      if (
        !arid ||
        ar.project_id !== expectedProjectId ||
        !taskIds.has(String(ar.task_id)) ||
        roundToTask.get(String(ar.round_id)) !== String(ar.task_id) ||
        !roleIds.has(String(ar.role_id))
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent_request '${arid}' references invalid project/task/round/role`);
      }
      let policyObj: unknown;
      try {
        policyObj = strictParseJson(String(ar.effective_policy), `agent_request[${arid}].effective_policy`);
      } catch {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent_request '${arid}' has invalid effective_policy JSON`);
      }
      if (!isPlainObject(policyObj)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent_request '${arid}' effective_policy must be object`);
      }
      if (ar.session_id !== null) {
        const linkedSess = agentSessionById.get(String(ar.session_id));
        if (
          !linkedSess ||
          linkedSess.role_id !== ar.role_id ||
          linkedSess.candidate_id !== ar.candidate_id
        ) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent_request '${arid}' references incompatible session '${String(ar.session_id)}'`);
        }
      }
      const expectedArHash = computeAgentRequestInputHash({
        schemaVersion: Number(ar.schema_version),
        inputVersion: Number(ar.input_version),
        projectId: expectedProjectId,
        requestId: String(ar.request_id),
        taskId: String(ar.task_id),
        roundId: String(ar.round_id),
        roleId: String(ar.role_id),
        candidateId: String(ar.candidate_id),
        sessionId: ar.session_id === null ? null : String(ar.session_id),
        purpose: ar.purpose === "planning" ? "planning" : "execute",
        contextSnapshotId:
          ar.context_snapshot_id === null || ar.context_snapshot_id === undefined
            ? null
            : String(ar.context_snapshot_id),
        visibility:
          typeof ar.visibility_json === "string" && ar.visibility_json.trim().length > 0
            ? (strictParseJson(String(ar.visibility_json), `agent_request[${arid}].visibility_json`) as string[])
            : [],
        prompt: String(ar.prompt),
        model: String(ar.model),
        effectivePolicy: policyObj as unknown as Parameters<typeof computeAgentRequestInputHash>[0]["effectivePolicy"],
        candidateBaselineHash: String(ar.candidate_baseline_hash),
      });
      if (ar.input_hash !== expectedArHash) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent_request '${arid}' input_hash mismatch`);
      }
      agentReqById.set(arid, ar);
    }
  }

  let queueJobs: Array<Record<string, unknown>> = [];
  let queueAttempts: Array<Record<string, unknown>> = [];
  const queueRunBindings = new Map<string, QueueRunBinding>();
  const jobById = new Map<string, Record<string, unknown>>();
  if (hasQueueTables) {
    queueJobs = db.prepare("SELECT * FROM run_queue_jobs ORDER BY sequence ASC, id ASC").all() as Array<Record<string, unknown>>;
    queueAttempts = db.prepare("SELECT * FROM run_queue_attempts ORDER BY job_id ASC, attempt ASC").all() as Array<Record<string, unknown>>;
    const seenSequences = new Set<number>();
    for (const qj of queueJobs) {
      const jobId = String(qj.id ?? "");
      if (!jobId || qj.project_id !== expectedProjectId) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' project identity mismatch`);
      }
      if (!taskIds.has(String(qj.task_id)) || roundToTask.get(String(qj.round_id)) !== String(qj.task_id)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' references invalid task/round`);
      }
      const seq = Number(qj.sequence);
      if (!Number.isSafeInteger(seq) || seq <= 0 || seenSequences.has(seq)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' has invalid or duplicate sequence`);
      }
      seenSequences.add(seq);
      const qState = String(qj.state);
      if (!VALID_QUEUE_STATES.has(qState)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' has unknown state '${qState}'`);
      }
      if (qState === "starting" || qState === "running") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `active queue job '${jobId}' in state '${qState}' blocks backup`);
      }
      if (qState === "interrupted_unknown" && (!qj.acknowledged_request_id || Number(qj.unknown_live_cleared) !== 1)) {
        throw new WorkspaceBackupError(
          "RESOURCE_BUSY",
          `interrupted_unknown queue job '${jobId}' without cleared acknowledgement blocks backup`,
        );
      }
      const attempt = Number(qj.attempt);
      const lastSeq = Number(qj.last_sequence);
      if (!Number.isSafeInteger(attempt) || attempt < 0 || !Number.isSafeInteger(lastSeq) || lastSeq < 0) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' has invalid counters`);
      }
      const agentReqId =
        typeof qj.agent_request_id === "string" && qj.agent_request_id.length > 0 ? qj.agent_request_id : null;
      let expectedInputHash: string;
      if (agentReqId !== null) {
        if (!hasAgentTables) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' references agent_request_id without agent tables`);
        }
        const linkedReq = agentReqById.get(agentReqId);
        if (!linkedReq || linkedReq.task_id !== qj.task_id || linkedReq.round_id !== qj.round_id) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' references invalid or mismatched agent_request_id`);
        }
        expectedInputHash = computeQueueInputHash({
          projectId: expectedProjectId,
          taskId: String(qj.task_id),
          roundId: String(qj.round_id),
          backend: String(qj.backend),
          backendVersion: String(qj.backend_version),
          agentRequestId: agentReqId,
          agentRequestInputHash: String(linkedReq.input_hash),
        });
      } else {
        expectedInputHash = computeQueueInputHash({
          projectId: expectedProjectId,
          taskId: String(qj.task_id),
          roundId: String(qj.round_id),
          backend: String(qj.backend),
          backendVersion: String(qj.backend_version),
        });
      }
      if (qj.input_hash !== expectedInputHash) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' input_hash mismatch`);
      }
      if (qState === "queued" && (qj.run_id !== null || qj.owner_token !== null)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queued job '${jobId}' retains stale run/owner binding`);
      }
      if (qj.run_id !== null) {
        const linkedRun = rawRunById.get(String(qj.run_id));
        if (!linkedRun) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' references missing run '${String(qj.run_id)}'`);
        }
        if (
          linkedRun.state !== qState ||
          linkedRun.task_id !== qj.task_id ||
          linkedRun.round_id !== qj.round_id ||
          linkedRun.backend !== qj.backend
        ) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue job '${jobId}' disagrees with linked run '${String(qj.run_id)}'`);
        }
      }
      jobById.set(jobId, qj);
    }
    for (const qa of queueAttempts) {
      const qaId = String(qa.id ?? "");
      if (qa.project_id !== expectedProjectId) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue attempt '${qaId}' belongs to wrong projectId`);
      }
      const parentJob = jobById.get(String(qa.job_id));
      if (!parentJob) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue attempt '${qaId}' references missing job '${String(qa.job_id)}'`);
      }
      const attemptNum = Number(qa.attempt);
      if (!Number.isSafeInteger(attemptNum) || attemptNum <= 0 || attemptNum > Number(parentJob.attempt)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue attempt '${qaId}' has invalid attempt generation`);
      }
      if (typeof qa.owner_token !== "string" || qa.owner_token.length === 0) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue attempt '${qaId}' missing owner_token`);
      }
      if (qa.state !== "rolled_back" && !rawRunById.has(String(qa.run_id))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `queue attempt '${qaId}' references missing run '${String(qa.run_id)}'`);
      }
      if (qa.state !== "rolled_back" && typeof qa.run_id === "string" && qa.run_id.length > 0) {
        queueRunBindings.set(qa.run_id, {
          projectId: expectedProjectId,
          taskId: String(parentJob.task_id),
          roundId: String(parentJob.round_id),
          jobId: String(parentJob.id),
          runId: qa.run_id,
          attempt: attemptNum,
          ownerToken: String(qa.owner_token),
          backend: String(parentJob.backend),
          backendVersion: String(parentJob.backend_version),
          inputHash: String(parentJob.input_hash),
          cmdFingerprint: String(qa.cmd_fingerprint ?? ""),
          sessionId: typeof qa.session_id === "string" ? qa.session_id : null,
        });
      }
    }
  }

  if (hasAgentTables) {
    const agentAttemptByJobAttempt = new Map<string, Record<string, unknown>>();
    for (const aa of agentAttempts) {
      const aaId = String(aa.id ?? "");
      if (aa.project_id !== expectedProjectId) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent attempt '${aaId}' belongs to wrong projectId`);
      }
      const linkedReq = agentReqById.get(String(aa.agent_request_id));
      const linkedSess = agentSessionById.get(String(aa.session_id));
      if (
        !linkedReq ||
        !linkedSess ||
        linkedSess.thread_id !== aa.thread_id ||
        linkedReq.role_id !== linkedSess.role_id
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent attempt '${aaId}' has invalid request/session/thread binding`);
      }
      if (!rawRunById.has(String(aa.run_id)) || (hasQueueTables && !jobById.has(String(aa.job_id)))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent attempt '${aaId}' references missing run/job`);
      }
      if (aa.state === "starting" || aa.state === "running") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `active agent attempt '${aaId}' blocks backup`);
      }
      agentAttemptByJobAttempt.set(`${String(aa.job_id)}:${Number(aa.attempt)}`, aa);
    }
    for (const ap of agentApprovals) {
      const apId = String(ap.id ?? "");
      const linkedSess = agentSessionById.get(String(ap.session_id));
      const linkedAttempt = agentAttemptByJobAttempt.get(`${String(ap.job_id)}:${Number(ap.attempt)}`);
      if (
        ap.project_id !== expectedProjectId ||
        !roleIds.has(String(ap.role_id)) ||
        !linkedSess ||
        linkedSess.role_id !== ap.role_id ||
        linkedSess.thread_id !== ap.thread_id ||
        !linkedAttempt ||
        linkedAttempt.session_id !== ap.session_id ||
        linkedAttempt.run_id !== ap.run_id ||
        linkedAttempt.thread_id !== ap.thread_id ||
        (linkedAttempt.turn_id !== null && linkedAttempt.turn_id !== ap.turn_id) ||
        !rawRunById.has(String(ap.run_id)) ||
        (hasQueueTables && !jobById.has(String(ap.job_id)))
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent approval '${apId}' has invalid foreign key binding`);
      }
      if (ap.state === "pending") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `pending agent approval '${apId}' blocks backup`);
      }
      if (!["decided", "expired"].includes(String(ap.state))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `agent approval '${apId}' has unknown state '${String(ap.state)}'`);
      }
      if (ap.state === "decided" && !["accept", "decline", "cancel"].includes(String(ap.decision))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `decided agent approval '${apId}' has invalid decision`);
      }
    }
  }

  const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM requests").get() as { cnt: number };
  if (countRow.cnt > MAX_REQUESTS_ROWS) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", `requests row count ${countRow.cnt} exceeds ${MAX_REQUESTS_ROWS}`);
  }

  const internalReqRows = db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key LIKE '__pa_internal__:%' ORDER BY key")
    .all() as Array<{ key: string; fingerprint: string; result: string }>;

  const summaries: InspectedDbData["summaries"] = [];
  const summaryByRound = new Map<
    string,
    { roundId: string; taskId: string; version: number; path: string; contentHash: string; lastOperationId: string }
  >();
  const candidates: InspectedDbData["candidates"] = [];
  const resources: InspectedDbData["resources"] = [];
  const cleanedCandidateIds = new Set<string>();
  const cleanedRunIds = new Set<string>();
  const cleanupResultMap = new Map<string, InspectedCleanupResult>();
  const resourceCleanupChecks: Array<{
    resourceId: string;
    operationId: string;
    planId: string;
    summaryBindings: CleanupSummaryBindingRecord[];
  }> = [];

  for (const row of internalReqRows) {
    const matchedPrefix = KNOWN_INTERNAL_PREFIXES.find((p) => row.key.startsWith(p));
    if (!matchedPrefix) {
      throw new WorkspaceBackupError("UNSUPPORTED", `unsupported internal request prefix: ${row.key}`);
    }
    const suffix = row.key.slice(matchedPrefix.length);
    if (!suffix) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `empty identifier suffix for '${row.key}'`);
    }
    const parsed = strictParseJson(row.result, `requests[${row.key}]`);
    if (!isPlainObject(parsed)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `internal request '${row.key}' is not a JSON object`);
    }

    if (matchedPrefix === "__pa_internal__:lease_project:") {
      if (suffix !== expectedProjectId) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "lease_project key disagrees with projectId");
      }
      if (parsed.heldLeaseId !== null) {
        throw new WorkspaceBackupError("RESOURCE_BUSY", "active write lease held on candidate");
      }
      if (typeof parsed.lastGeneration !== "number" || !Number.isSafeInteger(parsed.lastGeneration) || parsed.lastGeneration < 0) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "corrupt lease_project generation");
      }
    } else if (matchedPrefix === "__pa_internal__:lease_id:") {
      if (parsed.leaseId !== suffix || parsed.projectId !== expectedProjectId) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt lease_id identity '${row.key}'`);
      }
      if (parsed.state === "held") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `held write lease '${suffix}' blocks backup`);
      }
      if (parsed.state !== "released") {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `unknown lease state '${String(parsed.state)}'`);
      }
    } else if (matchedPrefix === "__pa_internal__:lease_op:") {
      if (
        typeof parsed.leaseId !== "string" ||
        !ID_RE.test(parsed.leaseId) ||
        (parsed.projectId !== undefined && parsed.projectId !== expectedProjectId)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt lease_op record '${row.key}'`);
      }
    } else if (matchedPrefix === "__pa_internal__:summary:pending:") {
      if (parsed.projectId !== expectedProjectId || parsed.roundId !== suffix) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt summary pending record '${row.key}'`);
      }
      throw new WorkspaceBackupError("RECOVERY_REQUIRED", `unfinished summary pending record for round '${suffix}'`);
    } else if (matchedPrefix === "__pa_internal__:summary:current:") {
      if (
        parsed.projectId !== expectedProjectId ||
        parsed.roundId !== suffix ||
        typeof parsed.taskId !== "string" ||
        roundToTask.get(suffix) !== parsed.taskId ||
        typeof parsed.version !== "number" ||
        !Number.isSafeInteger(parsed.version) ||
        parsed.version <= 0 ||
        parsed.path !== `.personal-agent/summaries/${suffix}.md` ||
        typeof parsed.contentHash !== "string" ||
        !HASH_RE.test(parsed.contentHash) ||
        parsed.contentHash !== row.fingerprint ||
        (parsed.result !== "verified" && parsed.result !== "failed" && parsed.result !== "unknown") ||
        typeof parsed.lastOperationId !== "string" ||
        !ID_RE.test(parsed.lastOperationId) ||
        typeof parsed.requestFingerprint !== "string" ||
        !HASH_RE.test(parsed.requestFingerprint)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt summary current locator '${row.key}'`);
      }
      const summaryRec = {
        roundId: suffix,
        taskId: parsed.taskId,
        version: parsed.version,
        result: parsed.result,
        path: parsed.path,
        contentHash: parsed.contentHash,
        lastOperationId: parsed.lastOperationId,
      };
      summaries.push(summaryRec);
      summaryByRound.set(suffix, {
        roundId: suffix,
        taskId: parsed.taskId,
        version: parsed.version,
        path: parsed.path,
        contentHash: parsed.contentHash,
        lastOperationId: parsed.lastOperationId,
      });
    } else if (matchedPrefix === "__pa_internal__:candidate_id:") {
      if (
        parsed.candidateId !== suffix ||
        parsed.projectId !== expectedProjectId ||
        typeof parsed.taskId !== "string" ||
        typeof parsed.roundId !== "string" ||
        roundToTask.get(parsed.roundId) !== parsed.taskId ||
        typeof parsed.operationId !== "string" ||
        typeof parsed.requestFingerprint !== "string" ||
        !HASH_RE.test(parsed.requestFingerprint) ||
        parsed.requestFingerprint !== row.fingerprint
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt candidate_id record '${row.key}'`);
      }
      if (parsed.state !== "ready") {
        throw new WorkspaceBackupError("RECOVERY_REQUIRED", `candidate '${suffix}' in non-ready state '${String(parsed.state)}'`);
      }
      if (
        typeof parsed.metadataSha256 !== "string" ||
        !HASH_RE.test(parsed.metadataSha256) ||
        typeof parsed.baselineSha256 !== "string" ||
        !HASH_RE.test(parsed.baselineSha256)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `ready candidate '${suffix}' missing metadata/baseline hashes`);
      }
      candidates.push({
        candidateId: suffix,
        taskId: parsed.taskId,
        roundId: parsed.roundId,
        operationId: parsed.operationId,
        requestFingerprint: parsed.requestFingerprint,
        metadataSha256: parsed.metadataSha256,
        baselineSha256: parsed.baselineSha256,
      });
    } else if (matchedPrefix === "__pa_internal__:candidate_op:") {
      if (parsed.projectId !== expectedProjectId || parsed.operationId !== suffix || typeof parsed.candidateId !== "string") {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt candidate_op record '${row.key}'`);
      }
      if (parsed.state !== undefined) {
        if (!isPlainObject(parsed.state) || parsed.state.candidateId !== parsed.candidateId) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt embedded state in candidate_op '${row.key}'`);
        }
        if (parsed.state.state !== "ready") {
          throw new WorkspaceBackupError("RECOVERY_REQUIRED", `candidate_op '${suffix}' is not ready`);
        }
      }
    } else if (matchedPrefix === "__pa_internal__:resource:") {
      if (
        parsed.schemaVersion !== 1 ||
        parsed.resourceId !== suffix ||
        parsed.projectId !== expectedProjectId ||
        typeof parsed.taskId !== "string" ||
        typeof parsed.roundId !== "string" ||
        roundToTask.get(parsed.roundId) !== parsed.taskId ||
        (parsed.kind !== "candidate" && parsed.kind !== "run" && parsed.kind !== "temporary") ||
        typeof parsed.producerId !== "string" ||
        typeof parsed.path !== "string" ||
        typeof parsed.materialized !== "boolean" ||
        !Array.isArray(parsed.consumers)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt resource record '${row.key}'`);
      }
      for (const c of parsed.consumers) {
        if (
          !isPlainObject(c) ||
          typeof c.consumerId !== "string" ||
          typeof c.taskId !== "string" ||
          typeof c.roundId !== "string" ||
          roundToTask.get(c.roundId) !== c.taskId ||
          (c.state !== "active" && c.state !== "released")
        ) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt consumer in resource '${suffix}'`);
        }
      }
      if (
        parsed.path === ".personal-agent" ||
        parsed.path === ".personal-agent/objects" ||
        parsed.path.startsWith(".personal-agent/objects/") ||
        parsed.path === ".personal-agent/summaries" ||
        parsed.path.startsWith(".personal-agent/summaries/")
      ) {
        throw new WorkspaceBackupError("PATH_UNSAFE", `resource '${suffix}' targets restricted path '${parsed.path}'`);
      }
      if (parsed.rootIdentity !== null) {
        if (
          !isPlainObject(parsed.rootIdentity) ||
          (parsed.rootIdentity.kind !== "directory" && parsed.rootIdentity.kind !== "file") ||
          typeof parsed.rootIdentity.dev !== "string" ||
          typeof parsed.rootIdentity.ino !== "string" ||
          typeof parsed.rootIdentity.birthtimeNs !== "string"
        ) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt rootIdentity in resource '${suffix}'`);
        }
      }
      if (parsed.cleanupState !== undefined || parsed.cleaned !== undefined) {
        if (
          parsed.cleanupState !== "cleaned" ||
          parsed.materialized !== false ||
          parsed.rootIdentity !== null ||
          !isPlainObject(parsed.cleaned) ||
          typeof parsed.cleaned.operationId !== "string" ||
          parsed.cleaned.operationId.length === 0 ||
          typeof parsed.cleaned.planId !== "string" ||
          parsed.cleaned.planId.length === 0 ||
          typeof parsed.cleaned.cleanedAt !== "string" ||
          parsed.cleaned.cleanedAt.length === 0 ||
          !Array.isArray(parsed.cleaned.summaryBindings) ||
          parsed.cleaned.summaryBindings.length === 0
        ) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt cleanup metadata in resource '${suffix}'`);
        }
        for (const sb of parsed.cleaned.summaryBindings) {
          if (
            !isPlainObject(sb) ||
            sb.projectId !== expectedProjectId ||
            typeof sb.taskId !== "string" ||
            typeof sb.roundId !== "string" ||
            roundToTask.get(sb.roundId) !== sb.taskId ||
            typeof sb.version !== "number" ||
            !Number.isSafeInteger(sb.version) ||
            sb.version < 1 ||
            typeof sb.path !== "string" ||
            typeof sb.contentHash !== "string" ||
            !HASH_RE.test(sb.contentHash)
          ) {
            throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt cleanup summaryBinding in resource '${suffix}'`);
          }
        }
        resourceCleanupChecks.push({
          resourceId: suffix,
          operationId: parsed.cleaned.operationId,
          planId: parsed.cleaned.planId,
          summaryBindings: parsed.cleaned.summaryBindings as CleanupSummaryBindingRecord[],
        });
        if (parsed.kind === "candidate") {
          cleanedCandidateIds.add(parsed.producerId);
        } else if (parsed.kind === "run") {
          cleanedRunIds.add(parsed.producerId);
        }
      }
      resources.push({
        resourceId: suffix,
        kind: parsed.kind,
        producerId: parsed.producerId,
        path: parsed.path,
        materialized: parsed.materialized,
        rootIdentity: parsed.rootIdentity as InspectedDbData["resources"][number]["rootIdentity"],
      });
    } else if (matchedPrefix === "__pa_internal__:resource_op:") {
      if (parsed.schemaVersion !== 1 || parsed.projectId !== expectedProjectId || parsed.operationId !== suffix) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt resource_op record '${row.key}'`);
      }
    } else if (matchedPrefix === "__pa_internal__:cleanup:pending:") {
      if (parsed.schemaVersion !== 1 || parsed.projectId !== expectedProjectId || parsed.operationId !== suffix) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt cleanup pending record '${row.key}'`);
      }
      throw new WorkspaceBackupError("RESOURCE_BUSY", `active or incomplete space cleanup '${suffix}' blocks backup`);
    } else if (matchedPrefix === "__pa_internal__:cleanup:plan:") {
      if (
        parsed.schemaVersion !== 1 ||
        parsed.projectId !== expectedProjectId ||
        parsed.planId !== suffix ||
        typeof parsed.planHash !== "string" ||
        parsed.planHash !== row.fingerprint ||
        !Array.isArray(parsed.targets)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt cleanup plan record '${row.key}'`);
      }
    } else if (matchedPrefix === "__pa_internal__:cleanup:result:") {
      if (
        !hasExactKeys(parsed, [
          "schemaVersion",
          "operationId",
          "planId",
          "planHash",
          "projectId",
          "status",
          "cleanedResourceIds",
          "remaining",
          "summaryBindings",
          "cost",
          "completedAt",
        ]) ||
        parsed.schemaVersion !== 1 ||
        parsed.projectId !== expectedProjectId ||
        parsed.operationId !== suffix ||
        !ID_RE.test(suffix) ||
        typeof parsed.planId !== "string" ||
        !ID_RE.test(parsed.planId) ||
        typeof parsed.planHash !== "string" ||
        !HASH_RE.test(parsed.planHash) ||
        parsed.status !== "cleaned" ||
        !Array.isArray(parsed.cleanedResourceIds) ||
        parsed.cleanedResourceIds.length === 0 ||
        !Array.isArray(parsed.remaining) ||
        parsed.remaining.length !== 0 ||
        !Array.isArray(parsed.summaryBindings) ||
        parsed.summaryBindings.length === 0 ||
        !isPlainObject(parsed.cost) ||
        !hasExactKeys(parsed.cost, ["logicalDeletedBytes", "allocatedDeletedBytes"]) ||
        typeof parsed.cost.logicalDeletedBytes !== "number" ||
        !Number.isSafeInteger(parsed.cost.logicalDeletedBytes) ||
        parsed.cost.logicalDeletedBytes < 0 ||
        parsed.cost.allocatedDeletedBytes !== null ||
        typeof parsed.completedAt !== "string" ||
        parsed.completedAt.length === 0
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt cleanup result record '${row.key}'`);
      }
      const seenCleanedIds = new Set<string>();
      for (const cid of parsed.cleanedResourceIds) {
        if (typeof cid !== "string" || cid.length === 0 || seenCleanedIds.has(cid)) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt cleanedResourceIds in cleanup result '${suffix}'`);
        }
        seenCleanedIds.add(cid);
      }
      const seenRounds = new Set<string>();
      const validBindings: CleanupSummaryBindingRecord[] = [];
      for (const sb of parsed.summaryBindings) {
        if (
          !isPlainObject(sb) ||
          !hasExactKeys(sb, ["projectId", "taskId", "roundId", "version", "path", "contentHash"]) ||
          sb.projectId !== expectedProjectId ||
          typeof sb.taskId !== "string" ||
          typeof sb.roundId !== "string" ||
          roundToTask.get(sb.roundId) !== sb.taskId ||
          seenRounds.has(sb.roundId) ||
          typeof sb.version !== "number" ||
          !Number.isSafeInteger(sb.version) ||
          sb.version < 1 ||
          sb.path !== `.personal-agent/summaries/${sb.roundId}.md` ||
          typeof sb.contentHash !== "string" ||
          !HASH_RE.test(sb.contentHash)
        ) {
          throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt cleanup summaryBinding in result '${suffix}'`);
        }
        seenRounds.add(sb.roundId);
        validBindings.push({
          projectId: sb.projectId,
          taskId: sb.taskId,
          roundId: sb.roundId,
          version: sb.version,
          path: sb.path,
          contentHash: sb.contentHash,
        });
      }
      const expectedFp = computeCleanupResultFingerprint(parsed, opts?.tracker);
      if (row.fingerprint !== expectedFp) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `cleanup result '${suffix}' fingerprint mismatch`);
      }
      cleanupResultMap.set(suffix, {
        operationId: parsed.operationId,
        planId: parsed.planId,
        planHash: parsed.planHash,
        projectId: parsed.projectId,
        cleanedResourceIds: parsed.cleanedResourceIds as string[],
        summaryBindings: validBindings,
      });
    }
  }

  const verifiedCleanedByOp = new Map<string, Set<string>>();
  for (const chk of resourceCleanupChecks) {
    const resRec = cleanupResultMap.get(chk.operationId);
    if (
      !resRec ||
      resRec.planId !== chk.planId ||
      !resRec.cleanedResourceIds.includes(chk.resourceId) ||
      stableJson(chk.summaryBindings) !== stableJson(resRec.summaryBindings)
    ) {
      throw new WorkspaceBackupError(
        "IDENTITY_MISMATCH",
        `cleaned resource '${chk.resourceId}' disagrees with cleanup result '${chk.operationId}'`,
      );
    }
    let setForOp = verifiedCleanedByOp.get(chk.operationId);
    if (!setForOp) {
      setForOp = new Set<string>();
      verifiedCleanedByOp.set(chk.operationId, setForOp);
    }
    setForOp.add(chk.resourceId);
  }

  for (const [opId, resRec] of cleanupResultMap.entries()) {
    const actualCleaned = verifiedCleanedByOp.get(opId);
    if (!actualCleaned || actualCleaned.size !== resRec.cleanedResourceIds.length) {
      throw new WorkspaceBackupError(
        "IDENTITY_MISMATCH",
        `cleanup result '${opId}' cleanedResourceIds disagree with resource records`,
      );
    }
    for (const cid of resRec.cleanedResourceIds) {
      if (!actualCleaned.has(cid)) {
        throw new WorkspaceBackupError(
          "IDENTITY_MISMATCH",
          `cleanup result '${opId}' references uncleaned or missing resource '${cid}'`,
        );
      }
    }
    for (const sb of resRec.summaryBindings) {
      const curSum = summaryByRound.get(sb.roundId);
      if (!curSum || curSum.taskId !== sb.taskId || curSum.path !== sb.path) {
        throw new WorkspaceBackupError(
          "IDENTITY_MISMATCH",
          `cleanup result '${opId}' references missing or mismatched round summary '${sb.roundId}'`,
        );
      }
      if (sb.version > curSum.version) {
        throw new WorkspaceBackupError(
          "IDENTITY_MISMATCH",
          `cleanup result '${opId}' claims future summary version ${sb.version} > ${curSum.version} for '${sb.roundId}'`,
        );
      }
      if (sb.version === curSum.version) {
        if (sb.contentHash !== curSum.contentHash) {
          throw new WorkspaceBackupError(
            "IDENTITY_MISMATCH",
            `cleanup result '${opId}' summary contentHash mismatch for '${sb.roundId}'`,
          );
        }
        const expectedPrefix = `sc-${sha256Text(`${opId}\0${sb.roundId}`, opts?.tracker).slice(0, 24)}-`;
        if (!curSum.lastOperationId.startsWith(expectedPrefix)) {
          throw new WorkspaceBackupError(
            "IDENTITY_MISMATCH",
            `summary '${sb.roundId}' v${sb.version} lastOperationId does not match cleanup '${opId}'`,
          );
        }
      }
    }
  }

  const attachments = db
    .prepare("SELECT id, message_id, object_sha FROM attachments ORDER BY id")
    .all() as Array<{ id: unknown; message_id: unknown; object_sha: unknown }>;
  const attachmentShas: string[] = [];
  for (const att of attachments) {
    if (typeof att.object_sha !== "string" || !HASH_RE.test(att.object_sha)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupt attachment object_sha for '${String(att.id)}'`);
    }
    attachmentShas.push(att.object_sha);
  }

  const collabTables = db
    .prepare(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (${COLLABORATION_TABLES.map(() => "?").join(", ")}) ORDER BY name`,
    )
    .all(...COLLABORATION_TABLES) as Array<{ name?: string }>;
  if (collabTables.length > 0 && collabTables.length < COLLABORATION_TABLES.length) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "database has incomplete collaboration extension schema");
  }
  const hasCollabTables = collabTables.length === COLLABORATION_TABLES.length;
  let collabConfig: Array<Record<string, unknown>> = [];
  let collabDiscussions: Array<Record<string, unknown>> = [];
  let collabSteps: Array<Record<string, unknown>> = [];
  let collabPlans: Array<Record<string, unknown>> = [];
  let contextSnapshots: Array<Record<string, unknown>> = [];
  let projectKnowledge: Array<Record<string, unknown>> = [];

  let collabRequests: Array<{ key: string; fingerprint: string; result: string }> = [];
  if (hasCollabTables) {
    collabRequests = db
      .prepare("SELECT key, fingerprint, result FROM requests WHERE key LIKE 'collab:%' ORDER BY key")
      .all() as Array<{ key: string; fingerprint: string; result: string }>;
    const messageIdSet = new Set(
      (db.prepare("SELECT id FROM messages").all() as Array<{ id: unknown }>).map((m) => String(m.id)),
    );
    collabConfig = db.prepare("SELECT * FROM collaboration_config ORDER BY project_id ASC").all() as Array<Record<string, unknown>>;
    collabDiscussions = db.prepare("SELECT * FROM collaboration_discussions ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    collabSteps = db.prepare("SELECT * FROM collaboration_steps ORDER BY discussion_id ASC, step_index ASC").all() as Array<Record<string, unknown>>;
    collabPlans = db.prepare("SELECT * FROM collaboration_plans ORDER BY plan_id ASC, version ASC").all() as Array<Record<string, unknown>>;
    contextSnapshots = db.prepare("SELECT * FROM context_snapshots ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    projectKnowledge = db.prepare("SELECT * FROM project_knowledge ORDER BY id ASC").all() as Array<Record<string, unknown>>;

    for (const cfg of collabConfig) {
      if (cfg.project_id !== expectedProjectId) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "collaboration_config project_id mismatch");
      }
      const chosen = [cfg.implementation_role_id, cfg.review_role_id, cfg.discussion_role_id]
        .filter((r): r is string => typeof r === "string" && r.length > 0);
      if (new Set(chosen).size !== chosen.length || chosen.some((r) => !roleIds.has(r))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "collaboration_config references invalid or duplicate roles");
      }
    }

    const discById = new Map<string, Record<string, unknown>>();
    for (const d of collabDiscussions) {
      const did = String(d.id ?? "");
      if (
        !did ||
        d.project_id !== expectedProjectId ||
        !taskIds.has(String(d.task_id)) ||
        roundToTask.get(String(d.round_id)) !== String(d.task_id) ||
        !messageIdSet.has(String(d.trigger_message_id))
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `discussion '${did}' integrity check failed`);
      }
      if (d.state === "running") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `active running discussion '${did}' blocks backup`);
      }
      const maxTurns = Number(d.max_turns);
      const reservedTurns = Number(d.reserved_turns);
      const completedTurns = Number(d.completed_turns);
      if (
        !Number.isInteger(maxTurns) ||
        maxTurns < MIN_DISCUSSION_TURNS ||
        maxTurns > MAX_DISCUSSION_TURNS ||
        reservedTurns < 0 ||
        reservedTurns > maxTurns ||
        completedTurns < 0 ||
        completedTurns > reservedTurns
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `discussion '${did}' budget bounds invalid`);
      }
      discById.set(did, d);
    }

    const snapById = new Map<string, Record<string, unknown>>();
    for (const snap of contextSnapshots) {
      const sid = String(snap.id ?? "");
      if (
        !sid ||
        snap.project_id !== expectedProjectId ||
        !roleIds.has(String(snap.role_id)) ||
        !taskIds.has(String(snap.task_id)) ||
        roundToTask.get(String(snap.round_id)) !== String(snap.task_id)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `context_snapshot '${sid}' integrity check failed`);
      }
      const text = String(snap.text ?? "");
      const bytes = Number(snap.bytes);
      if (bytes !== Buffer.byteLength(text, "utf8") || bytes > MAX_CONTEXT_UTF8_BYTES) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `context_snapshot '${sid}' byte bound mismatch`);
      }
      snapById.set(sid, snap);
    }

    for (const step of collabSteps) {
      const stepId = String(step.id ?? "");
      if (
        !stepId ||
        step.project_id !== expectedProjectId ||
        !discById.has(String(step.discussion_id)) ||
        !roleIds.has(String(step.role_id)) ||
        step.purpose !== "planning"
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `collaboration_step '${stepId}' integrity check failed`);
      }
      if (step.state === "running") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `active discussion step '${stepId}' blocks backup`);
      }
      if (step.agent_request_id !== null && !agentReqById.has(String(step.agent_request_id))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `collaboration_step '${stepId}' missing agent_request`);
      }
      if (step.session_id !== null && !agentSessionById.has(String(step.session_id))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `collaboration_step '${stepId}' missing agent_session`);
      }
      if (step.context_snapshot_id !== null && !snapById.has(String(step.context_snapshot_id))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `collaboration_step '${stepId}' missing context_snapshot`);
      }
      if (step.result_message_id !== null && !messageIdSet.has(String(step.result_message_id))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `collaboration_step '${stepId}' missing result_message`);
      }
    }

    for (const plan of collabPlans) {
      const pid = String(plan.plan_id ?? "");
      const pver = Number(plan.version);
      if (
        !pid ||
        plan.project_id !== expectedProjectId ||
        !taskIds.has(String(plan.task_id)) ||
        roundToTask.get(String(plan.round_id)) !== String(plan.task_id)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `plan '${pid}:v${pver}' integrity check failed`);
      }
      if (plan.state === "review_pending") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `pending plan review '${pid}:v${pver}' blocks backup`);
      }
      const expectedFp = computePlanFingerprint({
        planId: pid,
        version: pver,
        taskId: String(plan.task_id),
        roundId: String(plan.round_id),
        candidateId: String(plan.candidate_id),
        title: String(plan.title),
        body: String(plan.body),
        paths: strictParseJson(String(plan.paths_json), `plan[${pid}].paths`) as string[],
        inputs: strictParseJson(String(plan.inputs_json), `plan[${pid}].inputs`) as string[],
        acceptance: strictParseJson(String(plan.acceptance_json), `plan[${pid}].acceptance`) as string[],
        budget: strictParseJson(String(plan.budget_json), `plan[${pid}].budget`) as PlanBudget,
        visibility: strictParseJson(String(plan.visibility_json), `plan[${pid}].visibility`) as string[],
      });
      if (plan.fingerprint !== expectedFp) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `plan '${pid}:v${pver}' fingerprint mismatch`);
      }
      if (plan.review_result_message_id !== null && !messageIdSet.has(String(plan.review_result_message_id))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `plan '${pid}:v${pver}' missing review result message`);
      }
    }

    for (const kn of projectKnowledge) {
      const kid = String(kn.id ?? "");
      if (!kid || kn.project_id !== expectedProjectId || typeof kn.text !== "string" || kn.text.length === 0) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `project_knowledge '${kid}' integrity check failed`);
      }
    }
  }

  const hasDevRoundsTable = Boolean(
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'development_rounds'").get(),
  );
  let developmentRounds: Array<Record<string, unknown>> = [];
  if (hasDevRoundsTable) {
    developmentRounds = db.prepare("SELECT * FROM development_rounds ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    for (const dr of developmentRounds) {
      const drId = String(dr.id ?? "");
      if (
        !drId ||
        dr.project_id !== expectedProjectId ||
        !taskIds.has(String(dr.task_id)) ||
        roundToTask.get(String(dr.round_id)) !== String(dr.task_id)
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `development_round '${drId}' integrity check failed`);
      }
      const drState = String(dr.state ?? "");
      if (drState === "running" || drState === "verifying" || drState === "applying") {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `active development_round '${drId}' in state '${drState}' blocks backup`);
      }
    }
  }

  // Excludes chat messages, attachments, and ordinary message request caches so post-snapshot chat appends remain allowed (BK02).
  const nonMessageCanonical = stableJson({
    workspace: wsRows,
    roles,
    tasks,
    rounds,
    runs,
    ...(hasQueueTables ? { queueJobs, queueAttempts } : {}),
    ...(hasAgentTables ? { agentRequests, agentSessions, agentAttempts, agentApprovals } : {}),
    ...(hasCollabTables ? { collabConfig, collabDiscussions, collabSteps, collabPlans, contextSnapshots, projectKnowledge, collabRequests } : {}),
    ...(hasDevRoundsTable && developmentRounds.length > 0 ? { developmentRounds } : {}),
    internalRequests: internalReqRows,
  });
  const nonMessageStateHash = opts?.skipHash ? "" : sha256Text(nonMessageCanonical, opts?.tracker);

  return {
    projectName: String(wsRows[0].name),
    nonMessageCanonical,
    nonMessageStateHash,
    attachmentShas,
    summaries,
    cleanupResults: Array.from(cleanupResultMap.values()),
    candidates,
    resources,
    cleanedCandidateIds,
    cleanedRunIds,
    runs: parsedRuns,
    queueRunBindings,
  };
}

interface CollectedTree {
  files: Map<string, CapturedPayloadSource>;
  directories: Set<string>;
  scannedFiles: number;
  hashedBytes: number;
  tracker?: CostTracker;
}

function addCapturedFile(
  tree: CollectedTree,
  relPath: string,
  absPath: string,
  statSize: bigint,
): Buffer {
  if (statSize > BigInt(MAX_SINGLE_PAYLOAD_BYTES)) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", `file '${relPath}' exceeds 16 MiB limit`);
  }
  const existing = tree.files.get(relPath);
  if (existing) {
    tree.scannedFiles += 1;
    return readBoundedFile(absPath, MAX_SINGLE_PAYLOAD_BYTES, relPath, "IDENTITY_MISMATCH", tree.tracker);
  }
  if (tree.files.size >= MAX_LOGICAL_FILES) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", `logical file count exceeds ${MAX_LOGICAL_FILES}`);
  }
  const bytes = readBoundedFile(absPath, MAX_SINGLE_PAYLOAD_BYTES, relPath, "IDENTITY_MISMATCH", tree.tracker);
  tree.scannedFiles += 1;
  const digest = sha256Bytes(bytes, tree.tracker);
  tree.hashedBytes += bytes.length;
  tree.files.set(relPath, {
    path: relPath,
    bytes: bytes.length,
    sha256: digest,
    blob: `objects/${digest}`,
    sourceAbs: absPath,
  });
  const segments = relPath.split("/");
  for (let i = 1; i < segments.length; i += 1) {
    const dirRel = segments.slice(0, i).join("/");
    if (!tree.directories.has(dirRel)) {
      if (tree.directories.size >= MAX_DIRECTORIES) {
        throw new WorkspaceBackupError("LIMIT_EXCEEDED", `directory count exceeds ${MAX_DIRECTORIES}`);
      }
      tree.directories.add(dirRel);
    }
  }
  return bytes;
}

function walkDirectoryRecursive(
  tree: CollectedTree,
  rootReal: string,
  relDir: string,
  absDir: string,
  checkForbiddenSegments: boolean,
): void {
  if (!tree.directories.has(relDir)) {
    if (tree.directories.size >= MAX_DIRECTORIES) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", `directory count exceeds ${MAX_DIRECTORIES}`);
    }
    tree.directories.add(relDir);
  }
  const dirEntries = fs.readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (dirEntries.length > MAX_LOGICAL_FILES + MAX_DIRECTORIES) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", `directory '${relDir}' has too many entries`);
  }
  for (const name of dirEntries) {
    const childRel = `${relDir}/${name}`;
    assertSafeRelativeSegment(name, childRel, checkForbiddenSegments);
    const inspected = inspectChildInsideRoot(rootReal, childRel, "IDENTITY_MISMATCH");
    if (inspected.stat.isDirectory()) {
      walkDirectoryRecursive(tree, rootReal, childRel, inspected.absPath, checkForbiddenSegments);
    } else {
      addCapturedFile(tree, childRel, inspected.absPath, inspected.stat.size);
    }
  }
}

function collectSelectedAndReferencedPayloads(
  sourceReal: string,
  projectId: string,
  dbData: InspectedDbData,
  normalizedIncludes: string[],
  tracker?: CostTracker,
): {
  files: CapturedPayloadSource[];
  directories: string[];
  counts: BackupCounts;
  scannedFiles: number;
  hashedBytes: number;
} {
  const tree: CollectedTree = {
    files: new Map(),
    directories: new Set(),
    scannedFiles: 0,
    hashedBytes: 0,
    tracker,
  };

  // 1. Attachments: direct lookup by SHA (never readdir .personal-agent/objects)
  const seenObjectShas = new Set<string>();
  for (const sha of dbData.attachmentShas) {
    if (seenObjectShas.has(sha)) continue;
    seenObjectShas.add(sha);
    const relPath = `.personal-agent/objects/${sha}`;
    const inspected = inspectChildInsideRoot(sourceReal, relPath, "IDENTITY_MISMATCH");
    if (!inspected.stat.isFile()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `attachment object '${relPath}' is not a file`);
    }
    addCapturedFile(tree, relPath, inspected.absPath, inspected.stat.size);
    const captured = tree.files.get(relPath)!;
    if (captured.sha256 !== sha) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `attachment object '${relPath}' content hash mismatch`);
    }
  }

  // 2. Current round summaries: unique MD + semantic locator binding
  for (const sum of dbData.summaries) {
    const inspected = inspectChildInsideRoot(sourceReal, sum.path, "IDENTITY_MISMATCH");
    if (!inspected.stat.isFile()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary file '${sum.path}' is not a file`);
    }
    if (inspected.stat.size > BigInt(MAX_MARKDOWN_BYTES)) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", `summary file '${sum.path}' exceeds ${MAX_MARKDOWN_BYTES} bytes`);
    }
    const bytes = addCapturedFile(tree, sum.path, inspected.absPath, inspected.stat.size);
    const captured = tree.files.get(sum.path)!;
    if (captured.sha256 !== sum.contentHash) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary file '${sum.path}' hash mismatch`);
    }
    const parsedMd = parseSummaryMarkdownMetadata(bytes.toString("utf8"), {
      projectId,
      taskId: sum.taskId,
      roundId: sum.roundId,
      version: sum.version,
      result: sum.result,
    });
    verifySummaryCleanupMarkdownBinding(sum, parsedMd.changes, dbData.cleanupResults);
  }

  // 3. Ready candidates: verify metadata.json & baseline.json hashes and walk source edits (skip legally space-cleaned)
  for (const cand of dbData.candidates) {
    const candRoot = `.personal-agent/workspaces/${cand.candidateId}`;
    if (dbData.cleanedCandidateIds.has(cand.candidateId)) {
      assertNotExistsSafe(
        join(sourceReal, ".personal-agent", "workspaces", cand.candidateId),
        `cleaned candidate '${cand.candidateId}'`,
      );
      continue;
    }
    const candInspected = inspectChildInsideRoot(sourceReal, candRoot, "IDENTITY_MISMATCH");
    if (!candInspected.stat.isDirectory()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' directory is missing`);
    }
    const metaRel = `${candRoot}/metadata.json`;
    const metaInsp = inspectChildInsideRoot(sourceReal, metaRel, "IDENTITY_MISMATCH");
    const metaBytes = addCapturedFile(tree, metaRel, metaInsp.absPath, metaInsp.stat.size);
    if (tree.files.get(metaRel)!.sha256 !== cand.metadataSha256) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' metadata hash mismatch`);
    }
    const metaParsed = strictParseJson(metaBytes.toString("utf8"), metaRel);
    if (
      !isPlainObject(metaParsed) ||
      metaParsed.projectId !== projectId ||
      metaParsed.candidateId !== cand.candidateId ||
      metaParsed.taskId !== cand.taskId ||
      metaParsed.roundId !== cand.roundId ||
      metaParsed.operationId !== cand.operationId ||
      metaParsed.requestFingerprint !== cand.requestFingerprint ||
      metaParsed.state !== "ready"
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' metadata disagrees with DB`);
    }

    const baseRel = `${candRoot}/baseline.json`;
    const baseInsp = inspectChildInsideRoot(sourceReal, baseRel, "IDENTITY_MISMATCH");
    addCapturedFile(tree, baseRel, baseInsp.absPath, baseInsp.stat.size);
    if (tree.files.get(baseRel)!.sha256 !== cand.baselineSha256) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' baseline hash mismatch`);
    }

    const srcRel = `${candRoot}/source`;
    const srcInsp = inspectChildInsideRoot(sourceReal, srcRel, "IDENTITY_MISMATCH");
    if (!srcInsp.stat.isDirectory()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' source directory missing`);
    }
    walkDirectoryRecursive(tree, sourceReal, candRoot, candInspected.absPath, false);
  }

  // 4. All tracked resources (materialized + unmaterialized consistency)
  for (const res of dbData.resources) {
    const segs = res.path.split("/");
    for (const s of segs) {
      assertSafeRelativeSegment(s, res.path, false);
    }
    if (!res.materialized) {
      assertNotExistsSafe(join(sourceReal, ...segs), `unmaterialized resource '${res.path}'`);
      continue;
    }
    const insp = inspectChildInsideRoot(sourceReal, res.path, "IDENTITY_MISMATCH");
    if (!res.rootIdentity) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `materialized resource '${res.resourceId}' missing rootIdentity`);
    }
    const actualKind = insp.stat.isDirectory() ? "directory" : insp.stat.isFile() ? "file" : "other";
    if (
      actualKind !== res.rootIdentity.kind ||
      String(insp.stat.dev) !== res.rootIdentity.dev ||
      String(insp.stat.ino) !== res.rootIdentity.ino ||
      String(insp.stat.birthtimeNs) !== res.rootIdentity.birthtimeNs
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `materialized resource '${res.resourceId}' rootIdentity mismatch`);
    }
    if (insp.stat.isDirectory()) {
      walkDirectoryRecursive(tree, sourceReal, res.path, insp.absPath, false);
    } else {
      addCapturedFile(tree, res.path, insp.absPath, insp.stat.size);
    }
  }

  // 5. Explicit includeProjectPaths
  for (const incPath of normalizedIncludes) {
    const insp = inspectChildInsideRoot(sourceReal, incPath, "NOT_FOUND");
    if (insp.stat.isDirectory()) {
      walkDirectoryRecursive(tree, sourceReal, incPath, insp.absPath, true);
    } else {
      addCapturedFile(tree, incPath, insp.absPath, insp.stat.size);
    }
  }

  for (const runId of dbData.cleanedRunIds) {
    assertNotExistsSafe(
      join(sourceReal, ".personal-agent", "runs", runId),
      `cleaned run '${runId}'`,
    );
  }

  // Verify terminal non-unknown Run required artifacts were captured intact (S03A-F01)
  verifyRunRequiredReferences(
    dbData.runs,
    (rel) => tree.files.get(rel),
    dbData.cleanedRunIds,
    dbData.queueRunBindings,
    (rel) => {
      const entry = tree.files.get(rel);
      return entry ? fs.readFileSync(entry.sourceAbs) : undefined;
    },
  );

  const files = Array.from(tree.files.values()).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const directories = Array.from(tree.directories).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const uniqueBlobSizes = new Map<string, number>();
  for (const f of files) {
    if (!uniqueBlobSizes.has(f.sha256)) {
      uniqueBlobSizes.set(f.sha256, f.bytes);
    }
  }
  let payloadBytes = 0;
  for (const sz of uniqueBlobSizes.values()) {
    payloadBytes += sz;
    if (payloadBytes > MAX_TOTAL_PAYLOAD_BYTES) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", `total unique payload exceeds ${MAX_TOTAL_PAYLOAD_BYTES} bytes`);
    }
  }

  return {
    files,
    directories,
    counts: {
      logicalFiles: files.length,
      uniqueBlobs: uniqueBlobSizes.size,
      payloadBytes,
    },
    scannedFiles: tree.scannedFiles,
    hashedBytes: tree.hashedBytes,
  };
}

/**
 * Verifies post-manifest live workspace files and directories byte-for-byte against
 * already-verified stage blobs with zero additional content hashes.
 */
function verifyLiveTreeByteEquivalence(
  sourceReal: string,
  snapshotDbData: InspectedDbData,
  normalizedIncludes: string[],
  expectedFiles: BackupFileEntry[],
  expectedDirectories: string[],
  blobBytesByDigest: Map<string, Buffer>,
  tracker?: CostTracker,
): void {
  const expectedFileMap = new Map<string, BackupFileEntry>();
  for (const f of expectedFiles) {
    expectedFileMap.set(f.path, f);
  }
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();

  const checkFile = (relPath: string, absPath: string, statSize: bigint, expectedDigest?: string): void => {
    if (statSize > BigInt(MAX_SINGLE_PAYLOAD_BYTES)) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", `file '${relPath}' exceeds 16 MiB limit`);
    }
    const expected = expectedFileMap.get(relPath);
    if (!expected || (expectedDigest !== undefined && expected.sha256 !== expectedDigest)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `source file '${relPath}' changed or added after manifest`);
    }
    const bytes = readBoundedFile(absPath, MAX_SINGLE_PAYLOAD_BYTES, relPath, "IDENTITY_MISMATCH", tracker);
    const expectedBlob = blobBytesByDigest.get(expected.sha256);
    if (!expectedBlob || !bytes.equals(expectedBlob)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `source file '${relPath}' content changed after manifest`);
    }
    seenFiles.add(relPath);
    const segments = relPath.split("/");
    for (let i = 1; i < segments.length; i += 1) {
      seenDirs.add(segments.slice(0, i).join("/"));
    }
  };

  const walkDir = (relDir: string, absDir: string, checkForbiddenSegments: boolean): void => {
    seenDirs.add(relDir);
    const dirEntries = fs.readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of dirEntries) {
      const childRel = `${relDir}/${name}`;
      assertSafeRelativeSegment(name, childRel, checkForbiddenSegments);
      const inspected = inspectChildInsideRoot(sourceReal, childRel, "IDENTITY_MISMATCH");
      if (inspected.stat.isDirectory()) {
        walkDir(childRel, inspected.absPath, checkForbiddenSegments);
      } else {
        checkFile(childRel, inspected.absPath, inspected.stat.size);
      }
    }
  };

  for (const sha of snapshotDbData.attachmentShas) {
    const relPath = `.personal-agent/objects/${sha}`;
    const insp = inspectChildInsideRoot(sourceReal, relPath, "IDENTITY_MISMATCH");
    if (!insp.stat.isFile()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `attachment object '${relPath}' is not a file`);
    }
    checkFile(relPath, insp.absPath, insp.stat.size, sha);
  }
  for (const sum of snapshotDbData.summaries) {
    const insp = inspectChildInsideRoot(sourceReal, sum.path, "IDENTITY_MISMATCH");
    if (!insp.stat.isFile()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary file '${sum.path}' is not a file`);
    }
    checkFile(sum.path, insp.absPath, insp.stat.size, sum.contentHash);
  }
  for (const cand of snapshotDbData.candidates) {
    const candRoot = `.personal-agent/workspaces/${cand.candidateId}`;
    if (snapshotDbData.cleanedCandidateIds.has(cand.candidateId)) {
      assertNotExistsSafe(
        join(sourceReal, ".personal-agent", "workspaces", cand.candidateId),
        `cleaned candidate '${cand.candidateId}'`,
      );
      continue;
    }
    const candInsp = inspectChildInsideRoot(sourceReal, candRoot, "IDENTITY_MISMATCH");
    if (!candInsp.stat.isDirectory()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' directory is missing`);
    }
    const metaInsp = inspectChildInsideRoot(sourceReal, `${candRoot}/metadata.json`, "IDENTITY_MISMATCH");
    checkFile(`${candRoot}/metadata.json`, metaInsp.absPath, metaInsp.stat.size, cand.metadataSha256);
    const baseInsp = inspectChildInsideRoot(sourceReal, `${candRoot}/baseline.json`, "IDENTITY_MISMATCH");
    checkFile(`${candRoot}/baseline.json`, baseInsp.absPath, baseInsp.stat.size, cand.baselineSha256);
    const srcInsp = inspectChildInsideRoot(sourceReal, `${candRoot}/source`, "IDENTITY_MISMATCH");
    if (!srcInsp.stat.isDirectory()) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' source directory missing`);
    }
    walkDir(candRoot, candInsp.absPath, false);
  }
  for (const res of snapshotDbData.resources) {
    const segs = res.path.split("/");
    for (const s of segs) assertSafeRelativeSegment(s, res.path, false);
    if (!res.materialized) {
      assertNotExistsSafe(join(sourceReal, ...segs), `unmaterialized resource '${res.path}'`);
      continue;
    }
    const insp = inspectChildInsideRoot(sourceReal, res.path, "IDENTITY_MISMATCH");
    if (!res.rootIdentity) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `materialized resource '${res.resourceId}' missing rootIdentity`);
    }
    const actualKind = insp.stat.isDirectory() ? "directory" : insp.stat.isFile() ? "file" : "other";
    if (
      actualKind !== res.rootIdentity.kind ||
      String(insp.stat.dev) !== res.rootIdentity.dev ||
      String(insp.stat.ino) !== res.rootIdentity.ino ||
      String(insp.stat.birthtimeNs) !== res.rootIdentity.birthtimeNs
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `materialized resource '${res.resourceId}' rootIdentity mismatch`);
    }
    if (insp.stat.isDirectory()) {
      walkDir(res.path, insp.absPath, false);
    } else {
      checkFile(res.path, insp.absPath, insp.stat.size);
    }
  }
  for (const incPath of normalizedIncludes) {
    const insp = inspectChildInsideRoot(sourceReal, incPath, "IDENTITY_MISMATCH");
    if (insp.stat.isDirectory()) {
      walkDir(incPath, insp.absPath, true);
    } else {
      checkFile(incPath, insp.absPath, insp.stat.size);
    }
  }

  if (seenFiles.size !== expectedFiles.length) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source workspace file set changed after manifest");
  }
  const actualDirs = Array.from(seenDirs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (actualDirs.length !== expectedDirectories.length || actualDirs.some((d, i) => d !== expectedDirectories[i])) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source workspace directory set changed after manifest");
  }
}

function computeSourceStateHash(
  sourceIdentity: SourceIdentity,
  metadataSha256: string,
  nonMessageStateHash: string,
  files: Array<{ path: string; bytes: number; sha256: string }>,
  directories: string[],
  tracker?: CostTracker,
): string {
  return sha256Text(
    stableJson({
      sourceIdentity,
      metadataSha256,
      nonMessageStateHash,
      files: files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
      directories,
    }),
    tracker,
  );
}

function computeBackupId(projectId: string, operationId: string, tracker?: CostTracker): string {
  return sha256Bytes(Buffer.from(`${projectId}\0${operationId}`, "utf8"), tracker);
}

function computeRequestFingerprint(
  projectId: string,
  operationId: string,
  destinationRoot: string,
  normalizedIncludes: string[],
  tracker?: CostTracker,
): string {
  return sha256Text(
    stableJson({
      formatVersion: 1,
      projectId,
      operationId,
      destinationRoot,
      includeProjectPaths: normalizedIncludes,
    }),
    tracker,
  );
}

function isSourceIdentity(value: unknown): value is SourceIdentity {
  return (
    isPlainObject(value) &&
    typeof value.dev === "string" &&
    value.dev.length > 0 &&
    typeof value.ino === "string" &&
    value.ino.length > 0 &&
    typeof value.birthtimeNs === "string" &&
    value.birthtimeNs.length > 0
  );
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function isPendingOwnerAlive(pending: PendingBackupRecord): boolean {
  if (pending.ownerPid === process.pid) {
    return activeInProcessOwners.has(pending.ownerToken);
  }
  return isPidAlive(pending.ownerPid);
}

function parsePendingFile(pendingPath: string, tracker?: CostTracker): PendingBackupRecord {
  const bytes = readBoundedFile(pendingPath, MAX_MANIFEST_OR_PENDING_BYTES, "backup pending file");
  const raw = strictParseJson(bytes.toString("utf8"), "backup pending file");
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || raw.formatVersion !== 1) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "corrupt pending backup schema");
  }
  if (
    raw.stage !== "pending_claimed" &&
    raw.stage !== "db_snapshot" &&
    raw.stage !== "payload_copied" &&
    raw.stage !== "manifest_written" &&
    raw.stage !== "published"
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `unknown pending stage '${String(raw.stage)}'`);
  }
  if (
    typeof raw.backupId !== "string" ||
    !HASH_RE.test(raw.backupId) ||
    typeof raw.projectId !== "string" ||
    !ID_RE.test(raw.projectId) ||
    typeof raw.operationId !== "string" ||
    !ID_RE.test(raw.operationId) ||
    raw.backupId !== computeBackupId(raw.projectId, raw.operationId, tracker) ||
    typeof raw.requestFingerprint !== "string" ||
    !HASH_RE.test(raw.requestFingerprint) ||
    !Array.isArray(raw.includeProjectPaths) ||
    typeof raw.sourceRoot !== "string" ||
    typeof raw.destinationRoot !== "string" ||
    !isSourceIdentity(raw.sourceIdentity) ||
    !isSourceIdentity(raw.destinationIdentity) ||
    typeof raw.ownerPid !== "number" ||
    !Number.isSafeInteger(raw.ownerPid) ||
    raw.ownerPid <= 0 ||
    typeof raw.ownerToken !== "string" ||
    raw.ownerToken.length === 0 ||
    typeof raw.createdAt !== "string" ||
    typeof raw.updatedAt !== "string" ||
    !Array.isArray(raw.files) ||
    !Array.isArray(raw.directories) ||
    !isPlainObject(raw.cost)
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "corrupt pending backup fields");
  }
  if (raw.stage === "pending_claimed") {
    if (raw.stageIdentity !== null) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending_claimed must bind stageIdentity as null");
    }
  } else if (!isSourceIdentity(raw.stageIdentity)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup missing required stageIdentity");
  }
  const normalizedInc = normalizeIncludePaths(raw.includeProjectPaths);
  if (
    raw.includeProjectPaths.length !== normalizedInc.length ||
    raw.includeProjectPaths.some((p, i) => p !== normalizedInc[i])
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending includeProjectPaths not canonical");
  }
  const expectedFp = computeRequestFingerprint(
    raw.projectId,
    raw.operationId,
    raw.destinationRoot,
    normalizedInc,
    tracker,
  );
  if (expectedFp !== raw.requestFingerprint) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending requestFingerprint mismatch");
  }
  if (raw.stage === "pending_claimed") {
    if (
      raw.snapshotNonMessageHash !== null ||
      raw.sourceStateHash !== null ||
      raw.database !== null ||
      raw.metadata !== null ||
      raw.counts !== null ||
      raw.manifestHash !== null ||
      raw.files.length !== 0 ||
      raw.directories.length !== 0
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "corrupt pending_claimed payload fields");
    }
  } else {
    if (
      typeof raw.snapshotNonMessageHash !== "string" ||
      !HASH_RE.test(raw.snapshotNonMessageHash) ||
      typeof raw.sourceStateHash !== "string" ||
      !HASH_RE.test(raw.sourceStateHash) ||
      !isPlainObject(raw.database) ||
      raw.database.path !== "state.sqlite" ||
      typeof raw.database.bytes !== "number" ||
      !Number.isSafeInteger(raw.database.bytes) ||
      raw.database.bytes < 0 ||
      typeof raw.database.sha256 !== "string" ||
      !HASH_RE.test(raw.database.sha256) ||
      raw.database.userVersion !== 2 ||
      !isPlainObject(raw.metadata) ||
      raw.metadata.path !== "metadata.json" ||
      typeof raw.metadata.bytes !== "number" ||
      !Number.isSafeInteger(raw.metadata.bytes) ||
      raw.metadata.bytes < 0 ||
      typeof raw.metadata.sha256 !== "string" ||
      !HASH_RE.test(raw.metadata.sha256) ||
      !isPlainObject(raw.counts)
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "corrupt snapshot bindings in pending backup");
    }
    if (raw.stage === "manifest_written" || raw.stage === "published") {
      if (typeof raw.manifestHash !== "string" || !HASH_RE.test(raw.manifestHash)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending missing required manifestHash");
      }
    } else if (raw.manifestHash !== null) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "unexpected manifestHash in pre-manifest pending stage");
    }
    const pendingFiles: BackupFileEntry[] = [];
    const blobSizes = new Map<string, number>();
    for (const f of raw.files) {
      if (
        !isPlainObject(f) ||
        typeof f.path !== "string" ||
        typeof f.bytes !== "number" ||
        !Number.isSafeInteger(f.bytes) ||
        f.bytes < 0 ||
        typeof f.sha256 !== "string" ||
        !HASH_RE.test(f.sha256) ||
        f.blob !== `objects/${f.sha256}`
      ) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending contains invalid file entry");
      }
      pendingFiles.push({ path: f.path, bytes: f.bytes, sha256: f.sha256, blob: f.blob });
      blobSizes.set(f.sha256, f.bytes);
    }
    for (const d of raw.directories) {
      if (typeof d !== "string") {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending contains invalid directory entry");
      }
    }
    const expectedPayloadBytes = Array.from(blobSizes.values()).reduce((sum, n) => sum + n, 0);
    if (
      raw.counts.logicalFiles !== pendingFiles.length ||
      raw.counts.uniqueBlobs !== blobSizes.size ||
      raw.counts.payloadBytes !== expectedPayloadBytes
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending counts disagree with pending files");
    }
    const expectedSrcState = computeSourceStateHash(
      raw.sourceIdentity as SourceIdentity,
      raw.metadata.sha256,
      raw.snapshotNonMessageHash,
      pendingFiles,
      raw.directories as string[],
      tracker,
    );
    if (expectedSrcState !== raw.sourceStateHash) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending sourceStateHash disagrees with bound snapshot state");
    }
  }
  return raw as unknown as PendingBackupRecord;
}

function assertPendingMatchesExpected(raw: unknown, expected: PendingBackupRecord): void {
  if (!isPlainObject(raw)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup must be a JSON object");
  }
  if (raw.schemaVersion !== 1 || raw.formatVersion !== 1) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup schemaVersion or formatVersion mismatch");
  }
  if (raw.ownerToken !== expected.ownerToken || raw.ownerPid !== expected.ownerPid) {
    throw new WorkspaceBackupError("RESOURCE_BUSY", "pending backup ownership changed concurrently");
  }
  if (
    raw.stage !== expected.stage ||
    raw.backupId !== expected.backupId ||
    raw.projectId !== expected.projectId ||
    raw.operationId !== expected.operationId ||
    raw.requestFingerprint !== expected.requestFingerprint ||
    raw.sourceRoot !== expected.sourceRoot ||
    raw.destinationRoot !== expected.destinationRoot ||
    !isSourceIdentity(raw.sourceIdentity) ||
    !sourceIdentitiesEqual(raw.sourceIdentity, expected.sourceIdentity) ||
    !isSourceIdentity(raw.destinationIdentity) ||
    !sourceIdentitiesEqual(raw.destinationIdentity, expected.destinationIdentity) ||
    (expected.stageIdentity === null
      ? raw.stageIdentity !== null
      : !isSourceIdentity(raw.stageIdentity) || !sourceIdentitiesEqual(raw.stageIdentity, expected.stageIdentity)) ||
    raw.createdAt !== expected.createdAt ||
    !Array.isArray(raw.includeProjectPaths) ||
    raw.includeProjectPaths.length !== expected.includeProjectPaths.length ||
    raw.includeProjectPaths.some((p, i) => p !== expected.includeProjectPaths[i]) ||
    raw.snapshotNonMessageHash !== expected.snapshotNonMessageHash ||
    raw.sourceStateHash !== expected.sourceStateHash ||
    raw.manifestHash !== expected.manifestHash ||
    stableJson(raw.database) !== stableJson(expected.database) ||
    stableJson(raw.metadata) !== stableJson(expected.metadata) ||
    stableJson(raw.files) !== stableJson(expected.files) ||
    stableJson(raw.directories) !== stableJson(expected.directories) ||
    stableJson(raw.counts) !== stableJson(expected.counts) ||
    !isPlainObject(raw.cost) ||
    typeof raw.cost.copiedBytes !== "number" ||
    !Number.isFinite(raw.cost.copiedBytes) ||
    typeof raw.cost.hashedBytes !== "number" ||
    !Number.isFinite(raw.cost.hashedBytes) ||
    typeof raw.cost.scannedFiles !== "number" ||
    !Number.isFinite(raw.cost.scannedFiles)
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup semantic bindings modified concurrently");
  }
}

function buildManifest(params: {
  backupId: string;
  projectId: string;
  operationId: string;
  requestFingerprint: string;
  sourceRoot: string;
  originalDestinationRoot: string;
  sourceIdentity: SourceIdentity;
  createdAt: string;
  includeProjectPaths: string[];
  sourceStateHash: string;
  database: PendingBackupRecord["database"] & object;
  metadata: PendingBackupRecord["metadata"] & object;
  files: BackupFileEntry[];
  directories: string[];
  counts: BackupCounts;
  cost: { copiedBytes: number; hashedBytes: number; scannedFiles: number; elapsedMs: number };
}): BackupManifest {
  return {
    formatVersion: 1,
    status: "complete",
    backupId: params.backupId,
    projectId: params.projectId,
    operationId: params.operationId,
    requestFingerprint: params.requestFingerprint,
    sourceRoot: params.sourceRoot,
    originalDestinationRoot: params.originalDestinationRoot,
    sourceIdentity: params.sourceIdentity,
    createdAt: params.createdAt,
    includeProjectPaths: params.includeProjectPaths,
    coverage: "selected-current-state",
    sourceStateHash: params.sourceStateHash,
    database: params.database,
    metadata: params.metadata,
    files: params.files,
    directories: params.directories,
    counts: params.counts,
    excluded: [...FIXED_EXCLUDED],
    cost: {
      copiedBytes: params.cost.copiedBytes,
      hashedBytes: params.cost.hashedBytes,
      scannedFiles: params.cost.scannedFiles,
      elapsedMs: params.cost.elapsedMs,
      historicalScans: 0,
      wholeObjectStoreScans: 0,
      scope: "manifest-sealing-invocation",
      elapsedMsScope: "invocation-entry-to-manifest-seal",
    },
  };
}

function assertStageNoSymlink(stagePath: string): void {
  const st = fs.lstatSync(stagePath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "backup stage directory is invalid or a link");
  }
}

async function snapshotDatabaseToStage(
  sourceDb: DatabaseSync,
  stageDbAbs: string,
  expectedProjectId: string,
  expectedMetaName: string,
  tracker?: CostTracker,
): Promise<{
  bytes: number;
  sha256: string;
  dbData: InspectedDbData;
}> {
  await sqliteBackup(sourceDb, stageDbAbs);
  const stageDb = new DatabaseSync(stageDbAbs);
  try {
    stageDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    stageDb.exec("PRAGMA journal_mode = DELETE");
  } finally {
    stageDb.close();
  }

  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const extra = `${stageDbAbs}${suffix}`;
    try {
      fs.lstatSync(extra);
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `unexpected SQLite sidecar '${suffix}' after snapshot`);
    } catch (error) {
      if (error instanceof WorkspaceBackupError) throw error;
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        throw new WorkspaceBackupError("PATH_UNSAFE", `failed inspecting SQLite sidecar '${suffix}'`);
      }
    }
  }

  const dbBytes = readBoundedFile(stageDbAbs, MAX_DATABASE_BYTES, "staged state.sqlite", "IDENTITY_MISMATCH", tracker);
  if (tracker) {
    tracker.copiedBytes += dbBytes.length;
  }
  const dbSha = sha256Bytes(dbBytes, tracker);
  const roDb = new DatabaseSync(stageDbAbs, { readOnly: true });
  let dbData: InspectedDbData;
  try {
    dbData = inspectWorkspaceDatabase(roDb, expectedProjectId, expectedMetaName, { tracker });
  } finally {
    roDb.close();
  }
  return { bytes: dbBytes.length, sha256: dbSha, dbData };
}

function inspectLiveSnapshotEquivalence(
  workspace: WorkspaceStore,
  projectId: string,
  metadataDocName: string,
  normalizedIncludes: string[],
  expectedNonMessageHash: string,
  expectedSourceStateHash: string,
  sourceReal: string,
  sourceIdentity: SourceIdentity,
  metadataSha256: string,
  snapshotDbData: InspectedDbData,
  tracker?: CostTracker,
): void {
  const liveDbData = inspectWorkspaceDatabase(workspace.db, projectId, metadataDocName, { tracker });
  if (liveDbData.nonMessageStateHash !== expectedNonMessageHash) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source database non-message state changed after snapshot");
  }
  // Collect attachment SHAs & references using SNAPSHOT dbData (so BK02 post-snapshot attachments don't interfere),
  // while checking that source files, directories, candidates, resources, and summaries match source disk!
  const currentTree = collectSelectedAndReferencedPayloads(
    sourceReal,
    projectId,
    snapshotDbData,
    normalizedIncludes,
    tracker,
  );
  const currentStateHash = computeSourceStateHash(
    sourceIdentity,
    metadataSha256,
    liveDbData.nonMessageStateHash,
    currentTree.files,
    currentTree.directories,
    tracker,
  );
  if (currentStateHash !== expectedSourceStateHash) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source workspace content or members changed after snapshot");
  }
}

interface VerifiedStagePayloads {
  metaBytes: Buffer;
  dbBytes: Buffer;
  blobsByDigest: Map<string, Buffer>;
}

function verifyStagePayloadsBeforeManifest(
  stageReal: string,
  expectedDb: PendingBackupRecord["database"] & object,
  expectedMeta: PendingBackupRecord["metadata"] & object,
  files: BackupFileEntry[],
  expectedCounts: BackupCounts,
  tracker?: CostTracker,
  allowExistingManifest = false,
): VerifiedStagePayloads {
  assertStageNoSymlink(stageReal);
  const topEntries = fs.readdirSync(stageReal).sort();
  const expectedTop = allowExistingManifest
    ? ["manifest.json", "metadata.json", "objects", "state.sqlite"]
    : ["metadata.json", "objects", "state.sqlite"];
  if (topEntries.length !== expectedTop.length || topEntries.some((e, i) => e !== expectedTop[i])) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup stage directory has missing or extra entries");
  }

  const metaBytes = readBoundedFile(
    join(stageReal, "metadata.json"),
    MAX_MANIFEST_OR_PENDING_BYTES,
    "stage metadata.json",
    "IDENTITY_MISMATCH",
    tracker,
  );
  if (metaBytes.length !== expectedMeta.bytes || sha256Bytes(metaBytes, tracker) !== expectedMeta.sha256) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage metadata.json hash mismatch");
  }
  const dbBytes = readBoundedFile(
    join(stageReal, "state.sqlite"),
    MAX_DATABASE_BYTES,
    "stage state.sqlite",
    "IDENTITY_MISMATCH",
    tracker,
  );
  if (dbBytes.length !== expectedDb.bytes || sha256Bytes(dbBytes, tracker) !== expectedDb.sha256) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage state.sqlite hash mismatch");
  }

  const objectsDir = join(stageReal, "objects");
  const objStat = fs.lstatSync(objectsDir);
  if (objStat.isSymbolicLink() || !objStat.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "stage objects directory is invalid");
  }
  const expectedDigests = Array.from(new Set(files.map((f) => f.sha256))).sort();
  const actualDigests = fs.readdirSync(objectsDir).sort();
  if (actualDigests.length !== expectedCounts.uniqueBlobs || actualDigests.length !== expectedDigests.length) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage objects blob count mismatch");
  }
  const blobsByDigest = new Map<string, Buffer>();
  for (let i = 0; i < expectedDigests.length; i += 1) {
    if (actualDigests[i] !== expectedDigests[i]) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage objects contain missing or unreferenced blob");
    }
    const blobBytes = readBoundedFile(
      join(objectsDir, actualDigests[i]),
      MAX_SINGLE_PAYLOAD_BYTES,
      `stage blob ${actualDigests[i]}`,
      "IDENTITY_MISMATCH",
      tracker,
    );
    if (sha256Bytes(blobBytes, tracker) !== actualDigests[i]) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `stage blob ${actualDigests[i]} hash mismatch`);
    }
    blobsByDigest.set(actualDigests[i], blobBytes);
  }
  return { metaBytes, dbBytes, blobsByDigest };
}

function verifyStageCompletenessByteEqual(
  stageReal: string,
  expectedStage: VerifiedStagePayloads,
  expectedManifestHash: string,
  tracker?: CostTracker,
): void {
  assertStageNoSymlink(stageReal);
  const topEntries = fs.readdirSync(stageReal).sort();
  const expectedTop = ["manifest.json", "metadata.json", "objects", "state.sqlite"];
  if (topEntries.length !== expectedTop.length || topEntries.some((e, i) => e !== expectedTop[i])) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup stage directory has missing or extra entries");
  }

  const metaBytes = readBoundedFile(
    join(stageReal, "metadata.json"),
    MAX_MANIFEST_OR_PENDING_BYTES,
    "stage metadata.json",
    "IDENTITY_MISMATCH",
    tracker,
  );
  if (!metaBytes.equals(expectedStage.metaBytes)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage metadata.json changed before publish");
  }
  const dbBytes = readBoundedFile(
    join(stageReal, "state.sqlite"),
    MAX_DATABASE_BYTES,
    "stage state.sqlite",
    "IDENTITY_MISMATCH",
    tracker,
  );
  if (!dbBytes.equals(expectedStage.dbBytes)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage state.sqlite changed before publish");
  }

  const objectsDir = join(stageReal, "objects");
  const objStat = fs.lstatSync(objectsDir);
  if (objStat.isSymbolicLink() || !objStat.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "stage objects directory is invalid");
  }
  const expectedDigests = Array.from(expectedStage.blobsByDigest.keys()).sort();
  const actualDigests = fs.readdirSync(objectsDir).sort();
  if (actualDigests.length !== expectedDigests.length) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage objects blob count mismatch");
  }
  for (let i = 0; i < expectedDigests.length; i += 1) {
    if (actualDigests[i] !== expectedDigests[i]) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage objects contain missing or unreferenced blob");
    }
    const blobBytes = readBoundedFile(
      join(objectsDir, actualDigests[i]),
      MAX_SINGLE_PAYLOAD_BYTES,
      `stage blob ${actualDigests[i]}`,
      "IDENTITY_MISMATCH",
      tracker,
    );
    if (!blobBytes.equals(expectedStage.blobsByDigest.get(actualDigests[i])!)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `stage blob ${actualDigests[i]} changed before publish`);
    }
  }

  const manifestAbs = join(stageReal, "manifest.json");
  const manifestBytes = readBoundedFile(manifestAbs, MAX_MANIFEST_OR_PENDING_BYTES, "stage manifest.json");
  const manifestHash = sha256Bytes(manifestBytes);
  if (manifestHash !== expectedManifestHash) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage manifest.json hash mismatch");
  }
}

function readPendingAndVerifyOwner(
  pendingPath: string,
  expectedPending: PendingBackupRecord,
  tracker?: CostTracker,
): PendingBackupRecord {
  let exists = false;
  try {
    const st = fs.lstatSync(pendingPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new WorkspaceBackupError("PATH_UNSAFE", "pending backup file is invalid or a symlink");
    }
    exists = true;
  } catch (error) {
    if (error instanceof WorkspaceBackupError) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new WorkspaceBackupError("PATH_UNSAFE", "cannot inspect pending backup file");
    }
  }
  if (!exists) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup record vanished concurrently");
  }
  const livePending = parsePendingFile(pendingPath, tracker);
  assertPendingMatchesExpected(livePending, expectedPending);
  return livePending;
}

/** Validates an existing completed backup directory strictly read-only without touching any source workspace. */
export function verifyBackup(request: VerifyBackupRequest): BackupVerification {
  return verifyBackupInternal(request);
}

function verifyBackupInternal(request: VerifyBackupRequest, _tracker?: CostTracker): BackupVerification {
  const req = assertExactKeys(
    request,
    ["backupPath", "expectedProjectId", "expectedManifestHash"],
    "verifyBackup request",
  );
  const expectedProjectId = assertStrictId(req.expectedProjectId, "expectedProjectId");
  if (typeof req.expectedManifestHash !== "string" || !HASH_RE.test(req.expectedManifestHash)) {
    throw new WorkspaceBackupError("INVALID_INPUT", "expectedManifestHash must be a 64-char lowercase hex string");
  }
  const expectedManifestHash = req.expectedManifestHash;
  const backupReal = validateRealDirectoryPath(req.backupPath, "backupPath", "NOT_FOUND");

  const topEntries = fs.readdirSync(backupReal).sort();
  const allowedTop = ["manifest.json", "metadata.json", "objects", "state.sqlite"];
  if (topEntries.length !== allowedTop.length || topEntries.some((item, idx) => item !== allowedTop[idx])) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup directory must contain only manifest.json, metadata.json, objects/, state.sqlite");
  }

  const manifestPath = join(backupReal, "manifest.json");
  const manifestBytes = readBoundedFile(manifestPath, MAX_MANIFEST_OR_PENDING_BYTES, "backup manifest.json");
  const actualManifestHash = sha256Bytes(manifestBytes);
  if (actualManifestHash !== expectedManifestHash) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest.json SHA256 disagrees with expectedManifestHash");
  }

  const rawManifest = strictParseJson(manifestBytes.toString("utf8"), "backup manifest.json");
  if (!isPlainObject(rawManifest)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest.json must be a JSON object");
  }
  if (rawManifest.formatVersion !== 1) {
    throw new WorkspaceBackupError("UNSUPPORTED", `unsupported backup formatVersion: ${String(rawManifest.formatVersion)}`);
  }
  if (
    rawManifest.status !== "complete" ||
    rawManifest.coverage !== "selected-current-state" ||
    typeof rawManifest.projectId !== "string" ||
    rawManifest.projectId !== expectedProjectId ||
    typeof rawManifest.operationId !== "string" ||
    !ID_RE.test(rawManifest.operationId) ||
    typeof rawManifest.backupId !== "string" ||
    rawManifest.backupId !== computeBackupId(rawManifest.projectId, rawManifest.operationId, _tracker) ||
    typeof rawManifest.requestFingerprint !== "string" ||
    !HASH_RE.test(rawManifest.requestFingerprint) ||
    typeof rawManifest.sourceRoot !== "string" ||
    typeof rawManifest.originalDestinationRoot !== "string" ||
    !isPlainObject(rawManifest.sourceIdentity) ||
    typeof rawManifest.sourceIdentity.dev !== "string" ||
    typeof rawManifest.sourceIdentity.ino !== "string" ||
    typeof rawManifest.sourceIdentity.birthtimeNs !== "string" ||
    typeof rawManifest.createdAt !== "string" ||
    typeof rawManifest.sourceStateHash !== "string" ||
    !HASH_RE.test(rawManifest.sourceStateHash) ||
    !Array.isArray(rawManifest.includeProjectPaths) ||
    !isPlainObject(rawManifest.database) ||
    !isPlainObject(rawManifest.metadata) ||
    !Array.isArray(rawManifest.files) ||
    !Array.isArray(rawManifest.directories) ||
    !isPlainObject(rawManifest.counts) ||
    !Array.isArray(rawManifest.excluded) ||
    !isPlainObject(rawManifest.cost)
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest.json failed required schema checks");
  }

  const normalizedIncludes = normalizeIncludePaths(rawManifest.includeProjectPaths);
  if (
    rawManifest.includeProjectPaths.length !== normalizedIncludes.length ||
    rawManifest.includeProjectPaths.some((p, i) => p !== normalizedIncludes[i])
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest includeProjectPaths are not normalized and canonical");
  }
  const expectedReqFp = computeRequestFingerprint(
    rawManifest.projectId,
    rawManifest.operationId,
    rawManifest.originalDestinationRoot,
    normalizedIncludes,
    _tracker,
  );
  if (rawManifest.requestFingerprint !== expectedReqFp) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest requestFingerprint disagrees with metadata");
  }

  // Verify cost and excluded lists
  for (const ck of ["copiedBytes", "hashedBytes", "scannedFiles", "elapsedMs"] as const) {
    const val = rawManifest.cost[ck];
    if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `manifest cost.${ck} is invalid`);
    }
  }
  for (const optKey of ["scope", "elapsedMsScope"] as const) {
    if (rawManifest.cost[optKey] !== undefined) {
      if (typeof rawManifest.cost[optKey] !== "string" || rawManifest.cost[optKey].length === 0) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `manifest cost.${optKey} is invalid`);
      }
    }
  }
  if (rawManifest.cost.historicalScans !== 0 || rawManifest.cost.wholeObjectStoreScans !== 0) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest cost scan counters must be 0");
  }
  for (const reqExcluded of FIXED_EXCLUDED) {
    if (!rawManifest.excluded.includes(reqExcluded)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `manifest excluded missing '${reqExcluded}'`);
    }
  }

  // Verify metadata.json
  if (
    rawManifest.metadata.path !== "metadata.json" ||
    typeof rawManifest.metadata.bytes !== "number" ||
    typeof rawManifest.metadata.sha256 !== "string" ||
    !HASH_RE.test(rawManifest.metadata.sha256)
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest metadata descriptor is invalid");
  }
  const metaBytes = readBoundedFile(
    join(backupReal, "metadata.json"),
    MAX_MANIFEST_OR_PENDING_BYTES,
    "backup metadata.json",
    "IDENTITY_MISMATCH",
    _tracker,
  );
  if (metaBytes.length !== rawManifest.metadata.bytes || sha256Bytes(metaBytes, _tracker) !== rawManifest.metadata.sha256) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup metadata.json bytes or hash mismatch");
  }
  const metaDoc = strictParseJson(metaBytes.toString("utf8"), "backup metadata.json");
  if (
    !isPlainObject(metaDoc) ||
    metaDoc.schemaVersion !== 2 ||
    metaDoc.status !== "committed" ||
    metaDoc.projectId !== expectedProjectId ||
    metaDoc.root !== rawManifest.sourceRoot ||
    typeof metaDoc.name !== "string" ||
    metaDoc.name.length === 0
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup metadata.json failed identity validation");
  }

  // Verify directories and files arrays
  if (rawManifest.files.length > MAX_LOGICAL_FILES || rawManifest.directories.length > MAX_DIRECTORIES) {
    throw new WorkspaceBackupError("LIMIT_EXCEEDED", "manifest exceeds file or directory count limit");
  }
  const dirSet = new Set<string>();
  let prevDir: string | null = null;
  for (const d of rawManifest.directories) {
    if (typeof d !== "string") {
      throw new WorkspaceBackupError("PATH_UNSAFE", `manifest directory '${String(d)}' is unsafe`);
    }
    const checkForbidden = d !== ".personal-agent" && !d.startsWith(".personal-agent/");
    assertSafeManifestRelPath(d, "manifest directory", checkForbidden);
    if (prevDir !== null && d <= prevDir) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest directories are not strictly sorted and unique");
    }
    prevDir = d;
    dirSet.add(d);
  }

  const fileMap = new Map<string, { path: string; bytes: number; sha256: string; blob: string }>();
  const referencedDigests = new Map<string, number>();
  let prevFile: string | null = null;
  for (const f of rawManifest.files) {
    if (
      !isPlainObject(f) ||
      typeof f.path !== "string" ||
      typeof f.bytes !== "number" ||
      !Number.isSafeInteger(f.bytes) ||
      f.bytes < 0 ||
      f.bytes > MAX_SINGLE_PAYLOAD_BYTES ||
      typeof f.sha256 !== "string" ||
      !HASH_RE.test(f.sha256) ||
      f.blob !== `objects/${f.sha256}`
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest contains invalid file entry");
    }
    assertSafeManifestRelPath(f.path, "manifest file", !f.path.startsWith(".personal-agent/"));
    if (dirSet.has(f.path)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `manifest path '${f.path}' cannot be both file and directory`);
    }
    if (prevFile !== null && f.path <= prevFile) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest files are not strictly sorted and unique");
    }
    prevFile = f.path;
    fileMap.set(f.path, { path: f.path, bytes: f.bytes, sha256: f.sha256, blob: f.blob });
    const existingSize = referencedDigests.get(f.sha256);
    if (existingSize !== undefined && existingSize !== f.bytes) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `conflicting byte lengths for digest ${f.sha256}`);
    }
    referencedDigests.set(f.sha256, f.bytes);
  }

  // Verify objects directory matches referencedDigests cleanly
  const objectsDir = join(backupReal, "objects");
  let objectsStat: fs.Stats;
  try {
    objectsStat = fs.lstatSync(objectsDir);
  } catch {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup objects directory missing");
  }
  if (objectsStat.isSymbolicLink() || !objectsStat.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "backup objects path is invalid");
  }
  const actualObjects = fs.readdirSync(objectsDir).sort();
  const expectedObjects = Array.from(referencedDigests.keys()).sort();
  if (actualObjects.length !== expectedObjects.length || actualObjects.some((name, i) => name !== expectedObjects[i])) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup objects directory disagrees with manifest referenced blobs");
  }

  const blobBytesCache = new Map<string, Buffer>();
  let totalPayloadBytes = 0;
  for (const digest of actualObjects) {
    const blobPath = join(objectsDir, digest);
    const bytes = readBoundedFile(blobPath, MAX_SINGLE_PAYLOAD_BYTES, `objects/${digest}`, "IDENTITY_MISMATCH", _tracker);
    const expectedSize = referencedDigests.get(digest)!;
    if (bytes.length !== expectedSize || sha256Bytes(bytes, _tracker) !== digest) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `backup blob objects/${digest} content or size mismatch`);
    }
    totalPayloadBytes += bytes.length;
    if (totalPayloadBytes > MAX_TOTAL_PAYLOAD_BYTES) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", "backup unique payload bytes exceed 64 MiB limit");
    }
    blobBytesCache.set(digest, bytes);
  }

  if (
    rawManifest.counts.logicalFiles !== rawManifest.files.length ||
    rawManifest.counts.uniqueBlobs !== actualObjects.length ||
    rawManifest.counts.payloadBytes !== totalPayloadBytes
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest counts disagree with verified payload tree");
  }

  // Verify state.sqlite file and open strictly read-only
  if (
    rawManifest.database.path !== "state.sqlite" ||
    typeof rawManifest.database.bytes !== "number" ||
    typeof rawManifest.database.sha256 !== "string" ||
    !HASH_RE.test(rawManifest.database.sha256) ||
    rawManifest.database.userVersion !== 2
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "manifest database descriptor invalid");
  }
  const dbPath = join(backupReal, "state.sqlite");
  const dbFileBytes = readBoundedFile(dbPath, MAX_DATABASE_BYTES, "backup state.sqlite", "IDENTITY_MISMATCH", _tracker);
  if (dbFileBytes.length !== rawManifest.database.bytes || sha256Bytes(dbFileBytes, _tracker) !== rawManifest.database.sha256) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "backup state.sqlite size or hash mismatch");
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let dbData: InspectedDbData;
  try {
    dbData = inspectWorkspaceDatabase(db, expectedProjectId, String(metaDoc.name), { tracker: _tracker });
  } finally {
    db.close();
  }

  // Verify every DB-referenced attachment, summary, candidate, resource, and run exists in manifest + blobs
  for (const attSha of dbData.attachmentShas) {
    const f = fileMap.get(`.personal-agent/objects/${attSha}`);
    if (!f || f.sha256 !== attSha) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `missing attachment object .personal-agent/objects/${attSha} in backup`);
    }
  }
  for (const sum of dbData.summaries) {
    const f = fileMap.get(sum.path);
    if (!f || f.sha256 !== sum.contentHash) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `missing summary '${sum.path}' in backup`);
    }
    const mdBytes = blobBytesCache.get(f.sha256)!;
    if (mdBytes.length > MAX_MARKDOWN_BYTES) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `summary '${sum.path}' exceeds ${MAX_MARKDOWN_BYTES} bytes`);
    }
    const parsedMd = parseSummaryMarkdownMetadata(mdBytes.toString("utf8"), {
      projectId: expectedProjectId,
      taskId: sum.taskId,
      roundId: sum.roundId,
      version: sum.version,
      result: sum.result,
    });
    verifySummaryCleanupMarkdownBinding(sum, parsedMd.changes, dbData.cleanupResults);
  }
  for (const cand of dbData.candidates) {
    const candRoot = `.personal-agent/workspaces/${cand.candidateId}`;
    if (dbData.cleanedCandidateIds.has(cand.candidateId)) {
      if (dirSet.has(candRoot) || Array.from(fileMap.keys()).some((k) => k.startsWith(`${candRoot}/`))) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `cleaned candidate '${cand.candidateId}' unexpectedly present in backup`);
      }
      continue;
    }
    const metaF = fileMap.get(`${candRoot}/metadata.json`);
    const baseF = fileMap.get(`${candRoot}/baseline.json`);
    if (!metaF || metaF.sha256 !== cand.metadataSha256 || !baseF || baseF.sha256 !== cand.baselineSha256) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' metadata/baseline missing in backup`);
    }
    if (!dirSet.has(`${candRoot}/source`)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `candidate '${cand.candidateId}' source directory missing in backup`);
    }
  }
  for (const runId of dbData.cleanedRunIds) {
    const runRoot = `.personal-agent/runs/${runId}`;
    if (dirSet.has(runRoot) || Array.from(fileMap.keys()).some((k) => k.startsWith(`${runRoot}/`))) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `cleaned run '${runId}' unexpectedly present in backup`);
    }
  }
  for (const res of dbData.resources) {
    if (!res.materialized) {
      if (dirSet.has(res.path) || fileMap.has(res.path)) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `unmaterialized resource '${res.path}' unexpectedly present in backup`);
      }
    } else if (!dirSet.has(res.path) && !fileMap.has(res.path)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `materialized resource '${res.path}' missing in backup`);
    }
  }

  // S03A-F01: Independent check of required Run artifacts in manifest + blobs
  verifyRunRequiredReferences(
    dbData.runs,
    (rel) => fileMap.get(rel),
    dbData.cleanedRunIds,
    dbData.queueRunBindings,
    (rel) => {
      const f = fileMap.get(rel);
      return f ? blobBytesCache.get(f.sha256) : undefined;
    },
  );

  // S03A-F02: Verify every file & directory in manifest belongs to DB-referenced items or includeProjectPaths
  const allowedAttFiles = new Set(dbData.attachmentShas.map((s) => `.personal-agent/objects/${s}`));
  const allowedSummaryFiles = new Set(dbData.summaries.map((s) => s.path));
  const allowedCandRoots = dbData.candidates
    .filter((c) => !dbData.cleanedCandidateIds.has(c.candidateId))
    .map((c) => `.personal-agent/workspaces/${c.candidateId}`);
  const allowedMaterializedFileRes = new Set(
    dbData.resources.filter((r) => r.materialized && r.rootIdentity?.kind === "file").map((r) => r.path),
  );
  const allowedMaterializedDirRes = dbData.resources
    .filter((r) => r.materialized && r.rootIdentity?.kind === "directory")
    .map((r) => r.path);

  for (const inc of normalizedIncludes) {
    if (!fileMap.has(inc) && !dirSet.has(inc)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `manifest missing included project path '${inc}'`);
    }
  }

  const allManifestFiles = Array.from(fileMap.keys());
  for (const fp of allManifestFiles) {
    const allowed =
      allowedAttFiles.has(fp) ||
      allowedSummaryFiles.has(fp) ||
      allowedCandRoots.some((r) => fp.startsWith(`${r}/`)) ||
      allowedMaterializedFileRes.has(fp) ||
      allowedMaterializedDirRes.some((r) => fp.startsWith(`${r}/`)) ||
      normalizedIncludes.some((inc) => fp === inc || fp.startsWith(`${inc}/`));
    if (!allowed) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `manifest file '${fp}' is outside selected/referenced scope`);
    }
  }

  for (const d of dirSet) {
    const allowed =
      allowedCandRoots.some((r) => d === r || d.startsWith(`${r}/`)) ||
      allowedMaterializedDirRes.some((r) => d === r || d.startsWith(`${r}/`)) ||
      normalizedIncludes.some((inc) => !fileMap.has(inc) && (d === inc || d.startsWith(`${inc}/`))) ||
      allManifestFiles.some((fp) => fp.startsWith(`${d}/`)) ||
      allowedCandRoots.some((r) => r.startsWith(`${d}/`)) ||
      allowedMaterializedDirRes.some((r) => r.startsWith(`${d}/`)) ||
      normalizedIncludes.some((inc) => inc.startsWith(`${d}/`));
    if (!allowed) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `manifest directory '${d}' is outside selected/referenced scope`);
    }
  }

  return {
    verified: true,
    status: "complete",
    backupId: rawManifest.backupId,
    projectId: rawManifest.projectId,
    backupPath: backupReal,
    manifestPath,
    manifestHash: actualManifestHash,
    coverage: "selected-current-state",
    counts: {
      logicalFiles: rawManifest.counts.logicalFiles,
      uniqueBlobs: rawManifest.counts.uniqueBlobs,
      payloadBytes: rawManifest.counts.payloadBytes,
    },
  };
}

function buildResultFromManifest(backupPath: string, manifestPath: string, manifestHash: string, manifest: {
  backupId: string;
  projectId: string;
  counts: BackupCounts;
}): BackupResult {
  return {
    status: "complete",
    backupId: manifest.backupId,
    projectId: manifest.projectId,
    backupPath,
    manifestPath,
    manifestHash,
    coverage: "selected-current-state",
    counts: {
      logicalFiles: manifest.counts.logicalFiles,
      uniqueBlobs: manifest.counts.uniqueBlobs,
      payloadBytes: manifest.counts.payloadBytes,
    },
  };
}

function verifyExistingCompletedFinal(
  finalPath: string,
  expectedProjectId: string,
  expectedOperationId: string,
  expectedRequestFingerprint: string | null,
  tracker?: CostTracker,
): { result: BackupResult; manifestDoc: BackupManifest } {
  const st = fs.lstatSync(finalPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "existing backup target is not a valid directory");
  }
  const manifestPath = join(finalPath, "manifest.json");
  let manifestBytes: Buffer;
  try {
    manifestBytes = readBoundedFile(manifestPath, MAX_MANIFEST_OR_PENDING_BYTES, "existing manifest.json");
  } catch (err) {
    if (err instanceof WorkspaceBackupError) throw err;
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "foreign directory exists at final backup path");
  }
  const manifestHash = sha256Bytes(manifestBytes);
  const verification = verifyBackupInternal(
    {
      backupPath: finalPath,
      expectedProjectId,
      expectedManifestHash: manifestHash,
    },
    tracker,
  );
  const manifestDoc = strictParseJson(manifestBytes.toString("utf8"), "existing manifest.json") as BackupManifest;
  if (manifestDoc.operationId !== expectedOperationId) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "existing backup operationId mismatch");
  }
  if (expectedRequestFingerprint !== null && manifestDoc.requestFingerprint !== expectedRequestFingerprint) {
    throw new WorkspaceBackupError("REQUEST_CONFLICT", `operationId '${expectedOperationId}' reused with different backup parameters`);
  }
  return {
    result: {
      status: verification.status,
      backupId: verification.backupId,
      projectId: verification.projectId,
      backupPath: verification.backupPath,
      manifestPath: verification.manifestPath,
      manifestHash: verification.manifestHash,
      coverage: verification.coverage,
      counts: verification.counts,
    },
    manifestDoc,
  };
}

function readPendingAndVerifyOwnerNoHash(
  pendingPath: string,
  expectedPending: PendingBackupRecord,
): Record<string, unknown> {
  let exists = false;
  try {
    const st = fs.lstatSync(pendingPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new WorkspaceBackupError("PATH_UNSAFE", "pending backup file is invalid or a symlink");
    }
    exists = true;
  } catch (error) {
    if (error instanceof WorkspaceBackupError) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      throw new WorkspaceBackupError("PATH_UNSAFE", "cannot inspect pending backup file");
    }
  }
  if (!exists) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup record vanished concurrently");
  }
  const bytes = readBoundedFile(pendingPath, MAX_MANIFEST_OR_PENDING_BYTES, "backup pending file");
  const raw = strictParseJson(bytes.toString("utf8"), "backup pending file");
  assertPendingMatchesExpected(raw, expectedPending);
  return raw as Record<string, unknown>;
}

function verifyPrePublishAfterManifest(params: {
  workspace: WorkspaceStore;
  projectId: string;
  metadataDocName: string;
  expectedPending: PendingBackupRecord;
  destReal: string;
  stagePath: string;
  finalPath: string;
  pendingPath: string;
  verifiedStage: VerifiedStagePayloads;
  snapshotDbData: InspectedDbData;
  normalizedIncludes: string[];
  expectedFiles: BackupFileEntry[];
  expectedDirectories: string[];
  expectedManifestHash: string;
  tracker?: CostTracker;
}): void {
  readPendingAndVerifyOwnerNoHash(params.pendingPath, params.expectedPending);
  if (!sourceIdentitiesEqual(getSourceRootIdentity(params.destReal), params.expectedPending.destinationIdentity)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "destination directory identity changed before publish");
  }
  assertStageNoSymlink(params.stagePath);
  if (
    !params.expectedPending.stageIdentity ||
    !sourceIdentitiesEqual(getSourceRootIdentity(params.stagePath), params.expectedPending.stageIdentity)
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage directory identity changed before publish");
  }
  assertNotExistsSafe(params.finalPath, "final backup directory", "IDENTITY_MISMATCH");
  verifyStageCompletenessByteEqual(params.stagePath, params.verifiedStage, params.expectedManifestHash, params.tracker);

  // Check live workspace root, metadata, DB canonical non-message state, and live tree without non-bookkeeping hashes
  const liveSourceReal = validateRealDirectoryPath(params.workspace.root, "sourceRoot", "NOT_FOUND");
  if (!sourceIdentitiesEqual(getSourceRootIdentity(liveSourceReal), params.expectedPending.sourceIdentity)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source workspace identity changed before publish");
  }
  const metaCheck = inspectChildInsideRoot(liveSourceReal, ".personal-agent/metadata.json", "IDENTITY_MISMATCH");
  const liveMetaBytes = readBoundedFile(
    metaCheck.absPath,
    MAX_MANIFEST_OR_PENDING_BYTES,
    "workspace metadata.json",
    "IDENTITY_MISMATCH",
    params.tracker,
  );
  if (!liveMetaBytes.equals(params.verifiedStage.metaBytes)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source metadata.json changed before publish");
  }
  const liveDbData = inspectWorkspaceDatabase(params.workspace.db, params.projectId, params.metadataDocName, {
    skipHash: true,
  });
  if (liveDbData.nonMessageCanonical !== params.snapshotDbData.nonMessageCanonical) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source database non-message state changed before publish");
  }
  verifyLiveTreeByteEquivalence(
    liveSourceReal,
    params.snapshotDbData,
    params.normalizedIncludes,
    params.expectedFiles,
    params.expectedDirectories,
    params.verifiedStage.blobsByDigest,
    params.tracker,
  );
}

/** Creates a consistent, read-verified, single-backup snapshot of selected project and DB state. */
export async function createBackup(
  workspace: WorkspaceStore,
  request: CreateBackupRequest,
  options?: BackupOptions,
  _sharedState?: { tracker: CostTracker; operation: "create" | "recover"; startedMs: number },
): Promise<BackupResult> {
  const startedMs = _sharedState?.startedMs ?? Date.now();
  const operation = _sharedState?.operation ?? "create";
  const tracker: CostTracker = _sharedState?.tracker ?? { copiedBytes: 0, hashedBytes: 0, scannedFiles: 0 };
  const req = assertExactKeys(
    request,
    ["projectId", "operationId", "destinationRoot", "includeProjectPaths"],
    "createBackup request",
  );
  const projectId = assertStrictId(req.projectId, "projectId");
  const operationId = assertStrictId(req.operationId, "operationId");
  const parsedOptions = assertOptions(options);
  const normalizedIncludes = normalizeIncludePaths(req.includeProjectPaths);

  const wsCheck = verifyWorkspaceRootSafety(workspace, tracker);
  if (projectId !== workspace.projectId) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `projectId '${projectId}' disagrees with workspace`);
  }
  const destReal = validateDestinationRoot(wsCheck.sourceReal, req.destinationRoot);
  const destIdentity = getSourceRootIdentity(destReal);
  const backupId = computeBackupId(projectId, operationId, tracker);
  const requestFingerprint = computeRequestFingerprint(projectId, operationId, destReal, normalizedIncludes, tracker);

  const finalPath = join(destReal, `backup-${backupId}`);
  const stagePath = join(destReal, `.backup-${backupId}.stage`);
  const pendingPath = join(destReal, `.backup-${backupId}.pending.json`);

  // Check pre-existing pending / final / stage states before mutating anything
  if (fs.existsSync(pendingPath)) {
    const existingPending = parsePendingFile(pendingPath, tracker);
    if (isPendingOwnerAlive(existingPending)) {
      throw new WorkspaceBackupError("RESOURCE_BUSY", `another process owns backup '${backupId}'`);
    }
    throw new WorkspaceBackupError("RECOVERY_REQUIRED", `backup '${backupId}' has an interrupted pending operation`);
  }
  if (fs.existsSync(finalPath)) {
    const existing = verifyExistingCompletedFinal(finalPath, projectId, operationId, requestFingerprint, tracker);
    emitCostReceipt(parsedOptions.onCost, operation, projectId, operationId, existing.result.backupId, tracker, startedMs);
    return existing.result;
  }
  assertNotExistsSafe(stagePath, "backup stage directory", "IDENTITY_MISMATCH");

  // Full pre-flight inspection on live source BEFORE creating pending/stage
  const initialDbData = inspectWorkspaceDatabase(workspace.db, projectId, String(wsCheck.metadataDoc.name), { tracker });
  collectSelectedAndReferencedPayloads(wsCheck.sourceReal, projectId, initialDbData, normalizedIncludes, tracker);

  const ownerToken = randomUUID();
  const createdAt = now();
  const initialPending: PendingBackupRecord = {
    schemaVersion: 1,
    formatVersion: 1,
    stage: "pending_claimed",
    backupId,
    projectId,
    operationId,
    requestFingerprint,
    includeProjectPaths: normalizedIncludes,
    sourceRoot: wsCheck.sourceReal,
    destinationRoot: destReal,
    sourceIdentity: wsCheck.sourceIdentity,
    destinationIdentity: destIdentity,
    stageIdentity: null,
    ownerPid: process.pid,
    ownerToken,
    createdAt,
    updatedAt: createdAt,
    snapshotNonMessageHash: null,
    sourceStateHash: null,
    database: null,
    metadata: null,
    files: [],
    directories: [],
    counts: null,
    manifestHash: null,
    cost: { copiedBytes: tracker.copiedBytes, hashedBytes: tracker.hashedBytes, scannedFiles: tracker.scannedFiles },
  };

  try {
    fs.writeFileSync(pendingPath, Buffer.from(`${JSON.stringify(initialPending, null, 2)}\n`, "utf8"), { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
      const winner = parsePendingFile(pendingPath, tracker);
      if (isPendingOwnerAlive(winner)) {
        throw new WorkspaceBackupError("RESOURCE_BUSY", `concurrent backup owns '${backupId}'`);
      }
      throw new WorkspaceBackupError("RECOVERY_REQUIRED", `backup '${backupId}' requires recovery`);
    }
    throw error;
  }

  activeInProcessOwners.add(ownerToken);
  let result!: BackupResult;
  try {
    fs.mkdirSync(stagePath, { recursive: false });
    const stageIdentity = getSourceRootIdentity(stagePath);
    fs.mkdirSync(join(stagePath, "objects"), { recursive: false });

    const stageMetaAbs = join(stagePath, "metadata.json");
    atomicWriteBytes(stageMetaAbs, wsCheck.metadataBytes);
    tracker.copiedBytes += wsCheck.metadataBytes.length;

    const stageDbAbs = join(stagePath, "state.sqlite");
    const snap = await snapshotDatabaseToStage(
      workspace.db,
      stageDbAbs,
      projectId,
      String(wsCheck.metadataDoc.name),
      tracker,
    );
    const tree = collectSelectedAndReferencedPayloads(
      wsCheck.sourceReal,
      projectId,
      snap.dbData,
      normalizedIncludes,
      tracker,
    );
    const sourceStateHash = computeSourceStateHash(
      wsCheck.sourceIdentity,
      wsCheck.metadataSha256,
      snap.dbData.nonMessageStateHash,
      tree.files,
      tree.directories,
      tracker,
    );

    const manifestFiles: BackupFileEntry[] = tree.files.map((f) => ({
      path: f.path,
      bytes: f.bytes,
      sha256: f.sha256,
      blob: f.blob,
    }));

    const snapshotPending: PendingBackupRecord = {
      ...initialPending,
      stage: "db_snapshot",
      stageIdentity,
      updatedAt: now(),
      snapshotNonMessageHash: snap.dbData.nonMessageStateHash,
      sourceStateHash,
      database: {
        path: "state.sqlite",
        bytes: snap.bytes,
        sha256: snap.sha256,
        userVersion: 2,
      },
      metadata: {
        path: "metadata.json",
        bytes: wsCheck.metadataBytes.length,
        sha256: wsCheck.metadataSha256,
      },
      files: manifestFiles,
      directories: tree.directories,
      counts: tree.counts,
      cost: {
        copiedBytes: tracker.copiedBytes,
        hashedBytes: tracker.hashedBytes,
        scannedFiles: tracker.scannedFiles,
      },
    };
    const pendingBuf = Buffer.from(`${JSON.stringify(snapshotPending, null, 2)}\n`, "utf8");
    if (pendingBuf.length > MAX_MANIFEST_OR_PENDING_BYTES) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", "pending backup metadata exceeds 1 MiB");
    }
    atomicWriteBytes(pendingPath, pendingBuf);
    parsedOptions.onStage?.("db_snapshot");

    // Copy deduplicated payload blobs
    const writtenBlobs = new Set<string>();
    for (const fileItem of tree.files) {
      if (writtenBlobs.has(fileItem.sha256)) continue;
      const bytes = readBoundedFile(fileItem.sourceAbs, MAX_SINGLE_PAYLOAD_BYTES, fileItem.path, "IDENTITY_MISMATCH", tracker);
      if (sha256Bytes(bytes, tracker) !== fileItem.sha256) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `source file '${fileItem.path}' changed during payload copy`);
      }
      atomicWriteBytes(join(stagePath, "objects", fileItem.sha256), bytes);
      writtenBlobs.add(fileItem.sha256);
      tracker.copiedBytes += bytes.length;
    }

    const payloadPending: PendingBackupRecord = {
      ...snapshotPending,
      stage: "payload_copied",
      updatedAt: now(),
      cost: {
        copiedBytes: tracker.copiedBytes,
        hashedBytes: tracker.hashedBytes,
        scannedFiles: tracker.scannedFiles,
      },
    };
    readPendingAndVerifyOwner(pendingPath, snapshotPending, tracker);
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(payloadPending, null, 2)}\n`, "utf8"));
    parsedOptions.onStage?.("payload_copied");

    // Pre-manifest verification boundary: perform all hash-based checks BEFORE sealing manifest.json
    readPendingAndVerifyOwner(pendingPath, payloadPending, tracker);
    if (!sourceIdentitiesEqual(getSourceRootIdentity(destReal), destIdentity)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "destination directory identity changed before manifest");
    }
    assertStageNoSymlink(stagePath);
    if (!sourceIdentitiesEqual(getSourceRootIdentity(stagePath), stageIdentity)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage directory identity changed before manifest");
    }
    assertNotExistsSafe(finalPath, "final backup directory", "IDENTITY_MISMATCH");
    const verifiedStage = verifyStagePayloadsBeforeManifest(
      stagePath,
      payloadPending.database!,
      payloadPending.metadata!,
      manifestFiles,
      tree.counts,
      tracker,
      false,
    );
    const liveWs = verifyWorkspaceRootSafety(workspace, tracker);
    if (!sourceIdentitiesEqual(liveWs.sourceIdentity, wsCheck.sourceIdentity) || liveWs.metadataSha256 !== wsCheck.metadataSha256) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source workspace identity or metadata changed before manifest");
    }
    inspectLiveSnapshotEquivalence(
      workspace,
      projectId,
      String(liveWs.metadataDoc.name),
      normalizedIncludes,
      snap.dbData.nonMessageStateHash,
      sourceStateHash,
      wsCheck.sourceReal,
      wsCheck.sourceIdentity,
      wsCheck.metadataSha256,
      snap.dbData,
      tracker,
    );

    // Build and write manifest.json (no non-bookkeeping Buffer hashes allowed after this point)
    const manifestObj = buildManifest({
      backupId,
      projectId,
      operationId,
      requestFingerprint,
      sourceRoot: wsCheck.sourceReal,
      originalDestinationRoot: destReal,
      sourceIdentity: wsCheck.sourceIdentity,
      createdAt,
      includeProjectPaths: normalizedIncludes,
      sourceStateHash,
      database: payloadPending.database!,
      metadata: payloadPending.metadata!,
      files: manifestFiles,
      directories: tree.directories,
      counts: tree.counts,
      cost: {
        copiedBytes: tracker.copiedBytes,
        hashedBytes: tracker.hashedBytes,
        scannedFiles: tracker.scannedFiles,
        elapsedMs: Math.max(0, Date.now() - startedMs),
      },
    });
    const manifestBytes = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, "utf8");
    if (manifestBytes.length > MAX_MANIFEST_OR_PENDING_BYTES) {
      throw new WorkspaceBackupError("LIMIT_EXCEEDED", "backup manifest.json exceeds 1 MiB");
    }
    const manifestHash = sha256Bytes(manifestBytes);
    atomicWriteBytes(join(stagePath, "manifest.json"), manifestBytes);

    const manifestPending: PendingBackupRecord = {
      ...payloadPending,
      stage: "manifest_written",
      updatedAt: now(),
      manifestHash,
    };
    readPendingAndVerifyOwnerNoHash(pendingPath, payloadPending);
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(manifestPending, null, 2)}\n`, "utf8"));
    parsedOptions.onStage?.("manifest_written");

    // Pre-publish verification boundary (byte-for-byte with 0 non-bookkeeping hashes)
    verifyPrePublishAfterManifest({
      workspace,
      projectId,
      metadataDocName: String(wsCheck.metadataDoc.name),
      expectedPending: manifestPending,
      destReal,
      stagePath,
      finalPath,
      pendingPath,
      verifiedStage,
      snapshotDbData: snap.dbData,
      normalizedIncludes,
      expectedFiles: manifestFiles,
      expectedDirectories: tree.directories,
      expectedManifestHash: manifestHash,
      tracker,
    });

    // Atomic directory publish + identity confirmation
    fs.renameSync(stagePath, finalPath);
    if (!sourceIdentitiesEqual(getSourceRootIdentity(finalPath), stageIdentity)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "published backup directory identity disagrees with stageIdentity");
    }

    const publishedPending: PendingBackupRecord = {
      ...manifestPending,
      stage: "published",
      updatedAt: now(),
    };
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(publishedPending, null, 2)}\n`, "utf8"));
    parsedOptions.onStage?.("published");

    readPendingAndVerifyOwnerNoHash(pendingPath, publishedPending);
    fs.unlinkSync(pendingPath);
    result = buildResultFromManifest(finalPath, join(finalPath, "manifest.json"), manifestHash, {
      backupId,
      projectId,
      counts: tree.counts,
    });
  } finally {
    activeInProcessOwners.delete(ownerToken);
  }

  emitCostReceipt(parsedOptions.onCost, operation, projectId, operationId, backupId, tracker, startedMs);
  return result;
}

/** Explicitly recovers an interrupted backup operation or verifies idempotently if already complete. */
export async function recoverBackup(
  workspace: WorkspaceStore,
  request: RecoverBackupRequest,
  options?: BackupOptions,
): Promise<BackupResult> {
  const startedMs = Date.now();
  // Start per-invocation cost measurement strictly at 0 (never reuse pre-crash pending estimates)
  const tracker: CostTracker = { copiedBytes: 0, hashedBytes: 0, scannedFiles: 0 };
  const req = assertExactKeys(
    request,
    ["projectId", "operationId", "destinationRoot"],
    "recoverBackup request",
  );
  const projectId = assertStrictId(req.projectId, "projectId");
  const operationId = assertStrictId(req.operationId, "operationId");
  const parsedOptions = assertOptions(options);

  const wsCheck = verifyWorkspaceRootSafety(workspace, tracker);
  if (projectId !== workspace.projectId) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", `projectId '${projectId}' disagrees with workspace`);
  }
  const destReal = validateDestinationRoot(wsCheck.sourceReal, req.destinationRoot);
  const destIdentity = getSourceRootIdentity(destReal);
  const backupId = computeBackupId(projectId, operationId, tracker);

  const finalPath = join(destReal, `backup-${backupId}`);
  const stagePath = join(destReal, `.backup-${backupId}.stage`);
  const pendingPath = join(destReal, `.backup-${backupId}.pending.json`);

  if (!fs.existsSync(pendingPath)) {
    if (fs.existsSync(finalPath)) {
      const existing = verifyExistingCompletedFinal(finalPath, projectId, operationId, null, tracker);
      emitCostReceipt(parsedOptions.onCost, "recover", projectId, operationId, existing.result.backupId, tracker, startedMs);
      return existing.result;
    }
    throw new WorkspaceBackupError("NOT_FOUND", `no pending or completed backup exists for operation '${operationId}'`);
  }

  const pending = parsePendingFile(pendingPath, tracker);
  if (
    pending.projectId !== projectId ||
    pending.operationId !== operationId ||
    pending.sourceRoot !== wsCheck.sourceReal ||
    pending.destinationRoot !== destReal ||
    !sourceIdentitiesEqual(pending.sourceIdentity, wsCheck.sourceIdentity) ||
    !sourceIdentitiesEqual(pending.destinationIdentity, destIdentity)
  ) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup disagrees with workspace or destination identity");
  }
  if (isPendingOwnerAlive(pending)) {
    throw new WorkspaceBackupError("RESOURCE_BUSY", `backup '${backupId}' is still held by an active owner`);
  }

  // Case 1: finalPath already exists -> must be valid & match pending (stage published/manifest_written + stageIdentity match)
  if (fs.existsSync(finalPath)) {
    if (fs.existsSync(stagePath)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "both final and stage directories exist for backup");
    }
    if (pending.stage !== "manifest_written" && pending.stage !== "published") {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", `unexpected final directory for pending stage '${pending.stage}'`);
    }
    if (!pending.stageIdentity || !sourceIdentitiesEqual(getSourceRootIdentity(finalPath), pending.stageIdentity)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "completed backup directory identity disagrees with pending stageIdentity");
    }
    const existing = verifyExistingCompletedFinal(finalPath, projectId, operationId, pending.requestFingerprint, tracker);
    if (pending.manifestHash && existing.result.manifestHash !== pending.manifestHash) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "completed backup manifestHash disagrees with pending");
    }
    if (
      existing.manifestDoc.sourceStateHash !== pending.sourceStateHash ||
      JSON.stringify(existing.manifestDoc.includeProjectPaths) !== JSON.stringify(pending.includeProjectPaths) ||
      JSON.stringify(existing.manifestDoc.database) !== JSON.stringify(pending.database) ||
      JSON.stringify(existing.manifestDoc.metadata) !== JSON.stringify(pending.metadata) ||
      JSON.stringify(existing.manifestDoc.files) !== JSON.stringify(pending.files) ||
      JSON.stringify(existing.manifestDoc.directories) !== JSON.stringify(pending.directories) ||
      JSON.stringify(existing.manifestDoc.counts) !== JSON.stringify(pending.counts)
    ) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "completed backup manifest disagrees with pending record");
    }
    const claimToken = randomUUID();
    const claimed: PendingBackupRecord = { ...pending, ownerPid: process.pid, ownerToken: claimToken, updatedAt: now() };
    activeInProcessOwners.add(claimToken);
    try {
      atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(claimed, null, 2)}\n`, "utf8"));
      readPendingAndVerifyOwnerNoHash(pendingPath, claimed);
      fs.unlinkSync(pendingPath);
    } finally {
      activeInProcessOwners.delete(claimToken);
    }
    emitCostReceipt(parsedOptions.onCost, "recover", projectId, operationId, existing.result.backupId, tracker, startedMs);
    return existing.result;
  }

  // finalPath missing
  if (pending.stage === "published") {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "pending backup claims published but final directory is missing");
  }

  // Pending without snapshot yet: cleanly initialize snapshot using existing pending parameters
  if (pending.stage === "pending_claimed") {
    if (fs.existsSync(stagePath)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "unexpected stage directory for pre-snapshot pending");
    }
    const claimToken = randomUUID();
    const claimed: PendingBackupRecord = { ...pending, ownerPid: process.pid, ownerToken: claimToken, updatedAt: now() };
    activeInProcessOwners.add(claimToken);
    try {
      atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(claimed, null, 2)}\n`, "utf8"));
      readPendingAndVerifyOwner(pendingPath, claimed, tracker);
      fs.unlinkSync(pendingPath);
    } finally {
      activeInProcessOwners.delete(claimToken);
    }
    return await createBackup(
      workspace,
      {
        projectId,
        operationId,
        destinationRoot: destReal,
        includeProjectPaths: pending.includeProjectPaths,
      },
      parsedOptions,
      { tracker, operation: "recover", startedMs },
    );
  }

  // Snapshot already captured (db_snapshot / payload_copied / manifest_written): validate stage & identity & source BEFORE claiming!
  if (!fs.existsSync(stagePath)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage directory is missing for interrupted snapshot backup");
  }
  assertStageNoSymlink(stagePath);
  const expectedStageIdentity = pending.stageIdentity;
  if (!expectedStageIdentity || !sourceIdentitiesEqual(getSourceRootIdentity(stagePath), expectedStageIdentity)) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage directory identity does not match pending stageIdentity");
  }

  const stageMetaBytes = readBoundedFile(
    join(stagePath, "metadata.json"),
    MAX_MANIFEST_OR_PENDING_BYTES,
    "stage metadata.json",
    "IDENTITY_MISMATCH",
    tracker,
  );
  if (stageMetaBytes.length !== pending.metadata!.bytes || sha256Bytes(stageMetaBytes, tracker) !== pending.metadata!.sha256) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage metadata.json disagrees with pending record");
  }
  const stageDbAbs = join(stagePath, "state.sqlite");
  const stageDbBytes = readBoundedFile(
    stageDbAbs,
    MAX_DATABASE_BYTES,
    "stage state.sqlite",
    "IDENTITY_MISMATCH",
    tracker,
  );
  if (stageDbBytes.length !== pending.database!.bytes || sha256Bytes(stageDbBytes, tracker) !== pending.database!.sha256) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage state.sqlite disagrees with pending record");
  }
  const stageObjectsDir = join(stagePath, "objects");
  const objDirStat = fs.lstatSync(stageObjectsDir);
  if (objDirStat.isSymbolicLink() || !objDirStat.isDirectory()) {
    throw new WorkspaceBackupError("PATH_UNSAFE", "stage objects directory is invalid or a link");
  }

  const roStageDb = new DatabaseSync(stageDbAbs, { readOnly: true });
  let snapDbData: InspectedDbData;
  try {
    snapDbData = inspectWorkspaceDatabase(roStageDb, projectId, String(wsCheck.metadataDoc.name), { tracker });
  } finally {
    roStageDb.close();
  }
  if (snapDbData.nonMessageStateHash !== pending.snapshotNonMessageHash) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage state.sqlite non-message state disagrees with pending");
  }

  // Validate source hasn't drifted since snapshot
  if (wsCheck.metadataSha256 !== pending.metadata!.sha256) {
    throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source metadata.json changed while backup was interrupted");
  }
  inspectLiveSnapshotEquivalence(
    workspace,
    projectId,
    String(wsCheck.metadataDoc.name),
    pending.includeProjectPaths,
    pending.snapshotNonMessageHash!,
    pending.sourceStateHash!,
    wsCheck.sourceReal,
    wsCheck.sourceIdentity,
    wsCheck.metadataSha256,
    snapDbData,
    tracker,
  );

  // Claim ownership now that stage, identities & source are verified consistent
  const claimToken = randomUUID();
  let curPending: PendingBackupRecord = {
    ...pending,
    ownerPid: process.pid,
    ownerToken: claimToken,
    updatedAt: now(),
  };
  activeInProcessOwners.add(claimToken);
  let result!: BackupResult;
  try {
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(curPending, null, 2)}\n`, "utf8"));

    // Verify existing stage blobs or copy missing ones from verified source
    const expectedDigestToFile = new Map<string, BackupFileEntry>();
    for (const f of pending.files) {
      if (!expectedDigestToFile.has(f.sha256)) {
        expectedDigestToFile.set(f.sha256, f);
      }
    }
    const existingObjNames = fs.readdirSync(stageObjectsDir);
    for (const name of existingObjNames) {
      const expectedEntry = expectedDigestToFile.get(name);
      if (!expectedEntry) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `unexpected file '${name}' in stage objects`);
      }
      const existingBytes = readBoundedFile(
        join(stageObjectsDir, name),
        MAX_SINGLE_PAYLOAD_BYTES,
        `stage blob ${name}`,
        "IDENTITY_MISMATCH",
        tracker,
      );
      if (existingBytes.length !== expectedEntry.bytes || sha256Bytes(existingBytes, tracker) !== name) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `corrupted blob '${name}' in stage objects`);
      }
    }

    for (const [digest, entry] of expectedDigestToFile.entries()) {
      const blobAbs = join(stageObjectsDir, digest);
      if (fs.existsSync(blobAbs)) continue;
      const srcInsp = inspectChildInsideRoot(wsCheck.sourceReal, entry.path, "IDENTITY_MISMATCH");
      const srcBytes = readBoundedFile(srcInsp.absPath, MAX_SINGLE_PAYLOAD_BYTES, entry.path, "IDENTITY_MISMATCH", tracker);
      if (srcBytes.length !== entry.bytes || sha256Bytes(srcBytes, tracker) !== digest) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", `source file '${entry.path}' changed during recovery`);
      }
      atomicWriteBytes(blobAbs, srcBytes);
      tracker.copiedBytes += srcBytes.length;
    }

    if (pending.stage === "db_snapshot") {
      const prevPending = curPending;
      curPending = {
        ...curPending,
        stage: "payload_copied",
        updatedAt: now(),
        cost: {
          copiedBytes: tracker.copiedBytes,
          hashedBytes: tracker.hashedBytes,
          scannedFiles: tracker.scannedFiles,
        },
      };
      readPendingAndVerifyOwner(pendingPath, prevPending, tracker);
      atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(curPending, null, 2)}\n`, "utf8"));
      parsedOptions.onStage?.("payload_copied");
    }

    // Check or write manifest.json after pre-manifest hash verification
    const stageManifestAbs = join(stagePath, "manifest.json");
    const hasExistingManifest = fs.existsSync(stageManifestAbs);

    readPendingAndVerifyOwner(pendingPath, curPending, tracker);
    if (!sourceIdentitiesEqual(getSourceRootIdentity(destReal), destIdentity)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "destination directory identity changed before manifest");
    }
    assertStageNoSymlink(stagePath);
    if (!sourceIdentitiesEqual(getSourceRootIdentity(stagePath), expectedStageIdentity)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage directory identity changed before manifest");
    }
    assertNotExistsSafe(finalPath, "final backup directory", "IDENTITY_MISMATCH");
    const verifiedStage = verifyStagePayloadsBeforeManifest(
      stagePath,
      pending.database!,
      pending.metadata!,
      pending.files,
      pending.counts!,
      tracker,
      hasExistingManifest,
    );
    const liveWsPre = verifyWorkspaceRootSafety(workspace, tracker);
    if (!sourceIdentitiesEqual(liveWsPre.sourceIdentity, wsCheck.sourceIdentity) || liveWsPre.metadataSha256 !== wsCheck.metadataSha256) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "source workspace identity or metadata changed during recovery");
    }
    inspectLiveSnapshotEquivalence(
      workspace,
      projectId,
      String(liveWsPre.metadataDoc.name),
      pending.includeProjectPaths,
      pending.snapshotNonMessageHash!,
      pending.sourceStateHash!,
      wsCheck.sourceReal,
      wsCheck.sourceIdentity,
      liveWsPre.metadataSha256,
      snapDbData,
      tracker,
    );

    let finalManifestHash: string;
    if (hasExistingManifest) {
      const existingManifestBytes = readBoundedFile(stageManifestAbs, MAX_MANIFEST_OR_PENDING_BYTES, "stage manifest.json");
      finalManifestHash = sha256Bytes(existingManifestBytes);
      if (pending.manifestHash && finalManifestHash !== pending.manifestHash) {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage manifest.json hash disagrees with pending");
      }
    } else {
      if (pending.stage === "manifest_written") {
        throw new WorkspaceBackupError("IDENTITY_MISMATCH", "stage manifest.json is missing for manifest_written recovery");
      }
      const manifestObj = buildManifest({
        backupId,
        projectId,
        operationId,
        requestFingerprint: pending.requestFingerprint,
        sourceRoot: wsCheck.sourceReal,
        originalDestinationRoot: destReal,
        sourceIdentity: wsCheck.sourceIdentity,
        createdAt: pending.createdAt,
        includeProjectPaths: pending.includeProjectPaths,
        sourceStateHash: pending.sourceStateHash!,
        database: pending.database!,
        metadata: pending.metadata!,
        files: pending.files,
        directories: pending.directories,
        counts: pending.counts!,
        cost: {
          copiedBytes: tracker.copiedBytes,
          hashedBytes: tracker.hashedBytes,
          scannedFiles: tracker.scannedFiles,
          elapsedMs: Math.max(0, Date.now() - startedMs),
        },
      });
      const manifestBytes = Buffer.from(`${JSON.stringify(manifestObj, null, 2)}\n`, "utf8");
      if (manifestBytes.length > MAX_MANIFEST_OR_PENDING_BYTES) {
        throw new WorkspaceBackupError("LIMIT_EXCEEDED", "backup manifest.json exceeds 1 MiB");
      }
      finalManifestHash = sha256Bytes(manifestBytes);
      atomicWriteBytes(stageManifestAbs, manifestBytes);
    }

    if (curPending.stage !== "manifest_written") {
      const prevPending = curPending;
      curPending = {
        ...curPending,
        stage: "manifest_written",
        updatedAt: now(),
        manifestHash: finalManifestHash,
      };
      readPendingAndVerifyOwnerNoHash(pendingPath, prevPending);
      atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(curPending, null, 2)}\n`, "utf8"));
      parsedOptions.onStage?.("manifest_written");
    }

    // Pre-publish check before final rename (0 non-bookkeeping hashes)
    verifyPrePublishAfterManifest({
      workspace,
      projectId,
      metadataDocName: String(wsCheck.metadataDoc.name),
      expectedPending: curPending,
      destReal,
      stagePath,
      finalPath,
      pendingPath,
      verifiedStage,
      snapshotDbData: snapDbData,
      normalizedIncludes: pending.includeProjectPaths,
      expectedFiles: pending.files,
      expectedDirectories: pending.directories,
      expectedManifestHash: finalManifestHash,
      tracker,
    });

    fs.renameSync(stagePath, finalPath);
    if (!sourceIdentitiesEqual(getSourceRootIdentity(finalPath), expectedStageIdentity)) {
      throw new WorkspaceBackupError("IDENTITY_MISMATCH", "recovered backup directory identity disagrees with stageIdentity");
    }

    curPending = {
      ...curPending,
      stage: "published",
      updatedAt: now(),
    };
    atomicWriteBytes(pendingPath, Buffer.from(`${JSON.stringify(curPending, null, 2)}\n`, "utf8"));
    parsedOptions.onStage?.("published");

    readPendingAndVerifyOwnerNoHash(pendingPath, curPending);
    fs.unlinkSync(pendingPath);
    result = buildResultFromManifest(finalPath, join(finalPath, "manifest.json"), finalManifestHash, {
      backupId,
      projectId,
      counts: pending.counts!,
    });
  } finally {
    activeInProcessOwners.delete(claimToken);
  }

  emitCostReceipt(parsedOptions.onCost, "recover", projectId, operationId, backupId, tracker, startedMs);
  return result;
}
