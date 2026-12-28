import fs from "node:fs";
import { isUtf8 } from "node:buffer";
import { CollaborationError, sha256Hex } from "../collaboration/contracts.ts";
import { checkDelegatedScope } from "../collaboration/delegation-store.ts";
import type { ReviewKind } from "../contracts/review.ts";
import { join, resolve } from "node:path";
import { assertContained, type WorkspaceStore } from "./project-store.ts";
import {
  compareCandidate,
  getCandidate,
  WorkspaceError,
  type CandidateBaseline,
  type CandidateChange,
} from "./candidates.ts";
import { scanCandidateDirectoryFiles } from "./apply-verified.ts";
import { assertApplyPath, candidateApplication } from "./apply-history.ts";

// The operation is also recorded in immutable candidate metadata. Legacy
// copies predate ready_digest and cannot be retrospectively sealed.
export const directCandidateOperation = (id: string) => "direct-build-cand:v2:" + id;

// Hash the complete files, not the rendered (possibly truncated or binary) diff.
// Binding the owner prevents a confirmation from one round authorizing another.
export function reviewDigest(
  kind: ReviewKind,
  id: string,
  candidate: { projectId: string; candidateId: string; baselinePath: string },
  scanned: ReturnType<typeof scanCandidateDirectoryFiles>,
  manifestHash?: string,
): string {
  return sha256Hex(JSON.stringify([
    kind, id, candidate.projectId, candidate.candidateId, manifestHash,
    sha256Hex(fs.readFileSync(candidate.baselinePath)),
    [...scanned.files].map(([path, file]) => [path, file.sha256]), scanned.unsafePaths,
  ]));
}

export type CandidateDiffStatus = "added" | "modified" | "deleted";

export interface CandidateDiffFile {
  path: string;
  status: CandidateDiffStatus;
  binary: boolean;
  truncated: boolean;
  diff: string;
  unavailableReason?: string;
}

export interface CandidateDiffPreview {
  candidateId: string;
  summary: {
    added: number;
    modified: number;
    deleted: number;
  };
  truncated: boolean;
  files: CandidateDiffFile[];
  sourceChanges: CandidateChange[];
  candidateChanges: CandidateChange[];
}

// Only for a linked, read-only revision comparison. The bytes belong to the
// preimage of the adopted revision, never to the live working file.
export type AppliedRevision = { path: string; before: Uint8Array | null; after: string | null };

export interface CandidateDiffPreviewOptions {
  maxTotalBytes?: number;
  maxFileBytes?: number;
  maxFileLines?: number;
  maxInputFileBytes?: number;
  contextLines?: number;
  includeUnscopedCandidateFiles?: boolean;
  reviewOwner?: { kind: ReviewKind; id: string };
  // Internal only. Expand already-listed changes without growing the ordinary
  // preview, its shared byte budget, or the draft sent for revision.
  fullContext?: {
    paths: ReadonlySet<string>;
    only?: boolean;
    digest: string;
    manifestHash?: string;
    appliedRevision?: AppliedRevision;
    collect: (file: CandidateDiffFile, proposed: SafeFileReadResult, applied?: AppliedRevision) => void;
  };
}

const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024;
const DEFAULT_MAX_FILE_BYTES = 32 * 1024;
const DEFAULT_MAX_FILE_LINES = 400;
const DEFAULT_MAX_INPUT_FILE_BYTES = 512 * 1024;
const DEFAULT_CONTEXT_LINES = 3;
const FULL_CONTEXT_LINES = 12_000;
const BINARY_PROBE_BYTES = 8 * 1024;
const MAX_LCS_CELLS = 250_000;

type DiffOp = { type: "equal" | "del" | "add"; line: string };

export interface SafeFileReadResult {
  exists: boolean;
  binary: boolean;
  truncatedInput: boolean;
  text: string;
}

