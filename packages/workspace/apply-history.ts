import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { CollaborationError, sha256Hex, validateRelativeFilePath } from "../collaboration/contracts.ts";
import { inspectControlledPathSafety } from "../memory/resource-store.ts";
import type { WorkspaceStore } from "./project-store.ts";

export type ApplyKind = "round" | "direct";
export type ApplyHistory = { status: "available" | "partial" | "reverted"; paths: string[] };

function conflict(message: string): never {
  throw new CollaborationError("conflict", message);
}

// Snapshots live in the workspace database, independently from disposable candidates.
// A NULL before/after digest denotes an absent file, never an empty file.
function ensureHistory(store: WorkspaceStore): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS apply_snapshots (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, kind TEXT NOT NULL,
      owner TEXT NOT NULL, path TEXT NOT NULL, before_sha TEXT, after_sha TEXT,
      before_bytes BLOB, mode INTEGER, fingerprint TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('prepared', 'written', 'restoring', 'reverted')),
      UNIQUE (project, kind, owner, path)
    );
    CREATE INDEX IF NOT EXISTS apply_by_path ON apply_snapshots(project, path COLLATE NOCASE, seq);
    CREATE TABLE IF NOT EXISTS apply_receipts (
      project TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, paths TEXT NOT NULL,
      PRIMARY KEY (project, kind, owner)
    );
  `);
}

export function assertApplyPath(path: string) {
  if (validateRelativeFilePath(path, "apply.path") !== path ||
      path.split("/").some(p => p.trim() !== p || /[. ]$|[<>:"|\x00-\x1f]/.test(p) ||
        /^(\.git|\.personal-agent|node_modules)$/i.test(p) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(p))) {
    conflict(`路径不安全，拒绝写入：${path}`);
  }
}

function inspect(store: WorkspaceStore, path: string) {
  assertApplyPath(path);
  const { targetAbs, targetStat } = inspectControlledPathSafety(store.root, path);
  if (targetStat && (!targetStat.isFile() || targetStat.nlink !== 1n)) {
    conflict(`文件类型或链接不安全：${path}`);
  }
  const bytes = targetStat ? fs.readFileSync(targetAbs) : null;
  return { targetAbs, bytes, sha: bytes === null ? null : sha256Hex(bytes),
    mode: targetStat ? Number(targetStat.mode & 0o777n) : null };
}

export function checkApplyTarget(store: WorkspaceStore, path: string, before: string | null) {
  const file = inspect(store, path);
  if (file.sha !== before) conflict(`项目中的文件已变化，未覆盖：${path}`);
  return file;
}

function fingerprint(project: string, kind: ApplyKind, owner: string, path: string,
    before: string | null, after: string | null, mode: number | null) {
  return sha256Hex(JSON.stringify([project, kind, owner, path, before, after, mode]));
}

// Save each preimage durably before touching that file. A prepared entry alone
// is never permission to delete or overwrite an existing path on rollback.
export function prepareApplyFile(store: WorkspaceStore, kind: ApplyKind, owner: string,
    path: string, before: string | null, after: string | null) {
  store.assertWritable("prepareApplyFile");
  const file = checkApplyTarget(store, path, before);
  ensureHistory(store);
  const fp = fingerprint(store.projectId, kind, owner, path, before, after, file.mode);
  const result = store.db.prepare(
    "INSERT INTO apply_snapshots (project, kind, owner, path, before_sha, after_sha, before_bytes, mode, fingerprint, phase) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared') " +
    "ON CONFLICT(project, kind, owner, path) DO UPDATE SET before_bytes=excluded.before_bytes " +
    "WHERE phase='prepared' AND fingerprint=excluded.fingerprint",
  ).run(store.projectId, kind, owner, path, before, after, file.bytes, file.mode, fp);
  if (result.changes !== 1) conflict(`该文件已有采纳记录：${path}`);
}

export function commitApplyFile(store: WorkspaceStore, kind: ApplyKind, owner: string, path: string,
    committedPaths: string[], saveProgress?: () => void): void {
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const mark = store.db.prepare(
      "UPDATE apply_snapshots SET phase='written' WHERE project=? AND kind=? AND owner=? AND path=? AND phase='prepared'",
    ).run(store.projectId, kind, owner, path);
    if (mark.changes !== 1) conflict("采纳快照缺失");
    store.db.prepare(
      "INSERT INTO apply_receipts (project,kind,owner,paths) VALUES (?,?,?,?) " +
      "ON CONFLICT(project,kind,owner) DO UPDATE SET paths=excluded.paths",
    ).run(store.projectId, kind, owner, JSON.stringify(committedPaths));
    saveProgress?.();
    store.db.exec("COMMIT");
  } catch (err) {
    store.db.exec("ROLLBACK");
    throw err;
  }
}

function ownerState(store: WorkspaceStore, kind: ApplyKind, owner: string) {
  const table = kind === "round" ? "development_rounds" : "direct_builds";
  return store.db.prepare(`SELECT state FROM ${table} WHERE project_id=? AND id=?`).get(store.projectId, owner)?.state;
}

export function getApplyHistory(store: WorkspaceStore, kind: ApplyKind, owner: string): ApplyHistory | null {
  if (!store.hasTable("apply_receipts") || !store.hasTable("apply_snapshots")) return null;
  const receipt = store.db.prepare(
    "SELECT paths FROM apply_receipts WHERE project=? AND kind=? AND owner=?",
  ).get(store.projectId, kind, owner);
  if (!receipt) return null;
  let paths: string[];
  try {
    paths = JSON.parse(String(receipt.paths));
    if (!Array.isArray(paths) || paths.some(p => typeof p !== "string") ||
        paths.length !== new Set(paths).size) return null;
  } catch { return null; }
  const counts = store.db.prepare(
    "SELECT SUM(phase!='prepared') AS total, SUM(phase='reverted') AS done, SUM(phase='written') AS written, " +
    "SUM(phase='prepared') AS pending FROM apply_snapshots WHERE project=? AND kind=? AND owner=?",
  ).get(store.projectId, kind, owner)!;
  const state = ownerState(store, kind, owner);
  if (!state || !paths.length || counts.total !== paths.length) return null;
  return { paths, status: counts.pending ? "partial" : counts.done === paths.length ? "reverted" :
    state === "applied" && counts.written === paths.length ? "available" : "partial" };
}

export function assertNotReverting(store: WorkspaceStore, kind: ApplyKind, owner: string) {
  if (!store.hasTable("apply_snapshots")) return;
  if (store.db.prepare(
    "SELECT 1 FROM apply_snapshots WHERE project=? AND kind=? AND owner=? AND phase IN ('restoring','reverted') LIMIT 1",
  ).get(store.projectId, kind, owner)) conflict("该次采纳已回退或正在回退，不能再次写入");
}

function trustedSnapshot(store: WorkspaceStore, kind: ApplyKind, owner: string, path: string) {
  const row = store.db.prepare(
    "SELECT * FROM apply_snapshots WHERE project=? AND kind=? AND owner=? AND path=? AND phase!='prepared'",
  ).get(store.projectId, kind, owner, path);
  if (!row) conflict(`缺少快照：${path}`);
  const before = row.before_sha as string | null;
  const after = row.after_sha as string | null;
  const mode = row.mode as number | null;
  if (row.fingerprint !== fingerprint(store.projectId, kind, owner, path, before, after, mode)) {
    conflict(`快照身份校验失败：${path}`);
  }
  const bytes = row.before_bytes as Uint8Array | null;
  if (row.phase !== "reverted" && (bytes === null ? null : sha256Hex(bytes)) !== before) {
    conflict(`快照内容校验失败：${path}`);
  }
  return { row, before, after, bytes, mode };
}

// Find the receipt by its project and candidate. An old retry parent may
// share a candidate with a later child, but it never inherits its receipt.
export function candidateApplication(store: WorkspaceStore, candidateId: string,
    requested?: { kind: ApplyKind; id: string }) {
  const owners: { kind: ApplyKind; id: string; applied: boolean; history: ApplyHistory | null }[] = [];
  for (const kind of ["round", "direct"] as const) {
    if (requested && requested.kind !== kind) continue;
    const table = kind === "round" ? "development_rounds" : "direct_builds";
    if (!store.hasTable(table)) continue;
    const entries = store.db.prepare(
      "SELECT id, state FROM " + table + " WHERE project_id=? AND candidate_id=? AND state IN ('applied','apply_conflict','applying','ready')",
    ).all(store.projectId, candidateId);
    for (const entry of entries) {
      const id = String(entry.id);
      if (requested && requested.id !== id) continue;
      const history = getApplyHistory(store, kind, id);
      const applied = entry.state === "applied";
      if (applied || history) owners.push({ kind, id, applied, history });
    }
  }
  if (!owners.length) return;
  if (owners.length !== 1) conflict("该候选关联多次采纳，请打开对应的审查记录");
  const { kind, id, applied, history } = owners[0];
  const paths = new Set(history?.paths);
  return {
    applied, paths,
    read(path: string, baseline: string | null) {
      if (!paths.has(path)) conflict("采纳快照缺失或不完整，无法还原历史差异。");
      const { row, before, after, bytes } = trustedSnapshot(store, kind, id, path);
      if (before !== baseline) conflict("采纳快照与原始基线不一致，无法还原历史差异。");
      // Rollback deliberately removes the old bytes from the database. Only
      // an exact match to the recorded preimage may then stand in for them.
      return { before: row.phase === "reverted" ? checkApplyTarget(store, path, before).bytes : bytes, after };
    },
  };
}

function readRestoreFile(store: WorkspaceStore, kind: ApplyKind, owner: string, path: string) {
  const { row, before, after, bytes, mode } = trustedSnapshot(store, kind, owner, path);
  if (store.db.prepare(
    "SELECT 1 FROM apply_snapshots WHERE project=? AND path=? COLLATE NOCASE AND seq>? AND phase!='reverted' LIMIT 1",
  ).get(store.projectId, path, row.seq)) conflict(`此文件还有更新的采纳，请先回退较新的改动：${path}`);
  const current = inspect(store, path);
  if (row.phase === "reverted") {
    if (current.sha !== before) conflict(`已回退的文件发生变化：${path}`);
    return null;
  }
  const restored = row.phase === "restoring" && current.sha === before;
  if (!restored && current.sha !== after) conflict(`采纳后文件已变化，未覆盖：${path}`);
  return { target: current.targetAbs, mode, bytes, restored, after };
}

export function rollbackAppliedChanges(store: WorkspaceStore, kind: ApplyKind, owner: string): ApplyHistory {
  store.assertWritable("rollbackAppliedChanges");
  if (kind !== "round" && kind !== "direct") throw new CollaborationError("invalid_input", "未知采纳类型");
  const history = getApplyHistory(store, kind, owner);
  if (!history) conflict("没有完整的采纳快照，无法安全回退");
  if (history.status === "reverted") return history;
  const state = ownerState(store, kind, owner);
  if (state !== "applied" && state !== (kind === "round" ? "apply_conflict" : "ready")) {
    conflict("当前采纳状态不允许回退");
  }
  // A crash between the filesystem rename and SQLite commit leaves a
  // prepared row. Matching the new hash cannot prove who wrote those bytes.
  // Never report a successful rollback of just the earlier files.
  const pending = store.db.prepare(
    "SELECT path, before_sha FROM apply_snapshots WHERE project=? AND kind=? AND owner=? AND phase='prepared'",
  ).all(store.projectId, kind, owner);
  for (const row of pending) {
    const path = String(row.path);
    if (inspect(store, path).sha !== row.before_sha) {
      conflict(`文件写入中断，无法确认来源，请人工核对：${path}`);
    }
  }
  // Whole-group preflight, then re-check each path before restoring it. A
  // durable restoring phase makes an interrupted rollback safe to resume.
  for (const path of history.paths) readRestoreFile(store, kind, owner, path);
  for (const path of history.paths) {
    const file = readRestoreFile(store, kind, owner, path);
    if (!file) continue;
    const params = [store.projectId, kind, owner, path];
    store.db.prepare(
      "UPDATE apply_snapshots SET phase='restoring' WHERE project=? AND kind=? AND owner=? AND path=?",
    ).run(...params);
    if (!file.restored) {
      if (file.bytes === null) {
        checkApplyTarget(store, path, file.after);
        fs.unlinkSync(file.target);
      } else {
        const tmp = file.target + ".pa-restore-" + randomUUID();
        fs.writeFileSync(tmp, file.bytes, { flag: "wx", mode: file.mode ?? 0o600, flush: true });
        try {
          checkApplyTarget(store, path, file.after);
          if (file.after === null) fs.linkSync(tmp, file.target);
          else fs.renameSync(tmp, file.target);
        } finally {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        }
      }
    }
    store.db.prepare(
      "UPDATE apply_snapshots SET phase='reverted', before_bytes=NULL WHERE project=? AND kind=? AND owner=? AND path=?",
    ).run(...params);
  }
  if (pending.length) {
    store.db.prepare(
      "DELETE FROM apply_snapshots WHERE project=? AND kind=? AND owner=? AND phase='prepared'",
    ).run(store.projectId, kind, owner);
  }
  return { paths: history.paths, status: "reverted" };
}
