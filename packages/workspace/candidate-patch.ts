import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const MAX_PATCH_FILE_BYTES = 256 * 1024;
export const MAX_PATCH_PROPOSAL_BYTES = 1024 * 1024;

export interface TrustedCandidatePatchRule {
  path: string;
  operation: "add" | "modify" | string;
  baseSha256: string | null;
}

export interface TrustedCandidatePatchContext {
  projectId: string;
  roundId: string;
  candidateId: string;
  manifestHash: string;
  requestId: string;
  candidateRoot: string;
  paths: TrustedCandidatePatchRule[];
}

export interface CandidatePatchFileEntry {
  path: string;
  operation: "add" | "modify";
  baseSha256: string | null;
  content: string;
}

export interface CandidatePatchProposal {
  projectId: string;
  roundId: string;
  candidateId: string;
  manifestHash: string;
  requestId: string;
  files: CandidatePatchFileEntry[];
}

export interface AppliedCandidatePatchResult {
  proposalSha256: string;
  files: Array<{ path: string; operation: "add" | "modify"; sha256: string; bytes: number }>;
}

export interface CandidatePatchHooks {
  onStage?: (stage: "after_stage" | "after_file_commit", detail: { path?: string }) => void | Promise<void>;
}

function sha256Bytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertNoDuplicateJsonKeys(raw: string): void {
  let i = 0;
  const len = raw.length;
  const skipWs = () => {
    while (i < len && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\r" || raw[i] === "\n")) {
      i += 1;
    }
  };
  const parseString = (): string => {
    if (raw[i] !== '"') throw new Error("expected JSON string");
    i += 1;
    let out = "";
    while (i < len) {
      const ch = raw[i];
      if (ch === '"') {
        i += 1;
        return out;
      }
      if (ch === "\\") {
        i += 1;
        if (i >= len) throw new Error("unterminated JSON escape");
        const esc = raw[i];
        i += 1;
        if (esc === "u") {
          const hex = raw.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("invalid unicode escape");
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "/") out += "/";
        else if (esc === "b") out += "\b";
        else if (esc === "f") out += "\f";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else throw new Error("invalid JSON escape");
      } else {
        out += ch;
        i += 1;
      }
    }
    throw new Error("unterminated JSON string");
  };
  const parseValue = (): void => {
    skipWs();
    if (i >= len) throw new Error("unexpected end of JSON");
    const ch = raw[i];
    if (ch === "{") {
      i += 1;
      skipWs();
      const keys = new Set<string>();
      if (raw[i] === "}") {
        i += 1;
        return;
      }
      for (;;) {
        skipWs();
        const key = parseString();
        if (keys.has(key)) {
          throw new Error(`duplicate JSON key '${key}'`);
        }
        keys.add(key);
        skipWs();
        if (raw[i] !== ":") throw new Error("expected ':' in JSON object");
        i += 1;
        parseValue();
        skipWs();
        if (raw[i] === ",") {
          i += 1;
          continue;
        }
        if (raw[i] === "}") {
          i += 1;
          return;
        }
        throw new Error("expected ',' or '}' in JSON object");
      }
    }
    if (ch === "[") {
      i += 1;
      skipWs();
      if (raw[i] === "]") {
        i += 1;
        return;
      }
      for (;;) {
        parseValue();
        skipWs();
        if (raw[i] === ",") {
          i += 1;
          continue;
        }
        if (raw[i] === "]") {
          i += 1;
          return;
        }
        throw new Error("expected ',' or ']' in JSON array");
      }
    }
    if (ch === '"') {
      parseString();
      return;
    }
    if (raw.startsWith("true", i)) {
      i += 4;
      return;
    }
    if (raw.startsWith("false", i)) {
      i += 5;
      return;
    }
    if (raw.startsWith("null", i)) {
      i += 4;
      return;
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(i));
    if (numMatch) {
      i += numMatch[0].length;
      return;
    }
    throw new Error("invalid JSON token");
  };
  parseValue();
  skipWs();
  if (i !== len) {
    throw new Error("trailing content after JSON object");
  }
}