function validateSafeRelativePath(relPath: string): string[] {
  if (
    !relPath ||
    relPath.includes("\\") ||
    relPath.includes("\u0000") ||
    relPath.startsWith("/") ||
    /^[a-zA-Z]:/.test(relPath)
  ) {
    throw new WorkspaceError("PATH_UNSAFE", `unsafe relative path in candidate diff: ${relPath}`);
  }
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new WorkspaceError("PATH_UNSAFE", `unsafe path segment in candidate diff: ${relPath}`);
    }
  }
  return segments;
}

export function readSafeWorkspaceFile(
  rootDir: string,
  relPath: string,
  maxInputFileBytes: number,
  // null requests a strict read of the current file without a prior hash.
  expectedHash?: string | null,
): SafeFileReadResult {
  const segments = validateSafeRelativePath(relPath);
  if (fs.lstatSync(rootDir).isSymbolicLink()) {
    throw new WorkspaceError("PATH_UNSAFE", "workspace root cannot be a symbolic link");
  }
  const rootReal = fs.realpathSync.native(rootDir);
  const fullPath = resolve(rootReal, ...segments);
  try {
    assertContained(rootReal, fullPath);
  } catch (error) {
    throw new WorkspaceError("PATH_UNSAFE", error instanceof Error ? error.message : String(error));
  }

  let current = rootReal;
  const walked: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    walked.push(seg);
    current = join(current, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { exists: false, binary: false, truncatedInput: false, text: "" };
      }
      throw new WorkspaceError("PATH_UNSAFE", `cannot stat path ${relPath}: ${String(error)}`);
    }
    if (st.isSymbolicLink()) {
      throw new WorkspaceError("PATH_UNSAFE", `symbolic link or junction is not allowed: ${walked.join("/")}`);
    }
    const real = fs.realpathSync.native(current);
    const expected = join(rootReal, ...walked);
    if (real !== expected) {
      throw new WorkspaceError("PATH_UNSAFE", `path escapes root or uses reparse point: ${walked.join("/")}`);
    }
    if (i < segments.length - 1) {
      if (!st.isDirectory()) {
        return { exists: false, binary: false, truncatedInput: false, text: "" };
      }
    } else {
      if (!st.isFile()) {
        throw new WorkspaceError("PATH_UNSAFE", `expected regular file at ${relPath}`);
      }
      if (expectedHash !== undefined && st.nlink !== 1) {
        throw new CollaborationError("stale_version", "无法安全核对文件。");
      }
      const totalSize = st.size;
      const toRead = Math.min(totalSize, maxInputFileBytes);
      const fd = fs.openSync(current, "r");
      try {
        if (expectedHash !== undefined) {
          const opened = fs.fstatSync(fd);
          if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== st.dev ||
              opened.ino !== st.ino || opened.size !== totalSize) {
            throw new CollaborationError("stale_version", "无法安全核对文件。");
          }
        }
        // A complete read below already checks the same bytes for NULs.
        const probeSize = totalSize > maxInputFileBytes ? Math.min(totalSize, BINARY_PROBE_BYTES) : 0;
        if (probeSize > 0) {
          const probeBuf = Buffer.allocUnsafe(probeSize);
          const probeRead = fs.readSync(fd, probeBuf, 0, probeSize, 0);
          if (probeBuf.subarray(0, probeRead).includes(0)) {
            return { exists: true, binary: true, truncatedInput: false, text: "" };
          }
        }
        const buf = Buffer.allocUnsafe(toRead);
        let offset = 0;
        while (offset < toRead) {
          const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        const slice = buf.subarray(0, offset);
        if (expectedHash !== undefined && totalSize <= maxInputFileBytes) {
          const final = fs.fstatSync(fd);
          if (offset !== totalSize || final.size !== totalSize || final.nlink !== 1 || final.mtimeMs !== st.mtimeMs ||
              (expectedHash !== null && sha256Hex(slice) !== expectedHash)) {
            throw new CollaborationError("stale_version", "文件已变化，请刷新审查。");
          }
          if (slice.includes(0) || !isUtf8(slice)) {
            return { exists: true, binary: true, truncatedInput: false, text: "" };
          }
        }
        if (slice.subarray(0, Math.min(slice.length, BINARY_PROBE_BYTES)).includes(0)) {
          return { exists: true, binary: true, truncatedInput: false, text: "" };
        }
        return {
          exists: true,
          binary: false,
          truncatedInput: totalSize > maxInputFileBytes,
          text: slice.toString("utf8"),
        };
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return { exists: false, binary: false, truncatedInput: false, text: "" };
}

// Recovery binds both sides to complete, round-trippable text. Never expose
// the live file bytes as a substitute for the lost baseline or as a review.
export function reviewTextDigest(root: string, path: string, expectedHash: string | null): string | undefined {
  assertApplyPath(path);
  const file = readSafeWorkspaceFile(root, path, DEFAULT_MAX_INPUT_FILE_BYTES, expectedHash);
  if (!file.exists || file.binary || file.truncatedInput || /[\x00-\x08\x0e-\x1f]/.test(file.text)) return;
  const lines = file.text.split(/\r\n?|\n/, FULL_CONTEXT_LINES + 2);
  if (lines.length > FULL_CONTEXT_LINES + 1 || (lines.length > FULL_CONTEXT_LINES && lines.at(-1))) return;
  return expectedHash ?? sha256Hex(file.text);
}

function previewBytes(bytes: Uint8Array | null, limit: number): SafeFileReadResult {
  if (bytes === null) return { exists: false, binary: false, truncatedInput: false, text: "" };
  const binary = bytes.subarray(0, BINARY_PROBE_BYTES).includes(0);
  return {
    exists: true, binary, truncatedInput: !binary && bytes.length > limit,
    text: binary ? "" : Buffer.from(bytes.subarray(0, limit)).toString("utf8"),
  };
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

// Bounded Myers search for sparse changes separated by long unchanged runs.
// Limit both the stored frontiers and the total work on repetitive inputs.
function sparseLineOps(a: string[], b: string[]): DiffOp[] | undefined {
  const limit = 128;
  if (Math.abs(a.length - b.length) > limit) return;
  const offset = limit + 1;
  const frontier = new Int32Array(offset * 2 + 1);
  const trace: Int32Array[] = [];
  let remaining = MAX_LCS_CELLS;
  const fromInsertion = (row: Int32Array, k: number, d: number) =>
    k === -d || (k !== d && row[offset + k - 1] < row[offset + k + 1]);
  for (let d = 0; d <= limit; d++) {
    trace.push(frontier.slice());
    for (let k = -d; k <= d; k += 2) {
      if (--remaining < 0) return;
      let x = fromInsertion(frontier, k, d) ? frontier[offset + k + 1] : frontier[offset + k - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        if (--remaining < 0) return;
        x++; y++;
      }
      frontier[offset + k] = x;
      if (x !== a.length || y !== b.length) continue;

      const reversed: DiffOp[] = [];
      for (let edit = d; edit > 0; edit--) {
        const row = trace[edit];
        const diagonal = x - y;
        const insert = fromInsertion(row, diagonal, edit);
        const prevK = diagonal + (insert ? 1 : -1);
        const prevX = row[offset + prevK];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          reversed.push({ type: "equal", line: a[--x] });
          y--;
        }
        if (insert) reversed.push({ type: "add", line: b[--y] });
        else reversed.push({ type: "del", line: a[--x] });
      }
      while (x > 0) reversed.push({ type: "equal", line: a[--x] });
      return reversed.reverse();
    }
  }
}

function computeLineOps(beforeLines: string[], afterLines: string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: "equal", line: beforeLines[i] });
  }

  const midA = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midB = afterLines.slice(prefix, afterLines.length - suffix);
  const m = midA.length;
  const n = midB.length;

  if (m === 0) {
    for (const line of midB) ops.push({ type: "add", line });
  } else if (n === 0) {
    for (const line of midA) ops.push({ type: "del", line });
  } else if (m * n <= MAX_LCS_CELLS) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: "equal", line: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ type: "del", line: midA[i] });
        i += 1;
      } else {
        ops.push({ type: "add", line: midB[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: "del", line: midA[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: "add", line: midB[j] });
      j += 1;
    }
  } else {
    const sparse = sparseLineOps(midA, midB);
    if (sparse) {
      for (const op of sparse) ops.push(op);
    } else {
      for (const line of midA) ops.push({ type: "del", line });
      for (const line of midB) ops.push({ type: "add", line });
    }
  }

  for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
    ops.push({ type: "equal", line: beforeLines[i] });
  }

  return ops;
}

