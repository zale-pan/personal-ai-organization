import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { assertContained, type WorkspaceStore } from "../workspace/project-store.ts";

export type RoundSummaryErrorCode =
  | "INVALID_INPUT"
  | "PATH_UNSAFE"
  | "NOT_FOUND"
  | "IDENTITY_MISMATCH"
  | "REQUEST_CONFLICT"
  | "STALE_VERSION"
  | "RECOVERY_REQUIRED"
  | "RESOURCE_BUSY"
  | "READ_ONLY_RESTORE";

export class RoundSummaryError extends Error {
  readonly code: RoundSummaryErrorCode;

  constructor(code: RoundSummaryErrorCode, message: string) {
    super(message);
    this.name = "RoundSummaryError";
    this.code = code;
  }
}

export type SummaryResultOutcome = "verified" | "failed" | "unknown";

export interface SummaryPayload {
  result: SummaryResultOutcome;
  changes: string;
  validation: string;
  importantDefects: string;
  remaining: string;
  limitations: string;
}

export interface WriteSummaryRequest {
  projectId: string;
  taskId: string;
  roundId: string;
  operationId: string;
  expectedVersion: number;
  summary: SummaryPayload;
}

export interface RecoverSummaryRequest {
  projectId: string;
  roundId: string;
  operationId: string;
}

export type WriteSummaryStage =
  | "journal_persisted"
  | "temp_written"
  | "file_replaced"
  | "locator_committed";

export interface WriteSummaryOptions {
  onStage?: (stage: WriteSummaryStage) => void;
}

export interface SummaryLocator {
  projectId: string;
  taskId: string;
  roundId: string;
  version: number;
  path: string;
  contentHash: string;
  result: SummaryResultOutcome;
  lastOperationId: string;
  requestFingerprint: string;
}

export interface SummaryResult {
  locator: SummaryLocator;
  markdown: string;
}

interface StoredPendingSummary {
  schemaVersion: 1;
  projectId: string;
  taskId: string;
  roundId: string;
  operationId: string;
  requestFingerprint: string;
  expectedVersion: number;
  nextVersion: number;
  previousHash: string | null;
  targetPath: string;
  tempPath: string;
  targetHash: string;
  result: SummaryResultOutcome;
  markdown: string;
  ownerPid: number;
  ownerToken: string;
  createdAt: string;
}

const SUMMARY_CURRENT_PREFIX = "__pa_internal__:summary:current:";
const SUMMARY_PENDING_PREFIX = "__pa_internal__:summary:pending:";
const ID_RE = /^[A-Za-z0-9_-]+$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_FIELD_BYTES = 4096;
const MAX_MARKDOWN_BYTES = 16384;
const BUSY_BACKOFF_MS = [10, 20, 40, 80, 120];
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const activeInProcessOwners = new Set<string>();

function now(): string {
  return new Date().toISOString();
}

function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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

function assertExactKeys(
  value: unknown,
  expectedKeys: readonly string[],
  label: string,
): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new RoundSummaryError("INVALID_INPUT", `${label} must be a plain object`);
  }
  const keys = Object.keys(value);
  const expected = new Set(expectedKeys);
  for (const key of keys) {
    if (!expected.has(key)) {
      throw new RoundSummaryError("INVALID_INPUT", `${label} contains unknown key '${key}'`);
    }
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new RoundSummaryError("INVALID_INPUT", `${label} is missing key '${key}'`);
    }
  }
}

function assertStrictId(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new RoundSummaryError("INVALID_INPUT", `${field} must be a string`);
  }
  if (value.length === 0 || value.length > 128 || value.trim() !== value || !ID_RE.test(value)) {
    throw new RoundSummaryError("INVALID_INPUT", `${field} must match [A-Za-z0-9_-]+ (1..128 chars)`);
  }
  return value;
}

function assertTextField(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new RoundSummaryError("INVALID_INPUT", `${field} must be a string`);
  }
  if (value.includes("\x00")) {
    throw new RoundSummaryError("INVALID_INPUT", `${field} must not contain NUL bytes`);
  }
  if (Buffer.byteLength(value, "utf8") > MAX_FIELD_BYTES) {
    throw new RoundSummaryError("INVALID_INPUT", `${field} exceeds ${MAX_FIELD_BYTES} UTF-8 bytes`);
  }
  return value;
}

function parseSummaryPayload(raw: unknown): SummaryPayload {
  assertExactKeys(
    raw,
    ["result", "changes", "validation", "importantDefects", "remaining", "limitations"],
    "summary",
  );
  if (raw.result !== "verified" && raw.result !== "failed" && raw.result !== "unknown") {
    throw new RoundSummaryError("INVALID_INPUT", "summary.result must be 'verified', 'failed', or 'unknown'");
  }
  return {
    result: raw.result,
    changes: assertTextField(raw.changes, "summary.changes"),
    validation: assertTextField(raw.validation, "summary.validation"),
    importantDefects: assertTextField(raw.importantDefects, "summary.importantDefects"),
    remaining: assertTextField(raw.remaining, "summary.remaining"),
    limitations: assertTextField(raw.limitations, "summary.limitations"),
  };
}

function parseOptions(options: unknown): WriteSummaryOptions {
  if (options === undefined) {
    return {};
  }
  if (!isPlainObject(options)) {
    throw new RoundSummaryError("INVALID_INPUT", "options must be a plain object");
  }
  for (const key of Object.keys(options)) {
    if (key !== "onStage") {
      throw new RoundSummaryError("INVALID_INPUT", `unknown option '${key}'`);
    }
  }
  if (options.onStage !== undefined && typeof options.onStage !== "function") {
    throw new RoundSummaryError("INVALID_INPUT", "options.onStage must be a function");
  }
  return options as WriteSummaryOptions;
}