export function parseCandidatePatchProposalJson(rawText: string): CandidatePatchProposal {
  if (typeof rawText !== "string") {
    throw new Error("proposal must be a JSON string");
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_PATCH_PROPOSAL_BYTES) {
    throw new Error(`proposal exceeds maximum size of ${MAX_PATCH_PROPOSAL_BYTES} bytes`);
  }
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw new Error("proposal must be a single JSON object without markdown or surrounding prose");
  }
  assertNoDuplicateJsonKeys(trimmed);
  const parsed = JSON.parse(trimmed) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("proposal must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const allowedTopKeys = new Set(["projectId", "roundId", "candidateId", "manifestHash", "requestId", "files"]);
  for (const k of Object.keys(obj)) {
    if (!allowedTopKeys.has(k)) {
      throw new Error(`unexpected proposal field '${k}'`);
    }
  }
  for (const reqKey of ["projectId", "roundId", "candidateId", "manifestHash", "requestId"] as const) {
    if (typeof obj[reqKey] !== "string" || !String(obj[reqKey]).trim()) {
      throw new Error(`proposal.${reqKey} must be a non-empty string`);
    }
  }
  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    throw new Error("proposal.files must be a non-empty array");
  }
  const allowedFileKeys = new Set(["path", "operation", "baseSha256", "content"]);
  const files: CandidatePatchFileEntry[] = obj.files.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`proposal.files[${idx}] must be an object`);
    }
    const f = item as Record<string, unknown>;
    for (const k of Object.keys(f)) {
      if (!allowedFileKeys.has(k)) {
        throw new Error(`unexpected proposal.files[${idx}] field '${k}'`);
      }
    }
    if (typeof f.path !== "string" || !f.path) {
      throw new Error(`proposal.files[${idx}].path must be a non-empty string`);
    }
    if (f.operation !== "add" && f.operation !== "modify") {
      throw new Error(`proposal.files[${idx}].operation must be 'add' or 'modify'`);
    }
    if (f.baseSha256 !== null && typeof f.baseSha256 !== "string") {
      throw new Error(`proposal.files[${idx}].baseSha256 must be a string or null`);
    }
    if (typeof f.content !== "string") {
      throw new Error(`proposal.files[${idx}].content must be a UTF-8 string`);
    }
    if (f.content.includes("\u0000")) {
      throw new Error(`proposal.files[${idx}].content contains NUL byte`);
    }
    if (Buffer.byteLength(f.content, "utf8") > MAX_PATCH_FILE_BYTES) {
      throw new Error(`proposal.files[${idx}].content exceeds ${MAX_PATCH_FILE_BYTES} bytes`);
    }
    return {
      path: f.path,
      operation: f.operation,
      baseSha256: f.baseSha256 as string | null,
      content: f.content,
    };
  });

  return {
    projectId: String(obj.projectId),
    roundId: String(obj.roundId),
    candidateId: String(obj.candidateId),
    manifestHash: String(obj.manifestHash),
    requestId: String(obj.requestId),
    files,
  };
}

function normalizeAndValidateRelPath(rawPath: string, candidateRootReal: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new Error("file path must be a non-empty string");
  }
  if (rawPath.includes("\\") || rawPath.includes("\u0000") || /^[a-zA-Z]:/.test(rawPath) || isAbsolute(rawPath)) {
    throw new Error(`invalid candidate relative path '${rawPath}'`);
  }
  const parts = rawPath.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`unsafe candidate path segment in '${rawPath}'`);
  }
  const normalized = parts.join("/");
  const resolvedTarget = resolve(candidateRootReal, normalized);
  const relCheck = resolvedTarget.slice(candidateRootReal.length);
  if (
    !resolvedTarget.toLowerCase().startsWith(candidateRootReal.toLowerCase()) ||
    (relCheck.length > 0 && relCheck[0] !== "/" && relCheck[0] !== "\\")
  ) {
    throw new Error(`candidate path escapes candidateRoot: '${rawPath}'`);
  }
  let cur = candidateRootReal;
  for (let idx = 0; idx < parts.length; idx += 1) {
    cur = join(cur, parts[idx]);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`symbolic link or junction is not allowed in candidate path '${rawPath}'`);
      }
      if (idx < parts.length - 1 && !st.isDirectory()) {
        throw new Error(`ancestor is not a directory in '${rawPath}'`);
      }
    }
  }
  return normalized;
}

