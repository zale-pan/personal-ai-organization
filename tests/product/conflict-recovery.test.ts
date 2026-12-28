import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { conflictComparison, conflictRecovery } from "../../packages/collaboration/conflict-recovery.ts";
import { sha256Hex } from "../../packages/collaboration/contracts.ts";
import { parseReviewDiff, type ReviewSnapshot } from "../../packages/contracts/review.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { commitApplyFile, prepareApplyFile } from "../../packages/workspace/apply-history.ts";
import { scanCandidateDirectoryFiles } from "../../packages/workspace/apply-verified.ts";
import { directCandidateOperation, reviewDigest } from "../../packages/workspace/candidate-diff.ts";
import { createSnapshotCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

const first = "page/title.txt";
const second = "footer.txt";
const original = "old title\n";
const latest = "project title\n" + "same\n".repeat(800) + "last\n";
const proposal = "proposed title\n" + "same\n".repeat(800) + "last\n";

async function fixture(t: TestContext, sealed = false) {
  const root = createTempTestDir("recovery-");
  mkdirSync(join(root, "page"));
  writeFileSync(join(root, first), original);
  writeFileSync(join(root, second), "old footer");
  writeFileSync(join(root, "private.txt"), "not requested");
  const store = WorkspaceStore.initialize(root, "Recovery", [
    { id: "dev", name: "实施", kind: "implementation", backend: "codex-app-server" },
  ]);
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const taskId = store.createDraftTask("排版").id;
  const makeCopy = (operationId: string, inputs = [first, second]) => createSnapshotCandidate(store, {
    operationId, taskId, projectId: store.projectId, roundId: store.createDraftRound(taskId, operationId).id,
    inputs, exclusions: [],
  });
  const source = store.sendMessage({ author: "owner", body: "修改标题与页脚", audience: ["dev"] });
  const candidate = await makeCopy(sealed ? directCandidateOperation("b") : "direct-build-cand:b");
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('b',?,?,?,'dev',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, source.conversationId, source.id, candidate.candidateId, taskId, candidate.roundId);
  const live = join(root, first);
  const copy = join(candidate.sourcePath, first);
  writeFileSync(live, latest);
  writeFileSync(copy, proposal);
  writeFileSync(join(candidate.sourcePath, second), "proposed footer");
  const digest = () => reviewDigest("direct", "b", candidate, scanCandidateDirectoryFiles(candidate.sourcePath));
  const snapshot: ReviewSnapshot = {
    kind: "direct", id: "b", digest: digest(), candidateId: candidate.candidateId, state: "ready", title: "排版",
    files: [first, second].map(path => ({ path, status: "modified", binary: false, truncated: false, diff: "" })),
    acceptance: [], checks: [], targetRoot: root, conflicts: [first], canApply: false, canFeedback: false,
    feedback: [], applyHistory: null,
  };
  const check = (newCandidateId?: string) => conflictRecovery(store, snapshot, candidate, null, null, undefined, newCandidateId);
  snapshot.recovery = check();
  const compare = (path: string, token: string) => conflictComparison(store, snapshot, token, path, candidate, null, null);
  return { store, root, candidate, live, copy, check, compare, makeCopy, snapshot, digest };
}

test("conflict proof binds all modified files and compares only the requested drifted text", async t => {
  const { root, live, copy, check, compare, snapshot } = await fixture(t);
  const recovery = snapshot.recovery;
  assert.ok(recovery);
  assert.deepEqual(Object.keys(recovery).sort(), ["paths", "token"]);
  assert.deepEqual(recovery.paths, [first]);
  const { token } = recovery;
  const file = compare(first, token);
  const lines = parseReviewDiff(file.diff);
  assert.equal(lines.find(row => row.oldLine === 1)?.text, "-project title");
  assert.equal(lines.find(row => row.newLine === 1)?.text, "+proposed title");
  assert.equal(lines.find(row => row.oldLine === 500)?.text, " same");
  assert.doesNotMatch(file.diff, /old title|footer|not requested/);
  for (const path of [second, "private.txt", "../page/title.txt"]) {
    assert.throws(() => compare(path, token), { code: "not_found" });
  }
  assert.throws(() => compare(first, "forged"), { code: "stale_version" });
  writeFileSync(live, latest + "new edit");
  assert.notEqual(check()?.token, token);
  assert.throws(() => compare(first, token), { code: "stale_version" });
  writeFileSync(live, latest);
  writeFileSync(join(root, second), "another task");
  assert.equal(check(), undefined);
  snapshot.conflicts.push(second);
  assert.deepEqual(check()?.paths.sort(), [first, second].sort());
  assert.notEqual(check()?.token, token);
  assert.throws(() => compare(first, token), { code: "stale_version" });
  assert.equal(readFileSync(copy, "utf8"), proposal);
  assert.equal(readFileSync(live, "utf8"), latest);
});

test("a new copy must match the current files and may not contain injected or unscoped material", async t => {
  const { check, snapshot, makeCopy, live } = await fixture(t);
  const next = await makeCopy("next");
  const extra = await makeCopy("extra", [first, second, "private.txt"]);
  assert.ok(snapshot.recovery);
  assert.deepEqual(check(next.candidateId), snapshot.recovery);
  assert.equal(check(extra.candidateId), undefined);
  writeFileSync(live, "after snapshot");
  assert.equal(check(next.candidateId), undefined);
  writeFileSync(live, latest);
  writeFileSync(join(next.sourcePath, second), "injected");
  assert.equal(check(next.candidateId), undefined);
  writeFileSync(join(next.sourcePath, second), "old footer");
  mkdirSync(join(next.sourcePath, ".git"));
  assert.equal(check(next.candidateId), undefined);
});

test("recovery refuses missing, matching, unsafe, binary and oversized files on either side", async t => {
  const { root, live, copy, check, snapshot, digest } = await fixture(t);
  assert.ok(check());
  for (const file of [live, copy]) {
    for (const bytes of ["a".repeat(512 * 1024 + 1), "a\n".repeat(12001),
      Buffer.from([0xff, 0xfe]), Buffer.from([1, 2, 3]), "x".repeat(9000) + "\0"]) {
      writeFileSync(file, bytes);
      snapshot.digest = digest();
      assert.equal(check(), undefined);
    }
    rmSync(file);
    snapshot.digest = digest();
    assert.equal(check(), undefined);
    linkSync(join(root, "private.txt"), file);
    snapshot.digest = digest();
    assert.equal(check(), undefined);
    rmSync(file);
    writeFileSync(file, file === live ? latest : proposal);
    snapshot.digest = digest();
    assert.ok(check());
  }
  for (const text of [original, proposal]) {
    writeFileSync(live, text);
    assert.equal(check(), undefined);
  }
  writeFileSync(live, latest);
  renameSync(join(root, "page"), join(root, "moved"));
  symlinkSync(join(root, "moved"), join(root, "page"), "junction");
  assert.equal(check(), undefined);
});

test("a prepared write, even with no receipt, or a closed or tampered candidate blocks recovery", async t => {
  const { root, store, copy, check, snapshot, candidate, digest } = await fixture(t, true);
  assert.equal(check(), undefined);
  store.db.prepare("UPDATE direct_builds SET ready_digest=? WHERE id='b'").run(sha256Hex("forged"));
  assert.equal(check(), undefined);
  store.db.prepare("UPDATE direct_builds SET ready_digest=? WHERE id='b'").run(snapshot.digest);
  assert.ok(check());
  const replay = await createSnapshotCandidate(store, {
    projectId: store.projectId, operationId: directCandidateOperation("b"), taskId: candidate.taskId,
    roundId: candidate.roundId, inputs: candidate.inputs, exclusions: [],
  });
  assert.equal(replay.candidateId, candidate.candidateId);
  assert.ok(check());
  writeFileSync(copy, "tampered");
  assert.equal(check(), undefined);
  snapshot.digest = digest();
  assert.equal(check(), undefined);
  writeFileSync(copy, proposal);
  snapshot.digest = digest();
  assert.ok(check());
  store.db.exec("UPDATE direct_builds SET state='discarded' WHERE id='b'");
  assert.equal(check(), undefined);
  store.db.exec("UPDATE direct_builds SET state='ready' WHERE id='b'");
  assert.ok(check());
  prepareApplyFile(store, "direct", "b", second, sha256Hex("old footer"), sha256Hex("proposed footer"));
  assert.equal(check(), undefined);
  writeFileSync(join(root, second), "proposed footer");
  commitApplyFile(store, "direct", "b", second, [second]);
  assert.equal(check(), undefined);
});

test("opening a pre-digest workspace preserves its old direct edits and never upgrades a read-only restore", async t => {
  const { store, root, candidate, snapshot } = await fixture(t);
  const scratch = createTempTestDir("legacy-recovery-");
  t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const destinationRoot = join(scratch, "backups");
  mkdirSync(destinationRoot);
  store.db.exec("ALTER TABLE direct_builds DROP COLUMN ready_digest");
  const backup = await createBackup(store, {
    projectId: store.projectId, operationId: "legacy-backup", destinationRoot, includeProjectPaths: [first, second],
  });
  store.close();
  const targetRoot = join(scratch, "restored");
  restoreBackup({ operationId: "legacy-restore", backupPath: backup.backupPath, expectedProjectId: store.projectId,
    expectedManifestHash: backup.manifestHash, targetRoot });
  const restored = WorkspaceStore.open(targetRoot);
  try {
    assert.equal(restored.workspaceMode, "restored-read-only");
    assert.equal(conflictRecovery(restored, snapshot, candidate, null, null), undefined);
    assert.ok(!restored.db.prepare("PRAGMA table_info(direct_builds)").all().some(col => col.name === "ready_digest"));
  } finally { restored.close(); }

  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = WorkspaceStore.open(root);
    try {
      const row = reopened.db.prepare("SELECT candidate_id,ready_digest FROM direct_builds WHERE id='b'").get();
      assert.equal(row?.candidate_id, candidate.candidateId);
      assert.equal(row?.ready_digest, null);
      assert.ok(snapshot.recovery);
      assert.deepEqual(conflictRecovery(reopened, snapshot, candidate, null, null), snapshot.recovery);
    } finally { reopened.close(); }
  }
});