function assertWorkspaceValid(workspace: WorkspaceStore): void {
  if (!workspace || typeof workspace !== "object" || !workspace.db || typeof workspace.assertIntact !== "function") {
    throw new RoundSummaryError("INVALID_INPUT", "RoundSummaryStore requires a valid WorkspaceStore");
  }
  try {
    workspace.assertIntact();
  } catch (error) {
    throw new RoundSummaryError(
      "IDENTITY_MISMATCH",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function readRoundRow(workspace: WorkspaceStore, roundId: string): { id: string; taskId: string } {
  const row = workspace.db
    .prepare("SELECT id, task_id FROM rounds WHERE id = ?")
    .get(roundId) as { id?: unknown; task_id?: unknown } | undefined;
  if (!row || typeof row.id !== "string" || typeof row.task_id !== "string") {
    throw new RoundSummaryError("NOT_FOUND", `unknown round '${roundId}'`);
  }
  return { id: row.id, taskId: row.task_id };
}

function tildeFenceFor(content: string): string {
  let maxRun = 3;
  const matches = content.match(/~+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) {
        maxRun = m.length;
      }
    }
  }
  return "~".repeat(maxRun + 1);
}

function formatFencedSection(heading: string, value: string): string {
  const fence = tildeFenceFor(value);
  return `## ${heading}\n\n${fence}text\n${value}\n${fence}`;
}

function renderMarkdown(
  projectId: string,
  taskId: string,
  roundId: string,
  version: number,
  summary: SummaryPayload,
): string {
  const lines = [
    `# Round Summary: ${roundId}`,
    "",
    "存储记录，不授予验收、采纳、实施或删除权限",
    "",
    `- projectId: \`${projectId}\``,
    `- taskId: \`${taskId}\``,
    `- roundId: \`${roundId}\``,
    `- version: \`${version}\``,
    `- result: \`${summary.result}\``,
    "",
    formatFencedSection("Changes", summary.changes),
    "",
    formatFencedSection("Validation", summary.validation),
    "",
    formatFencedSection("Important Defects", summary.importantDefects),
    "",
    formatFencedSection("Remaining", summary.remaining),
    "",
    formatFencedSection("Limitations", summary.limitations),
    "",
  ];
  return lines.join("\n");
}

function consumeMetaLine(markdown: string, pos: number, label: string): { value: string; nextPos: number } {
  const prefix = `- ${label}: \``;
  if (!markdown.startsWith(prefix, pos)) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown missing '${label}' metadata line`);
  }
  const valueStart = pos + prefix.length;
  const closeIdx = markdown.indexOf("`\n", valueStart);
  if (closeIdx < 0) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown has unterminated '${label}' metadata line`);
  }
  const value = markdown.slice(valueStart, closeIdx);
  if (value.includes("`") || value.includes("\n") || value.includes("\r") || value.includes("\0")) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown has invalid '${label}' metadata characters`);
  }
  return { value, nextPos: closeIdx + 2 };
}

function consumeFencedSection(
  markdown: string,
  pos: number,
  heading: string,
  isLast: boolean,
): { value: string; nextPos: number } {
  const prefix = `## ${heading}\n\n`;
  if (!markdown.startsWith(prefix, pos)) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown missing '${heading}' section`);
  }
  let cursor = pos + prefix.length;
  const afterHeading = markdown.slice(cursor);
  const fenceMatch = afterHeading.match(/^(~{4,})text\n/);
  if (!fenceMatch) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown has corrupt '${heading}' fence`);
  }
  const fence = fenceMatch[1];
  cursor += fenceMatch[0].length;
  const closeToken = `\n${fence}`;
  const closeIdx = markdown.indexOf(closeToken, cursor);
  if (closeIdx < 0) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown has unterminated '${heading}' block`);
  }
  const value = markdown.slice(cursor, closeIdx);
  if (tildeFenceFor(value) !== fence) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown '${heading}' fence does not match content`);
  }
  cursor = closeIdx + closeToken.length;
  const expectedTrailer = isLast ? "\n" : "\n\n";
  if (!markdown.startsWith(expectedTrailer, cursor)) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", `summary markdown '${heading}' section delimiter mismatch`);
  }
  return { value, nextPos: cursor + expectedTrailer.length };
}