function formatUnifiedDiff(
  relPath: string,
  status: CandidateDiffStatus,
  beforeText: string,
  afterText: string,
  contextLines: number,
): string[] {
  const beforeLines = splitLines(beforeText);
  const afterLines = splitLines(afterText);

  if (status === "added") {
    const out = [`--- /dev/null`, `+++ b/${relPath}`];
    if (afterLines.length > 0) {
      out.push(`@@ -0,0 +1,${afterLines.length} @@`);
      for (const line of afterLines) out.push(`+${line}`);
    }
    return out;
  }

  if (status === "deleted") {
    const out = [`--- a/${relPath}`, `+++ /dev/null`];
    if (beforeLines.length > 0) {
      out.push(`@@ -1,${beforeLines.length} +0,0 @@`);
      for (const line of beforeLines) out.push(`-${line}`);
    }
    return out;
  }

  const ops = computeLineOps(beforeLines, afterLines);
  if (contextLines === Infinity) {
    // Even a line-ending-only change must show the entire file in this view.
    const start = (count: number) => (count ? "1," : "0,") + count;
    return [`--- a/${relPath}`, `+++ b/${relPath}`,
      `@@ -${start(beforeLines.length)} +${start(afterLines.length)} @@`,
      ...ops.map(op => (op.type === "equal" ? " " : op.type === "del" ? "-" : "+") + op.line)];
  }
  const annotated: Array<{ op: DiffOp; oldLine: number; newLine: number }> = [];
  let oldLine = 1;
  let newLine = 1;
  for (const op of ops) {
    annotated.push({ op, oldLine, newLine });
    if (op.type === "equal") {
      oldLine += 1;
      newLine += 1;
    } else if (op.type === "del") {
      oldLine += 1;
    } else {
      newLine += 1;
    }
  }

  const changeIndices: number[] = [];
  for (let i = 0; i < annotated.length; i += 1) {
    if (annotated[i].op.type !== "equal") changeIndices.push(i);
  }
  if (changeIndices.length === 0) {
    return [];
  }

  const hunkRanges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(annotated.length - 1, idx + contextLines);
    const prev = hunkRanges[hunkRanges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunkRanges.push({ start, end });
    }
  }

  const out = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const range of hunkRanges) {
    let oldCount = 0;
    let newCount = 0;
    const first = annotated[range.start];
    for (let i = range.start; i <= range.end; i += 1) {
      const t = annotated[i].op.type;
      if (t === "equal") {
        oldCount += 1;
        newCount += 1;
      } else if (t === "del") {
        oldCount += 1;
      } else {
        newCount += 1;
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine;
    const newStart = newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let i = range.start; i <= range.end; i += 1) {
      const { op } = annotated[i];
      if (op.type === "equal") out.push(` ${op.line}`);
      else if (op.type === "del") out.push(`-${op.line}`);
      else out.push(`+${op.line}`);
    }
  }

  return out;
}

