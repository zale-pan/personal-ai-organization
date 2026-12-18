import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import fs from "node:fs";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createSnapshotCandidate } from "../../packages/workspace/candidates.ts";
import { buildCandidateDiffPreview } from "../../packages/workspace/candidate-diff.ts";
import { applyDirectBuild } from "../../packages/collaboration/direct-build.ts";
import { getApplyHistory, rollbackAppliedChanges } from "../../packages/workspace/apply-history.ts";
import { createTempTestDir } from "./test-root.ts";

async function createBuild(store: WorkspaceStore, id: string, path: string) {
  const task = store.createDraftTask("Edit", "task-" + id);
  const round = store.createDraftRound(task.id, "R", "round-" + id);
  const candidate = await createSnapshotCandidate(store, {
    projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: "candidate-" + id,
    inputs: [path], exclusions: [],
  });
  store.db.prepare(
    "INSERT INTO direct_builds (id, project_id, conversation_id, message_id, role_id, candidate_id, task_id, round_id, state, created_at, updated_at) " +
    "VALUES (?, ?, 'default', 'msg', 'impl', ?, ?, ?, 'ready', '2026-01-01', '2026-01-01')",
  ).run(id, store.projectId, candidate.candidateId, task.id, round.id);
  return candidate.sourcePath;
}

