import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  type DevelopmentApplyHookContext,
  type DevelopmentApplyStage,
  type DevelopmentConflictEntry,
  type DevelopmentSubmittedFile,
  sha256Hex,
  validateRelativeFilePath,
} from "../collaboration/contracts.ts";
import {
  type BaselineFileEntry,
  type CandidateBaseline,
  getCandidate,
} from "./candidates.ts";
import { assertContained, type WorkspaceStore } from "./project-store.ts";

export interface ApplyVerifiedRequest {
  roundId: string;
  candidateId: string;
  manifestHash: string;
  paths: Array<{ path: string; operation: "add" | "modify" }>;
  verifiedFiles: DevelopmentSubmittedFile[];
  committedPaths: string[];
  beforeFileWrite?: (path: string, before: string | null, after: string) => void;
  onDurableFileCommit: (path: string, committedPaths: string[]) => void;
}

export interface ApplyVerifiedOptions {
  onDevelopmentApplyStage?: (
    stage: DevelopmentApplyStage,
    context: DevelopmentApplyHookContext,
  ) => void | Promise<void>;
}

export interface ApplyVerifiedOutcome {
  ok: boolean;
  conflicts: DevelopmentConflictEntry[];
  committedPaths: string[];
}

function lstatOptional(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function hasUnsafeAncestor(rootDir: string, targetAbs: string): boolean {
  const rel = relative(rootDir, targetAbs);
  if (!rel || rel.startsWith("..") || rel.includes(":")) {
    return true;
  }
  const parts = rel.split(/[\\/]/).filter(Boolean);
  let cur = resolve(rootDir);
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = join(cur, parts[i]);
    const st = lstatOptional(cur);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return true;
    }
  }
  return false;
}