// Preserve CR/LF differences, missing final newlines and whitespace exactly.
// The display diff normally normalizes these. Review evidence cannot do so.
export function completeReviewDiff(path: string, before: string, after: string): string | null {
  const lines = (text: string) => text.split("\n");
  const oldLines = lines(before);
  const newLines = lines(after);
  if (oldLines.length > FULL_CONTEXT_LINES || newLines.length > FULL_CONTEXT_LINES) return null;
  const encode = (values: string[]) => values.map(line => JSON.stringify(line)).join("\n");
  return formatUnifiedDiff(path, "modified", encode(oldLines), encode(newLines), 3).join("\n");
}

function truncateDiffLines(
  lines: string[],
  maxLines: number,
  maxBytes: number,
): { diff: string; truncated: boolean; bytes: number } {
  const marker = "... (diff truncated)";
  const markerBytes = Buffer.byteLength(`\n${marker}`, "utf8");
  const kept: string[] = [];
  let usedBytes = 0;
  let truncated = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (kept.length >= maxLines) {
      truncated = true;
      break;
    }
    const line = lines[i];
    const lineBytes = Buffer.byteLength(kept.length > 0 ? `\n${line}` : line, "utf8");
    const reserve = i < lines.length - 1 ? markerBytes : 0;
    if (usedBytes + lineBytes + reserve > maxBytes) {
      truncated = true;
      break;
    }
    kept.push(line);
    usedBytes += lineBytes;
  }

  if (truncated) {
    if (kept.length === 0) {
      if (Buffer.byteLength(marker, "utf8") <= maxBytes) {
        return { diff: marker, truncated: true, bytes: Buffer.byteLength(marker, "utf8") };
      }
      return { diff: "", truncated: true, bytes: 0 };
    }
    const diff = `${kept.join("\n")}\n${marker}`;
    return { diff, truncated: true, bytes: Buffer.byteLength(diff, "utf8") };
  }

  const diff = kept.join("\n");
  return { diff, truncated: false, bytes: Buffer.byteLength(diff, "utf8") };
}