test("direct rollback restores deleted and binary files, removes additions, refuses user edits and survives reopen", async () => {
  const root = createTempTestDir("pa-revert-");
  let store = WorkspaceStore.initialize(root, "Undo", []);
  try {
    const p = join(root, "src");
    fs.mkdirSync(p);
    fs.writeFileSync(join(p, "a"), Buffer.from([0, 1, 255]));
    fs.writeFileSync(join(p, "b"), "");
    const src = join(await createBuild(store, "build", "src"), "src");
    fs.writeFileSync(join(src, "a"), "new");
    fs.unlinkSync(join(src, "b"));
    fs.writeFileSync(join(src, "c"), "added");

    fs.writeFileSync(join(p, "c"), "mine");
    await assert.rejects(applyDirectBuild(store, "build"), { code: "conflict" });
    assert.equal(getApplyHistory(store, "direct", "build"), null);
    assert.deepEqual(fs.readFileSync(join(p, "a")), Buffer.from([0, 1, 255]));
    fs.unlinkSync(join(p, "c"));
    await applyDirectBuild(store, "build");
    store.close();
    store = WorkspaceStore.open(root);
    assert.deepEqual(getApplyHistory(store, "direct", "build"), {
      status: "available", paths: ["src/a", "src/b", "src/c"],
    });
    fs.writeFileSync(join(p, "c"), "manual");
    assert.throws(() => rollbackAppliedChanges(store, "direct", "build"), { code: "conflict" });
    assert.equal(fs.readFileSync(join(p, "a"), "utf8"), "new");
    assert.equal(fs.existsSync(join(p, "b")), false);
    assert.equal(fs.readFileSync(join(p, "c"), "utf8"), "manual");
    fs.writeFileSync(join(p, "c"), "added");
    assert.equal(rollbackAppliedChanges(store, "direct", "build").status, "reverted");
    assert.deepEqual(fs.readFileSync(join(p, "a")), Buffer.from([0, 1, 255]));
    assert.equal(fs.readFileSync(join(p, "b"), "utf8"), "");
    assert.equal(fs.existsSync(join(p, "c")), false);
    fs.writeFileSync(join(p, "c"), "post-undo");
    assert.equal(rollbackAppliedChanges(store, "direct", "build").status, "reverted");
    assert.equal(fs.readFileSync(join(p, "c"), "utf8"), "post-undo");
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("older rollback refuses newer adoption with identical bytes and fails closed on missing or corrupted history", async () => {
  const root = createTempTestDir("pa-revert-order-");
  const store = WorkspaceStore.initialize(root, "Undo", []);
  try {
    const file = join(root, "x");
    fs.writeFileSync(file, "old");
    for (const [id, data] of [["b1", "new"], ["b2", "other"], ["b3", "new"]]) {
      const src = await createBuild(store, id, "x");
      fs.writeFileSync(join(src, "x"), data);
      await applyDirectBuild(store, id);
    }
    const priorId = String(store.db.prepare("SELECT candidate_id FROM direct_builds WHERE id='b1'").get()!.candidate_id);
    const prior = async () => (await buildCandidateDiffPreview(store, priorId)).files[0];
    assert.match((await prior()).diff, /-old\n\+new/);
    assert.throws(() => rollbackAppliedChanges(store, "direct", "b1"), /更新的采纳/);
    rollbackAppliedChanges(store, "direct", "b3");
    rollbackAppliedChanges(store, "direct", "b2");
    assert.equal(fs.readFileSync(file, "utf8"), "new");
    store.db.prepare("UPDATE apply_snapshots SET before_bytes=? WHERE owner='b1'").run(Buffer.from("corrupt"));
    assert.throws(() => rollbackAppliedChanges(store, "direct", "b1"), /校验失败/);
    assert.match((await prior()).unavailableReason!, /快照缺失或校验失败/);
    assert.equal((await prior()).diff, "");
    store.db.prepare("DELETE FROM apply_snapshots WHERE owner='b1'").run();
    assert.throws(() => rollbackAppliedChanges(store, "direct", "b1"), { code: "conflict" });
    assert.match((await prior()).unavailableReason!, /快照缺失或校验失败/);
    assert.equal(fs.readFileSync(file, "utf8"), "new");
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("rollback rejects a replaced ancestor junction even if its target contains matching bytes", async () => {
  const root = createTempTestDir("pa-revert-links-");
  const store = WorkspaceStore.initialize(root, "Undo", []);
  try {
    const dir = join(root, "src");
    const moved = join(root, "different");
    fs.mkdirSync(dir);
    fs.writeFileSync(join(dir, "x"), "old");
    const src = await createBuild(store, "build", "src");
    fs.writeFileSync(join(src, "src", "x"), "new");
    await applyDirectBuild(store, "build");
    fs.renameSync(dir, moved);
    fs.symlinkSync(moved, dir, "junction");
    assert.throws(() => rollbackAppliedChanges(store, "direct", "build"), /symbolic link|junction/);
    assert.equal(fs.readFileSync(join(moved, "x"), "utf8"), "new");
    fs.unlinkSync(dir);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});


test("an interrupted apply with a written file but missing commit receipt cannot claim a complete rollback", async () => {
  const root = createTempTestDir("pa-revert-interrupted-");
  const store = WorkspaceStore.initialize(root, "Undo", []);
  try {
    fs.writeFileSync(join(root, "a"), "initial");
    const src = await createBuild(store, "build", "a");
    fs.writeFileSync(join(src, "a"), "updated");
    fs.writeFileSync(join(src, "new"), "addition");
    await applyDirectBuild(store, "build");
    // Recreate the durable state of a crash at the second file's commit boundary.
    store.db.exec("UPDATE apply_snapshots SET phase='prepared' WHERE path='new'");
    store.db.prepare("UPDATE apply_receipts SET paths=?").run(JSON.stringify(["a"]));
    store.db.exec("UPDATE direct_builds SET state='ready' WHERE id='build'");
    assert.equal(getApplyHistory(store, "direct", "build")?.status, "partial");
    assert.throws(() => rollbackAppliedChanges(store, "direct", "build"), /人工核对/);
    assert.equal(fs.readFileSync(join(root, "a"), "utf8"), "updated");
    assert.equal(fs.readFileSync(join(root, "new"), "utf8"), "addition");
    fs.unlinkSync(join(root, "new"));
    assert.equal(rollbackAppliedChanges(store, "direct", "build").status, "reverted");
    assert.equal(getApplyHistory(store, "direct", "build")?.status, "reverted");
    assert.equal(fs.readFileSync(join(root, "a"), "utf8"), "initial");
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