export function scanCandidateDirectoryFiles(rootDir: string): {
  files: Map<string, { bytes: number; sha256: string }>;
  unsafePaths: string[];
} {
  const files = new Map<string, { bytes: number; sha256: string }>();
  const unsafePaths: string[] = [];

  const walk = (absDir: string, relPrefix: string) => {
    const entries = fs.readdirSync(absDir).sort();
    for (const name of entries) {
      if (name === ".git" || name === ".personal-agent" || name === "node_modules") {
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const absPath = join(absDir, name);
      const st = lstatOptional(absPath);
      if (!st || st.isSymbolicLink()) {
        unsafePaths.push(relPath);
        continue;
      }
      if (st.isDirectory()) {
        walk(absPath, relPath);
      } else if (st.isFile()) {
        const buf = fs.readFileSync(absPath);
        files.set(relPath, {
          bytes: buf.length,
          sha256: sha256Hex(buf),
        });
      } else {
        unsafePaths.push(relPath);
      }
    }
  };

  if (fs.existsSync(rootDir)) {
    walk(rootDir, "");
  }
  return { files, unsafePaths };
}

function inspectTargetConflict(
  workspaceRoot: string,
  entry: { path: string; operation: "add" | "modify" },
  baselineMap: Map<string, BaselineFileEntry>,
): DevelopmentConflictEntry | null {
  const targetAbs = resolve(workspaceRoot, entry.path);
  try {
    assertContained(workspaceRoot, targetAbs);
  } catch {
    return { path: entry.path, operation: entry.operation, reason: "path_escape" };
  }
  if (hasUnsafeAncestor(workspaceRoot, targetAbs)) {
    return { path: entry.path, operation: entry.operation, reason: "unsafe_ancestor" };
  }

  const st = lstatOptional(targetAbs);
  if (st) {
    if (st.isSymbolicLink()) {
      return { path: entry.path, operation: entry.operation, reason: "symlink_or_junction" };
    }
    if (st.isDirectory()) {
      return { path: entry.path, operation: entry.operation, reason: "is_directory" };
    }
    if (!st.isFile()) {
      return { path: entry.path, operation: entry.operation, reason: "invalid_target_type" };
    }
    if (entry.operation === "add") {
      return { path: entry.path, operation: entry.operation, reason: "path_occupied" };
    }
    const baseEntry = baselineMap.get(entry.path);
    if (!baseEntry) {
      return { path: entry.path, operation: entry.operation, reason: "missing_baseline_entry" };
    }
    const curBytes = fs.readFileSync(targetAbs);
    const curSha = sha256Hex(curBytes);
    if (curBytes.length !== baseEntry.bytes || curSha !== baseEntry.sha256) {
      return { path: entry.path, operation: entry.operation, reason: "source_modified" };
    }
    return null;
  }

  if (entry.operation === "modify") {
    return { path: entry.path, operation: entry.operation, reason: "source_missing" };
  }
  return null;
}

export async function applyVerifiedCandidate(
  workspace: WorkspaceStore,
  request: ApplyVerifiedRequest,
  options: ApplyVerifiedOptions = {},
): Promise<ApplyVerifiedOutcome> {
  workspace.assertWritable("applyVerifiedCandidate");
  const candidate = await getCandidate(workspace, request.candidateId);
  if (candidate.materialsCleaned || !fs.existsSync(candidate.sourcePath) || !fs.existsSync(candidate.baselinePath)) {
    return {
      ok: false,
      conflicts: request.paths.map((p) => ({
        path: p.path,
        operation: p.operation,
        reason: "candidate_unavailable",
      })),
      committedPaths: [...request.committedPaths],
    };
  }

  const baseline = JSON.parse(fs.readFileSync(candidate.baselinePath, "utf8")) as CandidateBaseline;
  const baselineMap = new Map<string, BaselineFileEntry>();
  for (const entry of baseline.entries) {
    baselineMap.set(entry.path, entry);
  }

  const verifiedMap = new Map<string, DevelopmentSubmittedFile>();
  for (const vf of request.verifiedFiles) {
    verifiedMap.set(vf.path, vf);
  }

  const committedSet = new Set<string>(request.committedPaths);
  const conflicts: DevelopmentConflictEntry[] = [];
  const candidatePayloads = new Map<string, Buffer>();

  // 1. Verify candidate files have not drifted since independent verification
  const scannedCandidate = scanCandidateDirectoryFiles(candidate.sourcePath);
  for (const unsafe of scannedCandidate.unsafePaths) {
    conflicts.push({ path: unsafe, operation: "modify", reason: "candidate_unsafe_path" });
  }
  const authorizedPathSet = new Set(request.paths.map((p) => p.path));
  for (const [relPath, fileInfo] of scannedCandidate.files.entries()) {
    if (!authorizedPathSet.has(relPath)) {
      const base = baselineMap.get(relPath);
      if (!base || base.sha256 !== fileInfo.sha256 || base.bytes !== fileInfo.bytes) {
        conflicts.push({ path: relPath, operation: "add", reason: "candidate_unauthorized_file" });
      }
    }
  }

  for (const entry of request.paths) {
    validateRelativeFilePath(entry.path, "apply.path");
    const vf = verifiedMap.get(entry.path);
    if (!vf || vf.operation !== entry.operation) {
      conflicts.push({ path: entry.path, operation: entry.operation, reason: "unverified_path" });
      continue;
    }
    const candFileAbs = resolve(candidate.sourcePath, entry.path);
    try {
      assertContained(candidate.sourcePath, candFileAbs);
    } catch {
      conflicts.push({ path: entry.path, operation: entry.operation, reason: "candidate_path_escape" });
      continue;
    }
    const candStat = lstatOptional(candFileAbs);
    if (!candStat || candStat.isSymbolicLink() || !candStat.isFile()) {
      conflicts.push({ path: entry.path, operation: entry.operation, reason: "candidate_file_missing" });
      continue;
    }
    const buf = fs.readFileSync(candFileAbs);
    if (sha256Hex(buf) !== vf.sha256) {
      conflicts.push({ path: entry.path, operation: entry.operation, reason: "candidate_drift" });
      continue;
    }
    candidatePayloads.set(entry.path, buf);
  }

  // 2. Whole-group preflight on workspace.root before writing any remaining files
  for (const entry of request.paths) {
    if (committedSet.has(entry.path)) {
      // Already committed by an earlier interrupted attempt of the same applyRequestId:
      // verify it wasn't externally tampered with, and do not rewrite it.
      const targetAbs = resolve(workspace.root, entry.path);
      const st = lstatOptional(targetAbs);
      const vf = verifiedMap.get(entry.path);
      if (!st || st.isSymbolicLink() || !st.isFile() || !vf) {
        conflicts.push({ path: entry.path, operation: entry.operation, reason: "committed_target_corrupted" });
      } else {
        const curSha = sha256Hex(fs.readFileSync(targetAbs));
        if (curSha !== vf.sha256) {
          conflicts.push({ path: entry.path, operation: entry.operation, reason: "committed_target_modified" });
        }
      }
      continue;
    }

    const conflict = inspectTargetConflict(workspace.root, entry, baselineMap);
    if (conflict) {
      conflicts.push(conflict);
    }
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      conflicts,
      committedPaths: [...committedSet],
    };
  }

  // 3. Re-verify each remaining target right before atomic write, persist progress, and invoke stage seam
  for (const entry of request.paths) {
    if (committedSet.has(entry.path)) {
      continue;
    }
    const recheck = inspectTargetConflict(workspace.root, entry, baselineMap);
    if (recheck) {
      return {
        ok: false,
        conflicts: [recheck],
        committedPaths: [...committedSet],
      };
    }
    const payload = candidatePayloads.get(entry.path)!;
    const vf = verifiedMap.get(entry.path)!;
    const candFileAbs = resolve(candidate.sourcePath, entry.path);
    const liveCandBytes = fs.readFileSync(candFileAbs);
    if (sha256Hex(liveCandBytes) !== vf.sha256) {
      return {
        ok: false,
        conflicts: [{ path: entry.path, operation: entry.operation, reason: "candidate_drift" }],
        committedPaths: [...committedSet],
      };
    }

    const targetAbs = resolve(workspace.root, entry.path);
    const parentDir = dirname(targetAbs);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    if (hasUnsafeAncestor(workspace.root, targetAbs)) {
      return {
        ok: false,
        conflicts: [{ path: entry.path, operation: entry.operation, reason: "unsafe_ancestor" }],
        committedPaths: [...committedSet],
      };
    }

    request.beforeFileWrite?.(entry.path,
      entry.operation === "add" ? null : baselineMap.get(entry.path)!.sha256, vf.sha256);
    if (entry.operation === "add") {
      try {
        fs.writeFileSync(targetAbs, payload, { flag: "wx" });
      } catch {
        return {
          ok: false,
          conflicts: [{ path: entry.path, operation: entry.operation, reason: "path_occupied" }],
          committedPaths: [...committedSet],
        };
      }
    } else {
      const tmpPath = `${targetAbs}.pa-apply-${randomUUID()}.tmp`;
      fs.writeFileSync(tmpPath, payload, { flag: "wx" });
      fs.renameSync(tmpPath, targetAbs);
    }

    committedSet.add(entry.path);
    request.onDurableFileCommit(entry.path, [...committedSet]);

    if (options.onDevelopmentApplyStage) {
      await options.onDevelopmentApplyStage("after_file_commit", {
        path: entry.path,
        roundId: request.roundId,
      });
    }
  }

  return {
    ok: true,
    conflicts: [],
    committedPaths: [...committedSet],
  };
}