function mapOperationToStatus(operation: CandidateChange["operation"]): CandidateDiffStatus {
  if (operation === "add") return "added";
  if (operation === "delete") return "deleted";
  return "modified";
}

function fullContextFile(path: string, status: CandidateDiffStatus, before: SafeFileReadResult,
    after: SafeFileReadResult): CandidateDiffFile {
  const file = { path, status, binary: before.binary || after.binary, truncated: false, diff: "" };
  if (file.binary) return file;
  if (before.exists !== (status !== "added") || after.exists !== (status !== "deleted")) {
    throw new CollaborationError("stale_version", "文件已变化，请刷新审查。");
  }
  const tooLarge = { ...file, truncated: true, unavailableReason: "文件过大，无法显示完整内容。请查看差异片段。" };
  if (before.truncatedInput || after.truncatedInput) return tooLarge;
  for (const { text } of [before, after]) {
    let lines = 0;
    for (const _ of text.matchAll(/\r\n?|\n/g)) if (++lines > FULL_CONTEXT_LINES) return tooLarge;
  }
  const lines = formatUnifiedDiff(path, status, before.text, after.text, Infinity);
  return lines.length > FULL_CONTEXT_LINES + 3 ? tooLarge : { ...file, diff: lines.join("\n") };
}

// Called only after the owner and both digests have been checked. Unlike a
// revision comparison, the left side is the current working file.
export function conflictFileDiff(path: string, project: string, liveHash: string, copy: string, proposalHash: string) {
  assertApplyPath(path);
  const live = readSafeWorkspaceFile(project, path, DEFAULT_MAX_INPUT_FILE_BYTES, liveHash);
  const proposal = readSafeWorkspaceFile(copy, path, DEFAULT_MAX_INPUT_FILE_BYTES, proposalHash);
  return fullContextFile(path, "modified", live, proposal);
}