function parseAndVerifyMarkdown(
  markdown: string,
  expected: {
    projectId: string;
    taskId: string;
    roundId: string;
    version: number;
    result: SummaryResultOutcome;
  },
): SummaryPayload {
  const titlePrefix = "# Round Summary: ";
  if (!markdown.startsWith(titlePrefix)) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown missing canonical title");
  }
  const titleEnd = markdown.indexOf("\n", titlePrefix.length);
  if (titleEnd < 0) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown missing title line break");
  }
  const headerRoundId = markdown.slice(titlePrefix.length, titleEnd);
  let pos = titleEnd + 1;

  const fixedNotice = "\n存储记录，不授予验收、采纳、实施或删除权限\n\n";
  if (!markdown.startsWith(fixedNotice, pos)) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown missing fixed authority notice");
  }
  pos += fixedNotice.length;

  const metaProject = consumeMetaLine(markdown, pos, "projectId");
  pos = metaProject.nextPos;
  const metaTask = consumeMetaLine(markdown, pos, "taskId");
  pos = metaTask.nextPos;
  const metaRound = consumeMetaLine(markdown, pos, "roundId");
  pos = metaRound.nextPos;
  const metaVersion = consumeMetaLine(markdown, pos, "version");
  pos = metaVersion.nextPos;
  const metaResult = consumeMetaLine(markdown, pos, "result");
  pos = metaResult.nextPos;

  if (!markdown.startsWith("\n", pos)) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown missing blank line after metadata");
  }
  pos += 1;

  const changesSec = consumeFencedSection(markdown, pos, "Changes", false);
  pos = changesSec.nextPos;
  const validationSec = consumeFencedSection(markdown, pos, "Validation", false);
  pos = validationSec.nextPos;
  const defectsSec = consumeFencedSection(markdown, pos, "Important Defects", false);
  pos = defectsSec.nextPos;
  const remainingSec = consumeFencedSection(markdown, pos, "Remaining", false);
  pos = remainingSec.nextPos;
  const limitationsSec = consumeFencedSection(markdown, pos, "Limitations", true);
  pos = limitationsSec.nextPos;

  if (pos !== markdown.length) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown contains unexpected trailing content");
  }

  if (
    !/^[1-9][0-9]*$/.test(metaVersion.value) ||
    !Number.isSafeInteger(Number(metaVersion.value))
  ) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown version is not a positive safe integer");
  }
  const parsedVersion = Number(metaVersion.value);

  if (
    headerRoundId !== expected.roundId ||
    metaProject.value !== expected.projectId ||
    metaTask.value !== expected.taskId ||
    metaRound.value !== expected.roundId ||
    parsedVersion !== expected.version ||
    metaResult.value !== expected.result
  ) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown metadata disagrees with locator identity/version/result");
  }

  let payload: SummaryPayload;
  try {
    payload = parseSummaryPayload({
      result: metaResult.value as SummaryResultOutcome,
      changes: changesSec.value,
      validation: validationSec.value,
      importantDefects: defectsSec.value,
      remaining: remainingSec.value,
      limitations: limitationsSec.value,
    });
  } catch (error) {
    throw new RoundSummaryError(
      "IDENTITY_MISMATCH",
      `summary markdown section payload invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    renderMarkdown(expected.projectId, expected.taskId, expected.roundId, expected.version, payload) !== markdown
  ) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown failed canonical structure verification");
  }
  return payload;
}

export function parseCanonicalSummaryPayload(
  markdown: string,
  expected: {
    projectId: string;
    taskId: string;
    roundId: string;
    version: number;
    result: SummaryResultOutcome;
  },
): SummaryPayload {
  return parseAndVerifyMarkdown(markdown, expected);
}

export function upsertSpaceCleanupChangesSection(existingChanges: string, sectionBody: string): string {
  const sanitizedBody = sectionBody.replace(/\[\/?space-cleanup\]/gi, "").trim();
  const base = existingChanges
    .replace(/(?:\r?\n)*\[space-cleanup\][\s\S]*?\[\/space-cleanup\](?:\r?\n)*/g, "\n\n")
    .trimEnd();
  const block = `[space-cleanup]\n${sanitizedBody}\n[/space-cleanup]`;
  return base.length > 0 ? `${base}\n\n${block}` : block;
}

function inspectSummaryPaths(
  workspaceRoot: string,
  roundId: string,
  tempFileName?: string,
): {
  summariesDirRel: string;
  summariesDirAbs: string;
  targetRel: string;
  targetAbs: string;
  tempRel: string | null;
  tempAbs: string | null;
  summariesExists: boolean;
  targetExists: boolean;
} {
  let workspaceReal: string;
  try {
    workspaceReal = fs.realpathSync.native(workspaceRoot);
  } catch (error) {
    throw new RoundSummaryError(
      "PATH_UNSAFE",
      `workspace root realpath failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const paDirAbs = join(workspaceRoot, ".personal-agent");
  try {
    const paStat = fs.lstatSync(paDirAbs);
    if (paStat.isSymbolicLink() || !paStat.isDirectory()) {
      throw new RoundSummaryError("PATH_UNSAFE", "'.personal-agent' is not a real directory");
    }
    const paReal = fs.realpathSync.native(paDirAbs);
    assertContained(workspaceRoot, paReal);
    if (paReal !== join(workspaceReal, ".personal-agent")) {
      throw new RoundSummaryError("PATH_UNSAFE", "'.personal-agent' resolves outside workspace");
    }
  } catch (error) {
    if (error instanceof RoundSummaryError) throw error;
    throw new RoundSummaryError("PATH_UNSAFE", "'.personal-agent' path check failed");
  }

  const summariesDirRel = ".personal-agent/summaries";
  const summariesDirAbs = join(paDirAbs, "summaries");
  let summariesExists = false;
  try {
    const dirStat = fs.lstatSync(summariesDirAbs);
    if (dirStat.isSymbolicLink()) {
      throw new RoundSummaryError("PATH_UNSAFE", "summaries directory is a symbolic link or junction");
    }
    if (!dirStat.isDirectory()) {
      throw new RoundSummaryError("PATH_UNSAFE", "summaries path exists as non-directory");
    }
    const dirReal = fs.realpathSync.native(summariesDirAbs);
    assertContained(workspaceRoot, dirReal);
    if (dirReal !== join(workspaceReal, ".personal-agent", "summaries") || dirReal !== resolve(summariesDirAbs)) {
      throw new RoundSummaryError("PATH_UNSAFE", "summaries directory alias or reparse detected");
    }
    summariesExists = true;
  } catch (error) {
    if (error instanceof RoundSummaryError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      throw new RoundSummaryError("PATH_UNSAFE", `failed to inspect summaries directory: ${code ?? String(error)}`);
    }
  }

  const targetRel = `${summariesDirRel}/${roundId}.md`;
  const targetAbs = join(summariesDirAbs, `${roundId}.md`);
  let targetExists = false;
  try {
    const fileStat = fs.lstatSync(targetAbs);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new RoundSummaryError("PATH_UNSAFE", "summary target is a link or non-file");
    }
    const fileReal = fs.realpathSync.native(targetAbs);
    assertContained(workspaceRoot, fileReal);
    if (fileReal !== join(workspaceReal, ".personal-agent", "summaries", `${roundId}.md`)) {
      throw new RoundSummaryError("PATH_UNSAFE", "summary target resolves outside controlled root");
    }
    targetExists = true;
  } catch (error) {
    if (error instanceof RoundSummaryError) throw error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") {
      throw new RoundSummaryError("PATH_UNSAFE", `failed to inspect summary file: ${code ?? String(error)}`);
    }
  }

  let tempRel: string | null = null;
  let tempAbs: string | null = null;
  if (tempFileName !== undefined) {
    const expectedTempRelPrefix = `${summariesDirRel}/`;
    if (
      !tempFileName.startsWith(`.${roundId}.`) ||
      !tempFileName.endsWith(".tmp") ||
      tempFileName.includes("/") ||
      tempFileName.includes("\\") ||
      tempFileName.includes("..")
    ) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", "pending temp file name is invalid");
    }
    tempRel = `${expectedTempRelPrefix}${tempFileName}`;
    tempAbs = join(summariesDirAbs, tempFileName);
    try {
      const tempStat = fs.lstatSync(tempAbs);
      if (tempStat.isSymbolicLink() || !tempStat.isFile()) {
        throw new RoundSummaryError("PATH_UNSAFE", "summary temp file is a link or non-file");
      }
      const tempReal = fs.realpathSync.native(tempAbs);
      assertContained(workspaceRoot, tempReal);
      if (tempReal !== join(workspaceReal, ".personal-agent", "summaries", tempFileName)) {
        throw new RoundSummaryError("PATH_UNSAFE", "summary temp file resolves outside summaries directory");
      }
    } catch (error) {
      if (error instanceof RoundSummaryError) throw error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        throw new RoundSummaryError("PATH_UNSAFE", `failed to inspect summary temp file: ${code ?? String(error)}`);
      }
    }
  }

  return {
    summariesDirRel,
    summariesDirAbs,
    targetRel,
    targetAbs,
    tempRel,
    tempAbs,
    summariesExists,
    targetExists,
  };
}

function tempNameFromRelPath(relPath: string, roundId: string): string {
  const prefix = `.personal-agent/summaries/`;
  if (!relPath.startsWith(prefix)) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "pending tempPath is outside summaries directory");
  }
  const name = relPath.slice(prefix.length);
  if (!name.startsWith(`.${roundId}.`) || !name.endsWith(".tmp") || name.includes("/") || name.includes("\\")) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "pending tempPath does not match expected format");
  }
  return name;
}

function parseLocatorRow(
  row: { fingerprint?: unknown; result?: unknown },
  workspace: WorkspaceStore,
  roundRow: { id: string; taskId: string },
): SummaryLocator {
  if (typeof row.result !== "string" || typeof row.fingerprint !== "string") {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "corrupt summary locator row");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(row.result);
  } catch {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "corrupt summary locator JSON");
  }
  const expectedKeys = [
    "projectId",
    "taskId",
    "roundId",
    "version",
    "path",
    "contentHash",
    "result",
    "lastOperationId",
    "requestFingerprint",
  ];
  if (!isPlainObject(raw) || Object.keys(raw).length !== expectedKeys.length) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary locator has unexpected fields");
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", `summary locator missing '${key}'`);
    }
  }
  if (
    raw.projectId !== workspace.projectId ||
    raw.roundId !== roundRow.id ||
    raw.taskId !== roundRow.taskId ||
    typeof raw.version !== "number" ||
    !Number.isSafeInteger(raw.version) ||
    raw.version <= 0 ||
    raw.path !== `.personal-agent/summaries/${roundRow.id}.md` ||
    typeof raw.contentHash !== "string" ||
    !HASH_RE.test(raw.contentHash) ||
    raw.contentHash !== row.fingerprint ||
    (raw.result !== "verified" && raw.result !== "failed" && raw.result !== "unknown") ||
    typeof raw.lastOperationId !== "string" ||
    !ID_RE.test(raw.lastOperationId) ||
    typeof raw.requestFingerprint !== "string" ||
    !HASH_RE.test(raw.requestFingerprint)
  ) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary locator failed identity validation");
  }

  return {
    projectId: raw.projectId,
    taskId: raw.taskId,
    roundId: raw.roundId,
    version: raw.version,
    path: raw.path,
    contentHash: raw.contentHash,
    result: raw.result,
    lastOperationId: raw.lastOperationId,
    requestFingerprint: raw.requestFingerprint,
  };
}