export async function applyFrozenCandidatePatch(
  trusted: TrustedCandidatePatchContext,
  proposal: CandidatePatchProposal,
  hooks?: CandidatePatchHooks,
): Promise<AppliedCandidatePatchResult> {
  if (!trusted || !proposal || typeof proposal !== "object") {
    throw new Error("invalid trusted context or proposal");
  }
  for (const key of ["projectId", "roundId", "candidateId", "manifestHash", "requestId"] as const) {
    if (
      typeof trusted[key] !== "string" ||
      !trusted[key] ||
      proposal[key] !== trusted[key]
    ) {
      throw new Error(`proposal.${key} does not match trusted context`);
    }
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(proposal), "utf8");
  if (serializedBytes > MAX_PATCH_PROPOSAL_BYTES) {
    throw new Error(`proposal exceeds ${MAX_PATCH_PROPOSAL_BYTES} bytes`);
  }

  if (!trusted.candidateRoot || !existsSync(trusted.candidateRoot)) {
    throw new Error("trusted candidateRoot does not exist");
  }
  const rootStat = lstatSync(trusted.candidateRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("trusted candidateRoot must be a real directory");
  }
  const candidateRootReal = realpathSync.native(trusted.candidateRoot);
  const proposalSha256 = sha256Bytes(JSON.stringify(proposal));
  const txKey = sha256Bytes(
    `${trusted.projectId}:${trusted.roundId}:${trusted.candidateId}:${trusted.manifestHash}:${trusted.requestId}`,
  ).slice(0, 16);
  const journalPath = `${candidateRootReal}.pa-patch-tx-${txKey}.json`;

  if (existsSync(journalPath)) {
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      status: "committing" | "committed";
      projectId: string;
      roundId: string;
      candidateId: string;
      manifestHash: string;
      requestId: string;
      proposalSha256: string;
      files: Array<{
        path: string;
        operation: "add" | "modify";
        absPath: string;
        baseSha256?: string | null;
        newSha256: string;
        bytes: number;
        stagePath: string;
        backupPath: string | null;
      }>;
    };
    if (
      journal.projectId !== trusted.projectId ||
      journal.roundId !== trusted.roundId ||
      journal.candidateId !== trusted.candidateId ||
      journal.manifestHash !== trusted.manifestHash ||
      journal.requestId !== trusted.requestId
    ) {
      throw new Error("patch transaction journal binding mismatch");
    }
    if (journal.proposalSha256 !== proposalSha256) {
      throw new Error("patch replay rejected: requestId already bound to different proposal content");
    }
    if (journal.status === "committed") {
      for (const entry of journal.files) {
        if (!existsSync(entry.absPath) || sha256Bytes(readFileSync(entry.absPath)) !== entry.newSha256) {
          throw new Error(`committed patch target '${entry.path}' drifted after commit`);
        }
      }
      return {
        proposalSha256,
        files: journal.files.map((entry) => ({
          path: entry.path,
          operation: entry.operation,
          sha256: entry.newSha256,
          bytes: entry.bytes,
        })),
      };
    }

    // Recover interrupted commit from durable journal after re-checking frozen rules and pending target states
    const ruleMapForRecovery = new Map<string, TrustedCandidatePatchRule>();
    for (const r of trusted.paths) {
      const normRule = normalizeAndValidateRelPath(r.path, candidateRootReal);
      ruleMapForRecovery.set(normRule, { ...r, path: normRule });
    }
    try {
      const pendingToRename: typeof journal.files = [];
      for (const entry of journal.files) {
        const normPath = normalizeAndValidateRelPath(entry.path, candidateRootReal);
        const rule = ruleMapForRecovery.get(normPath);
        if (!rule || rule.operation !== entry.operation) {
          throw new Error(`patch recovery rule mismatch for '${entry.path}'`);
        }
        if (existsSync(entry.stagePath)) {
          if (sha256Bytes(readFileSync(entry.stagePath)) !== entry.newSha256) {
            throw new Error(`staged file '${entry.path}' corrupted during recovery`);
          }
          if (entry.operation === "add") {
            if (existsSync(entry.absPath)) {
              throw new Error(`patch recovery conflict: add target '${entry.path}' already exists`);
            }
          } else {
            if (!existsSync(entry.absPath)) {
              throw new Error(`patch recovery conflict: modify target '${entry.path}' missing`);
            }
            const st = lstatSync(entry.absPath);
            if (st.isSymbolicLink() || !st.isFile()) {
              throw new Error(`patch recovery conflict: modify target '${entry.path}' is not a regular file`);
            }
            const expectedBase = entry.baseSha256 ?? rule.baseSha256;
            if (expectedBase && sha256Bytes(readFileSync(entry.absPath)) !== expectedBase) {
              throw new Error(`patch recovery conflict: modify target '${entry.path}' drifted from baseSha256`);
            }
          }
          pendingToRename.push(entry);
        } else if (existsSync(entry.absPath) && sha256Bytes(readFileSync(entry.absPath)) === entry.newSha256) {
          // Already committed by this transaction before crash
        } else {
          throw new Error(`missing staged or committed file '${entry.path}' during crash recovery`);
        }
      }
      for (const entry of pendingToRename) {
        renameSync(entry.stagePath, entry.absPath);
      }
      for (const entry of journal.files) {
        if (entry.backupPath) rmSync(entry.backupPath, { force: true });
        rmSync(entry.stagePath, { force: true });
      }
      const committedJournal = { ...journal, status: "committed" as const };
      writeFileSync(`${journalPath}.tmp`, JSON.stringify(committedJournal, null, 2), "utf8");
      renameSync(`${journalPath}.tmp`, journalPath);
      return {
        proposalSha256,
        files: journal.files.map((entry) => ({
          path: entry.path,
          operation: entry.operation,
          sha256: entry.newSha256,
          bytes: entry.bytes,
        })),
      };
    } catch (recoverErr) {
      for (const entry of journal.files) {
        const wasPending = existsSync(entry.stagePath);
        if (!wasPending) {
          try {
            if (entry.operation === "add") {
              if (existsSync(entry.absPath) && sha256Bytes(readFileSync(entry.absPath)) === entry.newSha256) {
                rmSync(entry.absPath, { force: true });
              }
            } else if (entry.backupPath && existsSync(entry.backupPath)) {
              renameSync(entry.backupPath, entry.absPath);
            }
          } catch {
            /* best-effort rollback */
          }
        }
        if (entry.backupPath) rmSync(entry.backupPath, { force: true });
        rmSync(entry.stagePath, { force: true });
      }
      rmSync(journalPath, { force: true });
      throw recoverErr;
    }
  }

  if (!Array.isArray(proposal.files) || proposal.files.length === 0) {
    throw new Error("proposal.files must be a non-empty array");
  }

  const ruleMap = new Map<string, TrustedCandidatePatchRule>();
  for (const r of trusted.paths) {
    const normRule = normalizeAndValidateRelPath(r.path, candidateRootReal);
    ruleMap.set(normRule, { ...r, path: normRule });
  }

  const seenExact = new Set<string>();
  const seenLower = new Set<string>();
  const prepared: Array<{
    path: string;
    operation: "add" | "modify";
    absPath: string;
    newBytes: Buffer;
    newSha256: string;
    priorBytes: Buffer | null;
    stagePath: string;
    backupPath: string | null;
  }> = [];

  for (const f of proposal.files) {
    if (!f || typeof f !== "object") {
      throw new Error("invalid file entry in proposal");
    }
    if (f.operation !== "add" && f.operation !== "modify") {
      throw new Error(`unsupported operation '${String(f.operation)}' for '${String(f.path)}'`);
    }
    if (typeof f.content !== "string" || f.content.includes("\u0000")) {
      throw new Error(`invalid non-text content for '${String(f.path)}'`);
    }
    const newBytes = Buffer.from(f.content, "utf8");
    if (newBytes.length > MAX_PATCH_FILE_BYTES) {
      throw new Error(`content for '${f.path}' exceeds ${MAX_PATCH_FILE_BYTES} bytes`);
    }

    const normPath = normalizeAndValidateRelPath(f.path, candidateRootReal);
    if (seenExact.has(normPath) || seenLower.has(normPath.toLowerCase())) {
      throw new Error(`duplicate or case-alias file path '${f.path}'`);
    }
    seenExact.add(normPath);
    seenLower.add(normPath.toLowerCase());

    const rule = ruleMap.get(normPath);
    if (!rule) {
      throw new Error(`path '${normPath}' is not authorized in frozen paths`);
    }
    if (rule.operation !== f.operation) {
      throw new Error(`operation mismatch for '${normPath}': expected '${rule.operation}', got '${f.operation}'`);
    }

    const absPath = resolve(candidateRootReal, normPath);
    if (f.operation === "modify") {
      if (typeof f.baseSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(f.baseSha256)) {
        throw new Error(`modify operation for '${normPath}' requires valid baseSha256`);
      }
      if (rule.baseSha256 !== f.baseSha256) {
        throw new Error(`baseSha256 mismatch against frozen rule for '${normPath}'`);
      }
      if (!existsSync(absPath)) {
        throw new Error(`target file '${normPath}' missing for modify`);
      }
      const st = lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`target file '${normPath}' is not a regular file`);
      }
      const currentBytes = readFileSync(absPath);
      const currentSha = sha256Bytes(currentBytes);
      if (currentSha !== f.baseSha256) {
        throw new Error(`candidate file '${normPath}' drifted: expected ${f.baseSha256}, actual ${currentSha}`);
      }
      prepared.push({
        path: normPath,
        operation: "modify",
        absPath,
        newBytes,
        newSha256: sha256Bytes(newBytes),
        priorBytes: currentBytes,
        stagePath: `${absPath}.pa-patch-tmp-${trusted.requestId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${prepared.length}`,
        backupPath: `${absPath}.pa-patch-bak-${trusted.requestId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${prepared.length}`,
      });
    } else {
      if (f.baseSha256 !== null || rule.baseSha256 !== null) {
        throw new Error(`add operation for '${normPath}' requires baseSha256 === null`);
      }
      if (existsSync(absPath)) {
        throw new Error(`target file '${normPath}' already exists for add`);
      }
      prepared.push({
        path: normPath,
        operation: "add",
        absPath,
        newBytes,
        newSha256: sha256Bytes(newBytes),
        priorBytes: null,
        stagePath: `${absPath}.pa-patch-tmp-${trusted.requestId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${prepared.length}`,
        backupPath: null,
      });
    }
  }

  // Proposal backends cannot run a shell. Parse JS from stdin before staging,
  // without executing candidate code, loading project config or inheriting NODE_OPTIONS.
  const scripts = prepared.filter(item => /\.[cm]?js$/i.test(item.path));
  if (scripts.length > 32) throw new Error("一次提案最多检查 32 个 JavaScript 文件，请拆分提交");
  for (const file of scripts) {
    const formats = /\.mjs$/i.test(file.path) ? ["module"]
      : /\.cjs$/i.test(file.path) ? ["commonjs"] : ["module", "commonjs"];
    const valid = formats.some(format => {
      const result = spawnSync(process.execPath, ["--check", `--input-type=${format}`, "-"], {
        input: file.newBytes, windowsHide: true, timeout: 3000,
        env: { SystemRoot: process.env.SystemRoot }, stdio: ["pipe", "ignore", "ignore"],
      });
      return !result.error && result.status === 0;
    });
    if (!valid) throw new Error(`${file.path} 未通过 Node.js 语法检查，未写入本次改动`);
  }

  // Stage all files and backups first; clean up staged files on any failure before commit
  try {
    for (const item of prepared) {
      mkdirSync(dirname(item.stagePath), { recursive: true });
      writeFileSync(item.stagePath, item.newBytes);
      if (item.backupPath && item.priorBytes !== null) {
        writeFileSync(item.backupPath, item.priorBytes);
      }
    }
    await hooks?.onStage?.("after_stage", {});
  } catch (err) {
    for (const item of prepared) {
      rmSync(item.stagePath, { force: true });
      if (item.backupPath) rmSync(item.backupPath, { force: true });
    }
    throw err;
  }

  // Persist durable transaction journal before renaming any staged file
  const journalRecord = {
    status: "committing" as "committing" | "committed",
    projectId: trusted.projectId,
    roundId: trusted.roundId,
    candidateId: trusted.candidateId,
    manifestHash: trusted.manifestHash,
    requestId: trusted.requestId,
    proposalSha256,
    files: prepared.map((item) => ({
      path: item.path,
      operation: item.operation,
      absPath: item.absPath,
      baseSha256: item.priorBytes ? sha256Bytes(item.priorBytes) : null,
      newSha256: item.newSha256,
      bytes: item.newBytes.length,
      stagePath: item.stagePath,
      backupPath: item.backupPath,
    })),
  };
  writeFileSync(`${journalPath}.tmp`, JSON.stringify(journalRecord, null, 2), "utf8");
  renameSync(`${journalPath}.tmp`, journalPath);

  // Commit staged files atomically with full rollback on mid-batch error
  const committed: typeof prepared = [];
  try {
    for (const item of prepared) {
      renameSync(item.stagePath, item.absPath);
      committed.push(item);
      await hooks?.onStage?.("after_file_commit", { path: item.path });
    }
  } catch (err) {
    for (const item of committed) {
      try {
        if (item.operation === "add") {
          rmSync(item.absPath, { force: true });
        } else if (item.priorBytes !== null) {
          writeFileSync(item.absPath, item.priorBytes);
        }
      } catch {
        /* best-effort rollback */
      }
    }
    for (const item of prepared) {
      rmSync(item.stagePath, { force: true });
      if (item.backupPath) rmSync(item.backupPath, { force: true });
    }
    rmSync(journalPath, { force: true });
    throw err;
  }

  for (const item of prepared) {
    if (item.backupPath) rmSync(item.backupPath, { force: true });
  }
  journalRecord.status = "committed";
  writeFileSync(`${journalPath}.tmp`, JSON.stringify(journalRecord, null, 2), "utf8");
  renameSync(`${journalPath}.tmp`, journalPath);

  return {
    proposalSha256,
    files: prepared.map((item) => ({
      path: item.path,
      operation: item.operation,
      sha256: item.newSha256,
      bytes: item.newBytes.length,
    })),
  };
}