// Compare the two verified proposed versions, never a reconstructed patch or the live project.
export function revisionDiff(path: string, before: SafeFileReadResult, after: SafeFileReadResult) {
  if (!before.exists && !after.exists) {
    return { unchanged: true, file: { path, status: "deleted" as const, binary: false, truncated: false, diff: "" } };
  }
  const status = !before.exists ? "added" : !after.exists ? "deleted" : "modified";
  const file = fullContextFile(path, status, before, after);
  const unchanged = !file.binary && !file.truncated && status === "modified" && before.text === after.text;
  return { unchanged, file };
}

export async function buildCandidateDiffPreview(
  store: WorkspaceStore,
  candidateId: string,
  options: CandidateDiffPreviewOptions = {},
): Promise<CandidateDiffPreview> {
  const maxTotalBytes = Math.max(1024, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
  const maxFileBytes = Math.max(512, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const maxFileLines = Math.max(10, options.maxFileLines ?? DEFAULT_MAX_FILE_LINES);
  const maxInputFileBytes = Math.max(1024, options.maxInputFileBytes ?? DEFAULT_MAX_INPUT_FILE_BYTES);
  const contextLines = Math.max(0, options.contextLines ?? DEFAULT_CONTEXT_LINES);

  const record = await getCandidate(store, candidateId);
  checkDelegatedScope(store, record);
  const comparison = await compareCandidate(store, candidateId);
  const application = candidateApplication(store, record.candidateId, options.reviewOwner);
  const baseline = JSON.parse(fs.readFileSync(record.baselinePath, "utf8")) as CandidateBaseline;
  const baselineMap = new Map(baseline.entries.map(entry => [entry.path, entry]));
  const sourceChanges = new Set(comparison.sourceChanges.map(change => change.path));
  const scanned = options.includeUnscopedCandidateFiles || application
    ? scanCandidateDirectoryFiles(record.sourcePath) : undefined;
  const full = options.fullContext;
  const owner = options.reviewOwner;
  if (full && (!owner || !scanned || reviewDigest(owner.kind, owner.id, record, scanned, full.manifestHash) !== full.digest)) {
    throw new CollaborationError("stale_version", "候选内容已变化，请刷新审查。");
  }
  let effectiveCandidateChanges = comparison.candidateChanges;
  if (scanned && options.includeUnscopedCandidateFiles) {
    const allPaths = Array.from(new Set([...baselineMap.keys(), ...scanned.files.keys()])).sort();
    const merged: CandidateChange[] = [];
    for (const relPath of allPaths) {
      const base = baselineMap.get(relPath);
      const cur = scanned.files.get(relPath);
      if (base && !cur) {
        merged.push({ path: relPath, operation: "delete" });
      } else if (!base && cur) {
        merged.push({ path: relPath, operation: "add" });
      } else if (base && cur && (base.sha256 !== cur.sha256 || base.bytes !== cur.bytes)) {
        merged.push({ path: relPath, operation: "modify" });
      }
    }
    effectiveCandidateChanges = merged;
  }
  if (application?.paths.size && scanned) {
    // A changed (or deleted) candidate must not silently rewrite history.
    // Partial writes also need previews of files not yet committed.
    const byPath = new Map(effectiveCandidateChanges.map(change => [change.path, change]));
    const paths = application.applied ? [...application.paths] : [...new Set([...byPath.keys(), ...application.paths])];
    effectiveCandidateChanges = paths.sort().map(path => byPath.get(path) ?? ({
      path, operation: !baselineMap.has(path) ? "add" : !scanned.files.has(path) ? "delete" : "modify",
    }));
  }

  const summary = { added: 0, modified: 0, deleted: 0 };
  const files: CandidateDiffFile[] = [];
  let totalDiffBytes = 0;
  let anyTruncated = false;

  for (const change of effectiveCandidateChanges) {
    const expand = full?.paths.has(change.path);
    if (full?.only && !expand) continue;
    let before: SafeFileReadResult;
    let unavailableReason: string | undefined;
    let applied: AppliedRevision | undefined;
    const revision = full?.appliedRevision;
    if (application && (application.applied || application.paths.has(change.path))) {
      try {
        const prior = application.read(change.path, baselineMap.get(change.path)?.sha256 ?? null);
        change.operation = prior.before === null ? "add" : prior.after === null ? "delete" : "modify";
        if (prior.after !== (scanned?.files.get(change.path)?.sha256 ?? null) || scanned?.unsafePaths.includes(change.path)) {
          unavailableReason = "候选文件与采纳时不同，无法还原历史差异。";
        } else if (expand && application.applied) applied = { path: change.path, ...prior };
        before = previewBytes(prior.before, maxInputFileBytes);
        if (expand && prior.before && !before.truncatedInput && (prior.before.includes(0) || !isUtf8(prior.before))) {
          before.binary = true;
        }
      } catch {
        unavailableReason = "采纳前快照缺失或校验失败，无法还原历史差异。";
        before = previewBytes(null, maxInputFileBytes);
      }
    } else if (revision && full?.only && expand && revision.path === change.path) {
      const hash = revision.before === null ? null : sha256Hex(revision.before);
      if (hash !== (baselineMap.get(change.path)?.sha256 ?? null)) {
        throw new CollaborationError("stale_version", "返修采纳前的快照与上轮文件基线不同。");
      }
      before = previewBytes(revision.before, maxInputFileBytes);
      if (revision.before && !before.truncatedInput && (revision.before.includes(0) || !isUtf8(revision.before))) {
        before.binary = true;
      }
    } else if (change.operation === "add") {
      before = previewBytes(null, maxInputFileBytes);
    } else if (sourceChanges.has(change.path)) {
      unavailableReason = "项目中的原文件已变化，无法核对原始差异。";
      before = previewBytes(null, maxInputFileBytes);
    } else {
      before = readSafeWorkspaceFile(store.root, change.path, maxInputFileBytes,
        expand ? baselineMap.get(change.path)?.sha256 : undefined);
    }
    const status = mapOperationToStatus(change.operation);
    summary[status] += 1;
    if (unavailableReason) {
      files.push({ path: change.path, status, binary: false, truncated: false, diff: "", unavailableReason });
      continue;
    }

    const after =
      status === "deleted"
        ? { exists: false, binary: false, truncatedInput: false, text: "" }
        : readSafeWorkspaceFile(record.sourcePath, change.path, maxInputFileBytes,
          expand ? scanned?.files.get(change.path)?.sha256 : undefined);

    if (expand && full) {
      const file = fullContextFile(change.path, status, before, after);
      full.collect(file, after, applied);
      if (full.only) {
        files.push(file);
        continue;
      }
    }

    if (before.binary || after.binary) {
      files.push({
        path: change.path,
        status,
        binary: true,
        truncated: false,
        diff: "",
      });
      continue;
    }

    const remainingTotal = Math.max(0, maxTotalBytes - totalDiffBytes);
    if (remainingTotal === 0) {
      anyTruncated = true;
      files.push({
        path: change.path,
        status,
        binary: false,
        truncated: true,
        diff: "",
      });
      continue;
    }

    const rawLines = formatUnifiedDiff(change.path, status, before.text, after.text, contextLines);
    const budgetForFile = Math.min(maxFileBytes, remainingTotal);
    const result = truncateDiffLines(rawLines, maxFileLines, budgetForFile);
    const fileTruncated = result.truncated || before.truncatedInput || after.truncatedInput;
    if (fileTruncated) {
      anyTruncated = true;
    }
    totalDiffBytes += result.bytes;

    files.push({
      path: change.path,
      status,
      binary: false,
      truncated: fileTruncated,
      diff: result.diff,
    });
  }

  return {
    candidateId: record.candidateId,
    summary,
    truncated: anyTruncated,
    files,
    sourceChanges: comparison.sourceChanges,
    candidateChanges: effectiveCandidateChanges,
  };
}