function parsePendingRow(
  row: { fingerprint?: unknown; result?: unknown },
  workspace: WorkspaceStore,
  roundRow: { id: string; taskId: string },
): StoredPendingSummary {
  if (typeof row.result !== "string" || typeof row.fingerprint !== "string") {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "corrupt pending summary row");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(row.result);
  } catch {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "corrupt pending summary JSON");
  }
  if (!isPlainObject(raw) || raw.schemaVersion !== 1) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "corrupt pending summary schema");
  }
  if (
    raw.projectId !== workspace.projectId ||
    raw.roundId !== roundRow.id ||
    raw.taskId !== roundRow.taskId ||
    typeof raw.operationId !== "string" ||
    !ID_RE.test(raw.operationId) ||
    typeof raw.requestFingerprint !== "string" ||
    !HASH_RE.test(raw.requestFingerprint) ||
    raw.requestFingerprint !== row.fingerprint ||
    typeof raw.expectedVersion !== "number" ||
    !Number.isSafeInteger(raw.expectedVersion) ||
    raw.expectedVersion < 0 ||
    typeof raw.nextVersion !== "number" ||
    !Number.isSafeInteger(raw.nextVersion) ||
    raw.nextVersion !== raw.expectedVersion + 1 ||
    (raw.previousHash !== null && (typeof raw.previousHash !== "string" || !HASH_RE.test(raw.previousHash))) ||
    raw.targetPath !== `.personal-agent/summaries/${roundRow.id}.md` ||
    typeof raw.tempPath !== "string" ||
    typeof raw.targetHash !== "string" ||
    !HASH_RE.test(raw.targetHash) ||
    (raw.result !== "verified" && raw.result !== "failed" && raw.result !== "unknown") ||
    typeof raw.markdown !== "string" ||
    Buffer.byteLength(raw.markdown, "utf8") > MAX_MARKDOWN_BYTES ||
    sha256Text(raw.markdown) !== raw.targetHash ||
    typeof raw.ownerPid !== "number" ||
    !Number.isSafeInteger(raw.ownerPid) ||
    raw.ownerPid <= 0 ||
    typeof raw.ownerToken !== "string" ||
    raw.ownerToken.length === 0 ||
    typeof raw.createdAt !== "string" ||
    raw.createdAt.length === 0
  ) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "pending summary failed strict identity validation");
  }
  tempNameFromRelPath(raw.tempPath, roundRow.id);
  const parsedPendingPayload = parseAndVerifyMarkdown(raw.markdown, {
    projectId: raw.projectId,
    taskId: raw.taskId,
    roundId: raw.roundId,
    version: raw.nextVersion,
    result: raw.result,
  });
  const expectedReqFingerprint = computeWriteFingerprint({
    projectId: raw.projectId,
    taskId: raw.taskId,
    roundId: raw.roundId,
    operationId: raw.operationId,
    expectedVersion: raw.expectedVersion,
    summary: parsedPendingPayload,
  });
  if (expectedReqFingerprint !== raw.requestFingerprint) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "pending summary requestFingerprint disagrees with markdown");
  }

  return {
    schemaVersion: 1,
    projectId: raw.projectId,
    taskId: raw.taskId,
    roundId: raw.roundId,
    operationId: raw.operationId,
    requestFingerprint: raw.requestFingerprint,
    expectedVersion: raw.expectedVersion,
    nextVersion: raw.nextVersion,
    previousHash: raw.previousHash,
    targetPath: raw.targetPath,
    tempPath: raw.tempPath,
    targetHash: raw.targetHash,
    result: raw.result,
    markdown: raw.markdown,
    ownerPid: raw.ownerPid,
    ownerToken: raw.ownerToken,
    createdAt: raw.createdAt,
  };
}

function readOptionalRow(
  workspace: WorkspaceStore,
  key: string,
): { key: string; fingerprint: string; result: string } | null {
  const row = workspace.db
    .prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?")
    .get(key) as { key?: unknown; fingerprint?: unknown; result?: unknown } | undefined;
  if (!row) return null;
  if (typeof row.key !== "string" || typeof row.fingerprint !== "string" || typeof row.result !== "string") {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "corrupt requests row column");
  }
  return { key: row.key, fingerprint: row.fingerprint, result: row.result };
}

function verifyDiskTarget(targetAbs: string, expectedHash: string): Buffer {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(targetAbs);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown file is missing");
    }
    throw new RoundSummaryError("IDENTITY_MISMATCH", `cannot read summary markdown: ${code ?? String(error)}`);
  }
  if (sha256Bytes(bytes) !== expectedHash) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown content hash mismatch");
  }
  return bytes;
}

function verifyCommittedSummary(
  targetAbs: string,
  locator: SummaryLocator,
): { bytes: Buffer; markdown: string; summary: SummaryPayload } {
  if (locator.path !== `.personal-agent/summaries/${locator.roundId}.md`) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary locator path disagrees with roundId");
  }
  const bytes = verifyDiskTarget(targetAbs, locator.contentHash);
  if (bytes.length > MAX_MARKDOWN_BYTES) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "summary markdown exceeds maximum size");
  }
  const markdown = bytes.toString("utf8");
  const summary = parseAndVerifyMarkdown(markdown, {
    projectId: locator.projectId,
    taskId: locator.taskId,
    roundId: locator.roundId,
    version: locator.version,
    result: locator.result,
  });
  return { bytes, markdown, summary };
}

function isLiveCurrentBeforeCommit(
  liveCurrent: SummaryLocator | null,
  expectedVersion: number,
  previousHash: string | null,
): boolean {
  if (expectedVersion === 0) {
    return liveCurrent === null;
  }
  return (
    liveCurrent !== null &&
    liveCurrent.version === expectedVersion &&
    liveCurrent.contentHash === previousHash
  );
}

function isLiveCurrentSameOperationCommitted(
  liveCurrent: SummaryLocator | null,
  committedLocator: SummaryLocator,
): boolean {
  return (
    liveCurrent !== null &&
    liveCurrent.version === committedLocator.version &&
    liveCurrent.contentHash === committedLocator.contentHash &&
    liveCurrent.result === committedLocator.result &&
    liveCurrent.lastOperationId === committedLocator.lastOperationId &&
    liveCurrent.requestFingerprint === committedLocator.requestFingerprint
  );
}

function verifyLivePendingUnchanged(
  workspace: WorkspaceStore,
  roundRow: { id: string; taskId: string },
  expectedPending: StoredPendingSummary,
  expectedOwnerToken: string,
): void {
  const livePendingRow = readOptionalRow(workspace, `${SUMMARY_PENDING_PREFIX}${roundRow.id}`);
  if (!livePendingRow) {
    throw new RoundSummaryError("RESOURCE_BUSY", "pending summary missing or consumed concurrently");
  }
  const livePending = parsePendingRow(livePendingRow, workspace, roundRow);
  if (livePending.ownerToken !== expectedOwnerToken || livePending.ownerPid !== process.pid) {
    throw new RoundSummaryError("RESOURCE_BUSY", "pending summary ownership changed concurrently");
  }
  if (
    livePending.operationId !== expectedPending.operationId ||
    livePending.requestFingerprint !== expectedPending.requestFingerprint ||
    livePending.expectedVersion !== expectedPending.expectedVersion ||
    livePending.nextVersion !== expectedPending.nextVersion ||
    livePending.previousHash !== expectedPending.previousHash ||
    livePending.targetHash !== expectedPending.targetHash ||
    livePending.result !== expectedPending.result
  ) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "pending summary state changed unexpectedly");
  }
}

function verifyPreRenameBoundary(
  workspace: WorkspaceStore,
  roundRow: { id: string; taskId: string },
  expectedPending: StoredPendingSummary,
  expectedOwnerToken: string,
  tempName: string,
): ReturnType<typeof inspectSummaryPaths> {
  verifyLivePendingUnchanged(workspace, roundRow, expectedPending, expectedOwnerToken);

  const liveCurrentRow = readOptionalRow(workspace, `${SUMMARY_CURRENT_PREFIX}${roundRow.id}`);
  const liveCurrent = liveCurrentRow ? parseLocatorRow(liveCurrentRow, workspace, roundRow) : null;
  if (!isLiveCurrentBeforeCommit(liveCurrent, expectedPending.expectedVersion, expectedPending.previousHash)) {
    throw new RoundSummaryError(
      "IDENTITY_MISMATCH",
      "current summary locator changed unexpectedly before file replacement",
    );
  }

  const preRenamePaths = inspectSummaryPaths(workspace.root, roundRow.id, tempName);
  const preTargetDisk = readDiskTargetOptional(preRenamePaths.targetAbs);
  if (expectedPending.previousHash === null) {
    if (preTargetDisk !== null) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", "foreign target appeared before rename");
    }
  } else if (!preTargetDisk || preTargetDisk.hash !== expectedPending.previousHash) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "target summary changed unexpectedly before rename");
  }

  let tempBytes: Buffer;
  try {
    tempBytes = fs.readFileSync(preRenamePaths.tempAbs!);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw new RoundSummaryError("IDENTITY_MISMATCH", `temp summary file unreadable before rename: ${code ?? String(error)}`);
  }
  if (sha256Bytes(tempBytes) !== expectedPending.targetHash) {
    throw new RoundSummaryError("IDENTITY_MISMATCH", "temp summary file content modified before rename");
  }

  return preRenamePaths;
}

function verifyPreCommitBoundary(
  workspace: WorkspaceStore,
  roundRow: { id: string; taskId: string },
  expectedPending: StoredPendingSummary,
  committedLocator: SummaryLocator,
  expectedOwnerToken: string,
): void {
  verifyLivePendingUnchanged(workspace, roundRow, expectedPending, expectedOwnerToken);

  const liveCurrentRow = readOptionalRow(workspace, `${SUMMARY_CURRENT_PREFIX}${roundRow.id}`);
  const liveCurrent = liveCurrentRow ? parseLocatorRow(liveCurrentRow, workspace, roundRow) : null;
  const validBefore = isLiveCurrentBeforeCommit(
    liveCurrent,
    expectedPending.expectedVersion,
    expectedPending.previousHash,
  );
  const validSameOp = isLiveCurrentSameOperationCommitted(liveCurrent, committedLocator);
  if (!validBefore && !validSameOp) {
    throw new RoundSummaryError(
      "IDENTITY_MISMATCH",
      "current summary locator version or identity changed unexpectedly before commit",
    );
  }

  const finalPaths = inspectSummaryPaths(workspace.root, roundRow.id);
  verifyCommittedSummary(finalPaths.targetAbs, committedLocator);
}

function readDiskTargetOptional(targetAbs: string): { bytes: Buffer; hash: string } | null {
  try {
    const bytes = fs.readFileSync(targetAbs);
    return { bytes, hash: sha256Bytes(bytes) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw new RoundSummaryError("IDENTITY_MISMATCH", `cannot read summary target: ${code ?? String(error)}`);
  }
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

function isPendingOwnerAlive(pending: StoredPendingSummary): boolean {
  if (pending.ownerPid === process.pid) {
    return activeInProcessOwners.has(pending.ownerToken);
  }
  return isPidAlive(pending.ownerPid);
}

function isBusyError(error: unknown): boolean {
  const err = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message : "";
  return (
    code === "SQLITE_BUSY" ||
    (code === "ERR_SQLITE_ERROR" && /database is locked|busy/i.test(message)) ||
    /database is locked|SQLITE_BUSY/i.test(message)
  );
}

function runWriteTransaction<T>(workspace: WorkspaceStore, fn: () => T): T {
  const db = workspace.db as WorkspaceStore["db"] & { isTransaction?: boolean };
  const nested = Boolean(db.isTransaction);

  if (nested) {
    const sp = `pa_sum_${randomUUID().replace(/-/g, "")}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        /* ignore cleanup failure */
      }
      if (isBusyError(error)) {
        throw new RoundSummaryError("RESOURCE_BUSY", "database busy during summary write");
      }
      throw error;
    }
  }

  for (let attempt = 0; attempt <= BUSY_BACKOFF_MS.length; attempt += 1) {
    let begun = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      begun = true;
      const result = fn();
      db.exec("COMMIT");
      begun = false;
      return result;
    } catch (error) {
      if (begun) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* already rolled back */
        }
      }
      if (isBusyError(error)) {
        if (attempt < BUSY_BACKOFF_MS.length) {
          Atomics.wait(sleepBuf, 0, 0, BUSY_BACKOFF_MS[attempt]);
          continue;
        }
        throw new RoundSummaryError("RESOURCE_BUSY", "summary transaction timed out waiting for database lock");
      }
      throw error;
    }
  }

  throw new RoundSummaryError("RESOURCE_BUSY", "summary transaction exceeded busy retries");
}

function computeWriteFingerprint(input: WriteSummaryRequest): string {
  return sha256Text(
    stableJson({
      projectId: input.projectId,
      taskId: input.taskId,
      roundId: input.roundId,
      expectedVersion: input.expectedVersion,
      summary: input.summary,
    }),
  );
}

export class RoundSummaryStore {
  private readonly workspace: WorkspaceStore;

  constructor(workspace: WorkspaceStore) {
    if (!workspace || typeof workspace !== "object" || !workspace.db || typeof workspace.assertIntact !== "function") {
      throw new RoundSummaryError("INVALID_INPUT", "RoundSummaryStore requires a valid WorkspaceStore");
    }
    this.workspace = workspace;
  }

  getSummary(roundId: string): SummaryResult {
    const validRoundId = assertStrictId(roundId, "roundId");
    assertWorkspaceValid(this.workspace);
    const roundRow = readRoundRow(this.workspace, validRoundId);
    const paths = inspectSummaryPaths(this.workspace.root, validRoundId);

    const pendingRow = readOptionalRow(this.workspace, `${SUMMARY_PENDING_PREFIX}${validRoundId}`);
    if (pendingRow) {
      parsePendingRow(pendingRow, this.workspace, roundRow);
      throw new RoundSummaryError("RECOVERY_REQUIRED", `round '${validRoundId}' has an incomplete summary write`);
    }

    const currentRow = readOptionalRow(this.workspace, `${SUMMARY_CURRENT_PREFIX}${validRoundId}`);
    if (!currentRow) {
      throw new RoundSummaryError("NOT_FOUND", `summary does not exist for round '${validRoundId}'`);
    }

    const locator = parseLocatorRow(currentRow, this.workspace, roundRow);
    const verified = verifyCommittedSummary(paths.targetAbs, locator);
    return {
      locator,
      markdown: verified.markdown,
    };
  }

  writeSummary(input: WriteSummaryRequest, options?: WriteSummaryOptions): SummaryResult {
    this.workspace.assertWritable("RoundSummaryStore.writeSummary");
    assertExactKeys(
      input,
      ["projectId", "taskId", "roundId", "operationId", "expectedVersion", "summary"],
      "writeSummary request",
    );
    const projectId = assertStrictId(input.projectId, "projectId");
    const taskId = assertStrictId(input.taskId, "taskId");
    const roundId = assertStrictId(input.roundId, "roundId");
    const operationId = assertStrictId(input.operationId, "operationId");
    if (
      typeof input.expectedVersion !== "number" ||
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 0
    ) {
      throw new RoundSummaryError("INVALID_INPUT", "expectedVersion must be a non-negative safe integer");
    }
    const expectedVersion = input.expectedVersion;
    const summary = parseSummaryPayload(input.summary);
    const parsedOptions = parseOptions(options);

    const nextVersion = expectedVersion + 1;
    const markdown = renderMarkdown(projectId, taskId, roundId, nextVersion, summary);
    const markdownBytes = Buffer.from(markdown, "utf8");
    if (markdownBytes.length > MAX_MARKDOWN_BYTES) {
      throw new RoundSummaryError("INVALID_INPUT", `rendered markdown exceeds ${MAX_MARKDOWN_BYTES} bytes`);
    }
    const targetHash = sha256Bytes(markdownBytes);

    assertWorkspaceValid(this.workspace);
    if (projectId !== this.workspace.projectId) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match bound workspace`);
    }
    const roundRow = readRoundRow(this.workspace, roundId);
    if (roundRow.taskId !== taskId) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", `taskId '${taskId}' does not own round '${roundId}'`);
    }

    const prePaths = inspectSummaryPaths(this.workspace.root, roundId);
    const canonicalRequest: WriteSummaryRequest = {
      projectId,
      taskId,
      roundId,
      operationId,
      expectedVersion,
      summary,
    };
    const requestFingerprint = computeWriteFingerprint(canonicalRequest);

    const step1 = runWriteTransaction(this.workspace, ():
      | { kind: "idempotent"; result: SummaryResult }
      | { kind: "pending"; pending: StoredPendingSummary; tempAbs: string } => {
      const pendingRow = readOptionalRow(this.workspace, `${SUMMARY_PENDING_PREFIX}${roundId}`);
      if (pendingRow) {
        const pending = parsePendingRow(pendingRow, this.workspace, roundRow);
        if (isPendingOwnerAlive(pending)) {
          throw new RoundSummaryError("RESOURCE_BUSY", `another writer owns pending summary for round '${roundId}'`);
        }
        throw new RoundSummaryError("RECOVERY_REQUIRED", `round '${roundId}' has an incomplete summary write`);
      }

      const currentRow = readOptionalRow(this.workspace, `${SUMMARY_CURRENT_PREFIX}${roundId}`);
      const current = currentRow ? parseLocatorRow(currentRow, this.workspace, roundRow) : null;

      if (current && current.lastOperationId === operationId) {
        if (current.requestFingerprint !== requestFingerprint) {
          throw new RoundSummaryError("REQUEST_CONFLICT", `operationId '${operationId}' reused with different summary request`);
        }
        const verifiedPaths = inspectSummaryPaths(this.workspace.root, roundId);
        const verified = verifyCommittedSummary(verifiedPaths.targetAbs, current);
        return {
          kind: "idempotent",
          result: {
            locator: current,
            markdown: verified.markdown,
          },
        };
      }

      const currentVersion = current ? current.version : 0;
      if (expectedVersion !== currentVersion) {
        throw new RoundSummaryError(
          "STALE_VERSION",
          `expectedVersion ${expectedVersion} does not match current version ${currentVersion}`,
        );
      }

      if (current) {
        const verified = verifyCommittedSummary(prePaths.targetAbs, current);
        if (current.result !== summary.result) {
          throw new RoundSummaryError("REQUEST_CONFLICT", "cannot alter conclusion result across versions");
        }
        if (!summary.importantDefects.startsWith(verified.summary.importantDefects)) {
          throw new RoundSummaryError("REQUEST_CONFLICT", "cannot remove prior importantDefects entries");
        }
        if (!summary.limitations.startsWith(verified.summary.limitations)) {
          throw new RoundSummaryError("REQUEST_CONFLICT", "cannot remove prior limitations entries");
        }
      } else {
        if (prePaths.targetExists) {
          throw new RoundSummaryError("IDENTITY_MISMATCH", "unexpected summary file exists without current locator");
        }
      }

      const tempFileName = `.${roundId}.${randomUUID()}.tmp`;
      const pending: StoredPendingSummary = {
        schemaVersion: 1,
        projectId,
        taskId,
        roundId,
        operationId,
        requestFingerprint,
        expectedVersion,
        nextVersion: currentVersion + 1,
        previousHash: current ? current.contentHash : null,
        targetPath: prePaths.targetRel,
        tempPath: `${prePaths.summariesDirRel}/${tempFileName}`,
        targetHash,
        result: summary.result,
        markdown,
        ownerPid: process.pid,
        ownerToken: randomUUID(),
        createdAt: now(),
      };

      this.workspace.db
        .prepare("INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?)")
        .run(`${SUMMARY_PENDING_PREFIX}${roundId}`, requestFingerprint, JSON.stringify(pending));

      return {
        kind: "pending",
        pending,
        tempAbs: join(prePaths.summariesDirAbs, tempFileName),
      };
    });

    if (step1.kind === "idempotent") {
      return step1.result;
    }

    const { pending, tempAbs } = step1;
    const tempName = tempNameFromRelPath(pending.tempPath, roundId);
    activeInProcessOwners.add(pending.ownerToken);

    try {
      parsedOptions.onStage?.("journal_persisted");

      const dirCheck = inspectSummaryPaths(this.workspace.root, roundId, tempName);
      if (!dirCheck.summariesExists) {
        fs.mkdirSync(dirCheck.summariesDirAbs, { recursive: true });
      }
      const afterDirCheck = inspectSummaryPaths(this.workspace.root, roundId, tempName);

      fs.writeFileSync(afterDirCheck.tempAbs!, markdownBytes, { flag: "wx" });
      parsedOptions.onStage?.("temp_written");

      const preReplaceCheck = verifyPreRenameBoundary(
        this.workspace,
        roundRow,
        pending,
        pending.ownerToken,
        tempName,
      );

      fs.renameSync(preReplaceCheck.tempAbs!, preReplaceCheck.targetAbs);
      parsedOptions.onStage?.("file_replaced");

      const committedLocator: SummaryLocator = {
        projectId: pending.projectId,
        taskId: pending.taskId,
        roundId: pending.roundId,
        version: pending.nextVersion,
        path: pending.targetPath,
        contentHash: pending.targetHash,
        result: pending.result,
        lastOperationId: pending.operationId,
        requestFingerprint: pending.requestFingerprint,
      };

      runWriteTransaction(this.workspace, () => {
        verifyPreCommitBoundary(this.workspace, roundRow, pending, committedLocator, pending.ownerToken);

        this.workspace.db
          .prepare(
            "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
              "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
          )
          .run(`${SUMMARY_CURRENT_PREFIX}${roundId}`, pending.targetHash, JSON.stringify(committedLocator));
      });

      parsedOptions.onStage?.("locator_committed");

      runWriteTransaction(this.workspace, () => {
        const livePendingRow = readOptionalRow(this.workspace, `${SUMMARY_PENDING_PREFIX}${roundId}`);
        if (livePendingRow) {
          const livePending = parsePendingRow(livePendingRow, this.workspace, roundRow);
          if (livePending.ownerToken === pending.ownerToken) {
            this.workspace.db
              .prepare("DELETE FROM requests WHERE key = ?")
              .run(`${SUMMARY_PENDING_PREFIX}${roundId}`);
          }
        }
      });

      try {
        if (fs.existsSync(tempAbs)) {
          fs.rmSync(tempAbs, { force: true });
        }
      } catch {
        /* temp already renamed away */
      }

      return {
        locator: committedLocator,
        markdown,
      };
    } finally {
      activeInProcessOwners.delete(pending.ownerToken);
    }
  }

  recoverSummary(input: RecoverSummaryRequest, options?: WriteSummaryOptions): SummaryResult {
    this.workspace.assertWritable("RoundSummaryStore.recoverSummary");
    assertExactKeys(input, ["projectId", "roundId", "operationId"], "recoverSummary request");
    const projectId = assertStrictId(input.projectId, "projectId");
    const roundId = assertStrictId(input.roundId, "roundId");
    const operationId = assertStrictId(input.operationId, "operationId");
    const parsedOptions = parseOptions(options);

    assertWorkspaceValid(this.workspace);
    if (projectId !== this.workspace.projectId) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", `projectId '${projectId}' does not match bound workspace`);
    }
    const roundRow = readRoundRow(this.workspace, roundId);
    inspectSummaryPaths(this.workspace.root, roundId);

    const pendingRow = readOptionalRow(this.workspace, `${SUMMARY_PENDING_PREFIX}${roundId}`);
    const currentRow = readOptionalRow(this.workspace, `${SUMMARY_CURRENT_PREFIX}${roundId}`);

    if (!pendingRow) {
      if (!currentRow) {
        throw new RoundSummaryError("NOT_FOUND", `no summary or pending operation exists for round '${roundId}'`);
      }
      const current = parseLocatorRow(currentRow, this.workspace, roundRow);
      if (current.lastOperationId !== operationId) {
        throw new RoundSummaryError(
          "REQUEST_CONFLICT",
          `operationId '${operationId}' does not match committed summary operation '${current.lastOperationId}'`,
        );
      }
      const safePaths = inspectSummaryPaths(this.workspace.root, roundId);
      const verified = verifyCommittedSummary(safePaths.targetAbs, current);
      return {
        locator: current,
        markdown: verified.markdown,
      };
    }

    const pending = parsePendingRow(pendingRow, this.workspace, roundRow);
    if (pending.operationId !== operationId) {
      throw new RoundSummaryError(
        "REQUEST_CONFLICT",
        `pending summary for round '${roundId}' belongs to operation '${pending.operationId}'`,
      );
    }
    if (isPendingOwnerAlive(pending)) {
      throw new RoundSummaryError("RESOURCE_BUSY", `pending summary writer for round '${roundId}' is still active`);
    }

    const current = currentRow ? parseLocatorRow(currentRow, this.workspace, roundRow) : null;
    const isBeforeCommit =
      (pending.expectedVersion === 0 && current === null) ||
      (current !== null &&
        current.version === pending.expectedVersion &&
        current.contentHash === pending.previousHash);
    const isAfterCommit =
      current !== null &&
      current.version === pending.nextVersion &&
      current.contentHash === pending.targetHash &&
      current.result === pending.result &&
      current.lastOperationId === pending.operationId &&
      current.requestFingerprint === pending.requestFingerprint;

    if (!isBeforeCommit && !isAfterCommit) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", "pending summary disagrees with current locator state");
    }

    const tempName = tempNameFromRelPath(pending.tempPath, roundId);
    const recPaths = inspectSummaryPaths(this.workspace.root, roundId, tempName);
    const initialTargetDisk = readDiskTargetOptional(recPaths.targetAbs);

    const preTargetHasNewBytes = initialTargetDisk !== null && initialTargetDisk.hash === pending.targetHash;
    const preTargetAtExpectedPrevious =
      (pending.previousHash === null && initialTargetDisk === null) ||
      (pending.previousHash !== null && initialTargetDisk !== null && initialTargetDisk.hash === pending.previousHash);

    if (isAfterCommit) {
      if (!preTargetHasNewBytes) {
        throw new RoundSummaryError("IDENTITY_MISMATCH", "committed summary target is missing or modified");
      }
    } else if (!preTargetHasNewBytes && !preTargetAtExpectedPrevious) {
      throw new RoundSummaryError("IDENTITY_MISMATCH", "summary target file does not match expected pre-write state");
    }

    const committedLocator: SummaryLocator = {
      projectId: pending.projectId,
      taskId: pending.taskId,
      roundId: pending.roundId,
      version: pending.nextVersion,
      path: pending.targetPath,
      contentHash: pending.targetHash,
      result: pending.result,
      lastOperationId: pending.operationId,
      requestFingerprint: pending.requestFingerprint,
    };

    const claimToken = randomUUID();
    const claimedPending = runWriteTransaction(this.workspace, () => {
      const checkPendingRow = readOptionalRow(this.workspace, `${SUMMARY_PENDING_PREFIX}${roundId}`);
      if (!checkPendingRow) {
        return null;
      }
      const latestPending = parsePendingRow(checkPendingRow, this.workspace, roundRow);
      if (latestPending.operationId !== operationId) {
        throw new RoundSummaryError(
          "REQUEST_CONFLICT",
          `pending summary for round '${roundId}' belongs to operation '${latestPending.operationId}'`,
        );
      }
      if (isPendingOwnerAlive(latestPending)) {
        throw new RoundSummaryError("RESOURCE_BUSY", `pending summary writer for round '${roundId}' is still active`);
      }
      const nextPending: StoredPendingSummary = {
        ...latestPending,
        ownerPid: process.pid,
        ownerToken: claimToken,
      };
      this.workspace.db
        .prepare("UPDATE requests SET result = ? WHERE key = ?")
        .run(JSON.stringify(nextPending), `${SUMMARY_PENDING_PREFIX}${roundId}`);
      return nextPending;
    });

    if (!claimedPending) {
      const refreshedCurrentRow = readOptionalRow(this.workspace, `${SUMMARY_CURRENT_PREFIX}${roundId}`);
      if (!refreshedCurrentRow) {
        throw new RoundSummaryError("NOT_FOUND", `no summary exists for round '${roundId}'`);
      }
      const refreshedCurrent = parseLocatorRow(refreshedCurrentRow, this.workspace, roundRow);
      if (refreshedCurrent.lastOperationId !== operationId) {
        throw new RoundSummaryError(
          "REQUEST_CONFLICT",
          `operationId '${operationId}' does not match committed summary operation '${refreshedCurrent.lastOperationId}'`,
        );
      }
      const verified = verifyCommittedSummary(recPaths.targetAbs, refreshedCurrent);
      return { locator: refreshedCurrent, markdown: verified.markdown };
    }

    activeInProcessOwners.add(claimToken);
    try {
      const targetDisk = readDiskTargetOptional(recPaths.targetAbs);
      const targetHasNewBytes = targetDisk !== null && targetDisk.hash === claimedPending.targetHash;
      const targetAtExpectedPrevious =
        (claimedPending.previousHash === null && targetDisk === null) ||
        (claimedPending.previousHash !== null && targetDisk !== null && targetDisk.hash === claimedPending.previousHash);

      if (isAfterCommit) {
        if (!targetHasNewBytes) {
          throw new RoundSummaryError("IDENTITY_MISMATCH", "committed summary target is missing or modified");
        }
        verifyCommittedSummary(recPaths.targetAbs, committedLocator);
        runWriteTransaction(this.workspace, () => {
          const checkCurrentRow = readOptionalRow(this.workspace, `${SUMMARY_CURRENT_PREFIX}${roundId}`);
          const checkCurrent = checkCurrentRow ? parseLocatorRow(checkCurrentRow, this.workspace, roundRow) : null;
          if (!isLiveCurrentSameOperationCommitted(checkCurrent, committedLocator)) {
            throw new RoundSummaryError("IDENTITY_MISMATCH", "committed summary locator changed before cleanup");
          }
          const checkPendingRow = readOptionalRow(this.workspace, `${SUMMARY_PENDING_PREFIX}${roundId}`);
          if (!checkPendingRow) return;
          const checkPending = parsePendingRow(checkPendingRow, this.workspace, roundRow);
          if (checkPending.ownerToken !== claimToken || checkPending.ownerPid !== process.pid) {
            throw new RoundSummaryError("RESOURCE_BUSY", "pending summary ownership changed concurrently");
          }
          this.workspace.db.prepare("DELETE FROM requests WHERE key = ?").run(`${SUMMARY_PENDING_PREFIX}${roundId}`);
        });
        if (recPaths.tempAbs && fs.existsSync(recPaths.tempAbs)) {
          fs.rmSync(recPaths.tempAbs, { force: true });
        }
        return { locator: committedLocator, markdown: claimedPending.markdown };
      }

      if (!targetHasNewBytes && !targetAtExpectedPrevious) {
        throw new RoundSummaryError("IDENTITY_MISMATCH", "summary target file does not match expected pre-write state");
      }

      if (targetAtExpectedPrevious) {
        if (!recPaths.summariesExists) {
          fs.mkdirSync(recPaths.summariesDirAbs, { recursive: true });
        }
        inspectSummaryPaths(this.workspace.root, roundId, tempName);

        const expectedBytes = Buffer.from(claimedPending.markdown, "utf8");
        let needWriteTemp = true;
        if (recPaths.tempAbs && fs.existsSync(recPaths.tempAbs)) {
          const existingTemp = fs.readFileSync(recPaths.tempAbs);
          if (sha256Bytes(existingTemp) === claimedPending.targetHash) {
            needWriteTemp = false;
          }
        }
        if (needWriteTemp) {
          fs.writeFileSync(recPaths.tempAbs!, expectedBytes);
        }
        parsedOptions.onStage?.("temp_written");

        const preRenamePaths = verifyPreRenameBoundary(
          this.workspace,
          roundRow,
          claimedPending,
          claimToken,
          tempName,
        );
        fs.renameSync(preRenamePaths.tempAbs!, preRenamePaths.targetAbs);
        parsedOptions.onStage?.("file_replaced");
      }

      runWriteTransaction(this.workspace, () => {
        verifyPreCommitBoundary(this.workspace, roundRow, claimedPending, committedLocator, claimToken);

        this.workspace.db
          .prepare(
            "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
              "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
          )
          .run(`${SUMMARY_CURRENT_PREFIX}${roundId}`, claimedPending.targetHash, JSON.stringify(committedLocator));
      });
      parsedOptions.onStage?.("locator_committed");

      runWriteTransaction(this.workspace, () => {
        const livePendingRow = readOptionalRow(this.workspace, `${SUMMARY_PENDING_PREFIX}${roundId}`);
        if (livePendingRow) {
          const livePending = parsePendingRow(livePendingRow, this.workspace, roundRow);
          if (livePending.ownerToken === claimToken) {
            this.workspace.db
              .prepare("DELETE FROM requests WHERE key = ?")
              .run(`${SUMMARY_PENDING_PREFIX}${roundId}`);
          }
        }
      });

      if (recPaths.tempAbs && fs.existsSync(recPaths.tempAbs)) {
        fs.rmSync(recPaths.tempAbs, { force: true });
      }

      return {
        locator: committedLocator,
        markdown: claimedPending.markdown,
      };
    } finally {
      activeInProcessOwners.delete(claimToken);
    }
  }
}
