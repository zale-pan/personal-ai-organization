import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { CollaborationStore } from "../../packages/collaboration/collaboration-store.ts";
import { sha256Hex, type PlanVersion } from "../../packages/collaboration/contracts.ts";
import { parseReviewDiff, type ReviewFeedback, type ReviewFileResponse, type ReviewSnapshot } from "../../packages/contracts/review.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { reviewSuccessors } from "../../packages/memory/review-links.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { commitApplyFile, prepareApplyFile } from "../../packages/workspace/apply-history.ts";
import { createSnapshotCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

async function serve(store: WorkspaceStore) {
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false,
    codexConfig: {
      executable: process.execPath, appServerArgs: [fixture, "ready", join(store.dataPath, "trace.jsonl")],
      versionArgs: [fixture, "--version", "ready"], expectedVersion: "0.169.0-alpha.11.1", model: "gpt-5.3-codex",
    },
    dshConfig: { executable: process.execPath, dshArgs: [
      resolve("tests/product/fixtures/dsh-runtime.ts"), "proposal-json", join(store.dataPath, "dsh.jsonl"),
    ] },
  };
  const token = "review-workflow-test";
  const server = await startServer(host, { token });
  const request = async (url: string, body?: object, expected = 200) => {
    const response = await fetch(server.url + url, {
      headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" },
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result).slice(0, 700));
    return result;
  };
  const { workspaceBinding } = await request("/api/state").catch(async reason => {
    await server.close();
    store.close();
    throw reason;
  });
  return {
    request, workspaceBinding, owner: { workspaceBinding, viewerRoleId: "owner" },
    close: async () => {
      await server.close();
      await host.developmentLoop?.close();
      await host.orchestrator?.close();
      await host.queue?.close();
      await host.codex?.close();
      await host.dsh?.close();
      store.close();
    },
  };
}

async function freeze(api: Awaited<ReturnType<typeof serve>>, collab: CollaborationStore, plan: PlanVersion) {
  const { request, workspaceBinding } = api;
  const selected = { workspaceBinding, version: plan.version, fingerprint: plan.fingerprint };
  const base = "/api/collaboration/plans/" + plan.planId;
  await request(base + "/review", { ...selected, requestId: "review-" + plan.planId });
  for (let i = 0; i < 400 && collab.getPlan(plan.planId).state === "review_pending"; i++) await delay(50);
  const reviewed = collab.getPlan(plan.planId);
  assert.equal(reviewed.state, "awaiting_user");
  await request(base + "/decision", { ...selected, requestId: "decision-" + plan.planId,
    expectedRevision: reviewed.revision, decision: "approve" });
  return request("/api/development/rounds", { ...selected, requestId: "freeze-" + plan.planId, planId: plan.planId }, 201);
}

async function fixture(store: WorkspaceStore, audience = ["dev", "review"], body = "整理阅读页") {
  const task = store.createDraftTask("排版");
  const round = store.createDraftRound(task.id, "初版");
  const message = store.sendMessage({ author: "owner", body, audience });
  const candidate = await createSnapshotCandidate(store, {
    projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: "review-test",
    inputs: ["input.txt"], exclusions: [],
  });
  return { candidate, taskId: task.id, roundId: round.id, messageId: message.id };
}

function project(root: string) {
  writeFileSync(join(root, "input.txt"), "alpha\n");
  return WorkspaceStore.initialize(root, "Review", [
    { id: "dev", name: "实施", kind: "implementation", backend: "deepseek-harness" },
    { id: "review", name: "审核", kind: "review", backend: "codex-app-server" },
    { id: "other", name: "其他", kind: "discussion", backend: "none" },
  ]);
}

test("diff anchors use old/new line numbers for header-like text, context and separated hunks", () => {
  const diff = "--- a/x\n+++ b/x\n@@ -3,2 +3,2 @@\n--- old\n+++ new\n same\n@@ -100,0 +101,1 @@\n+last\n... (diff truncated)";
  assert.deepEqual(parseReviewDiff(diff).slice(3).map(row => [row.kind, row.oldLine, row.newLine]), [
    ["delete", 3, undefined], ["add", undefined, 3], ["context", 4, 4],
    ["hunk", undefined, undefined], ["add", undefined, 101], ["notice", undefined, undefined],
  ]);
});

test("owner expands only listed changes, preserving distant edits and validating full-file references", async t => {
  const root = createTempTestDir("review-context-");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = project(root);
  const original = join(root, "input.txt");
  const before = ["first", "old A", ...Array(2500).fill("same"), "old B", "last"];
  const after = before.map(line => line.replace("old ", "new "));
  writeFileSync(original, before.join("\n"));
  writeFileSync(join(root, "other.txt"), "unlisted private text");
  const { candidate, taskId, roundId, messageId } = await fixture(store);
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('b',?,'default',?,'dev',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, messageId, candidate.candidateId, taskId, roundId);
  const copy = join(candidate.sourcePath, "input.txt");
  writeFileSync(copy, after.join("\n"));
  writeFileSync(join(candidate.sourcePath, "binary.bin"), Buffer.from([0, 23]));
  writeFileSync(join(candidate.sourcePath, "added.txt"), "candidate file");
  writeFileSync(join(candidate.sourcePath, "large.txt"), "z".repeat(512 * 1024 + 1));
  writeFileSync(join(candidate.sourcePath, "many.txt"), "z\n".repeat(12001));
  const api = await serve(store);
  const { request, owner } = api;
  try {
    const base = "/api/reviews/direct/b";
    const read = base + "?viewerRoleId=owner";
    const snapshot: ReviewSnapshot = await request(read);
    assert.equal(snapshot.fullFileAvailable, true);
    const summary = parseReviewDiff(snapshot.files.find(file => file.path === "input.txt")!.diff);
    assert.equal(summary.filter(row => row.kind === "hunk").length, 2);
    assert.equal(summary.some(row => row.newLine === 1000), false);
    const url = read + "&digest=" + snapshot.digest + "&file=";
    const path = url + "input.txt";
    const response: ReviewFileResponse = await request(path);
    assert.deepEqual(Object.keys(response).sort(), ["candidateId", "digest", "file", "id", "kind"]);
    assert.equal(response.digest, snapshot.digest);
    assert.equal(response.candidateId, snapshot.candidateId);
    assert.equal(response.file.truncated, false);
    const rows = parseReviewDiff(response.file.diff);
    assert.deepEqual(rows.filter(r => r.oldLine).map(r => r.text.slice(1)), before);
    assert.deepEqual(rows.filter(r => r.newLine).map(r => r.text.slice(1)), after);
    assert.equal(rows.filter(r => r.kind === "add").length, 2);
    assert.equal(rows.filter(r => r.kind === "delete").length, 2);
    for (const file of ["large.txt", "many.txt"]) {
      const { file: limit } = await request(url + file);
      assert.equal(limit.truncated, true);
      assert.equal(limit.diff, "");
      assert.ok(limit.unavailableReason);
    }
    const { file: binary } = await request(url + "binary.bin");
    assert.equal(binary.binary, true);
    assert.equal(binary.diff, "");
    await request(path.replace("owner", "dev"), undefined, 403);
    await request(path + "&roleId=dev", undefined, 403);
    await request(path + "&file=input.txt", undefined, 400);
    await request(path + "&digest=other", undefined, 400);
    await request(read + "&file=input.txt", undefined, 400);
    await request(url + "..%2Finput.txt", undefined, 400);
    const denied = await request(url + "other.txt", undefined, 404);
    assert.ok(!JSON.stringify(denied).includes("unlisted private text"));
    assert.match((await request(url + "added.txt")).file.diff, /\+candidate file/);
    const submit = base + "/feedback";
    const comment = { path: "input.txt", side: "new", line: 1000, endLine: 1002, text: "核对上下文" };
    const batch = { ...owner, requestId: "full-note", digest: snapshot.digest, comments: [comment] };
    await request(submit, { ...batch, comments: [{ ...comment, endLine: after.length + 1 }] }, 400);
    const saved = await request(submit, batch);
    assert.equal(saved.comments[0].contextHash, sha256Hex(JSON.stringify([" same", " same", " same"])));
    assert.equal(saved.draft.body.includes(" same\n".repeat(20)), false);
    writeFileSync(join(root, "added.txt"), "local file");
    await request(url + "added.txt", undefined, 409);
    writeFileSync(original, "changed source");
    await request(path, undefined, 409);
    writeFileSync(original, before.join("\n"));
    writeFileSync(copy, "changed candidate");
    const stale = await request(path, undefined, 409);
    assert.ok(!JSON.stringify(stale).includes("changed candidate"));
    await request(submit, batch, 409);
  } finally { await api.close(); }
});

for (const partial of [false, true]) test("discard checks project, owner, digest and exact direct state" +
    (partial ? " after a partial write" : " before changing status only"), async t => {
  const root = createTempTestDir("review-discard-");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = project(root);
  const { candidate, taskId, roundId, messageId } = await fixture(store);
  const path = "/api/reviews/direct/b";
  const discard = path + "/discard";
  const original = join(root, "input.txt");
  const copy = join(candidate.sourcePath, "input.txt");
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('b',?,'default',?,'dev',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, messageId, candidate.candidateId, taskId, roundId);
  writeFileSync(copy, "beta\n");
  const api = await serve(store);
  const { request, owner } = api;
  try {
    const read = () => request(path + "?viewerRoleId=owner");
    const { digest } = await read();
    const action = { ...owner, confirmed: true, digest };
    if (partial) {
      prepareApplyFile(store, "direct", "b", "input.txt", sha256Hex("alpha\n"), sha256Hex("beta\n"));
      await request(discard, action, 409);
      writeFileSync(original, "beta\n");
      commitApplyFile(store, "direct", "b", "input.txt", ["input.txt"]);
      await request(discard, action, 409);
      const unchanged = await read();
      assert.equal(unchanged.state, "ready");
      assert.equal(unchanged.applyHistory.status, "partial");
      const history = await request(path + "?viewerRoleId=owner&file=input.txt&digest=" + digest);
      assert.match(history.file.diff, /-alpha\n\+beta/);
      assert.equal(readFileSync(original, "utf8"), "beta\n");
      return;
    }
    await request(discard, { ...action, viewerRoleId: "dev" }, 403);
    await request(discard + "?roleId=dev", action, 403);
    await request(discard, { ...action, workspaceBinding: { ...owner.workspaceBinding, epoch: -1 } }, 409);
    await request(discard, { ...action, confirmed: false }, 400);
    await request(discard, { ...action, digest: undefined }, 400);
    await request(discard, { ...action, unexpected: true }, 400);
    await request("/api/reviews/round/b/discard", action, 404);
    writeFileSync(copy, "amended\n");
    await request(discard, action, 409);
    writeFileSync(copy, "beta\n");
    writeFileSync(original, "user change\n");
    await request(discard, action, 409);
    assert.equal(readFileSync(original, "utf8"), "user change\n");
    writeFileSync(original, "alpha\n");
    store.db.prepare("UPDATE direct_builds SET state='failed' WHERE id='b'").run();
    await request(discard, action, 409);
    store.db.prepare("UPDATE direct_builds SET state='ready' WHERE id='b'").run();
    assert.deepEqual(await request(discard, action), { id: "b", state: "discarded" });
    await request(discard, action, 409);
    assert.equal((await read()).state, "discarded");
    assert.equal(readFileSync(original, "utf8"), "alpha\n");
    assert.equal(readFileSync(copy, "utf8"), "beta\n");
  } finally { await api.close(); }
});

test("direct conflict recovery binds the original notes and the fresh copy, without applying or dispatching", async t => {
  const root = createTempTestDir("review-recover-direct-");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = project(root);
  const requirement = "整理阅读页\n" + "长要求".repeat(600) + "最后一条也要保留";
  const { candidate, taskId, roundId, messageId } = await fixture(store, ["dev", "review"], requirement);
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('b',?,'default',?,'dev',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, messageId, candidate.candidateId, taskId, roundId);
  const original = join(root, "input.txt");
  const copy = join(candidate.sourcePath, "input.txt");
  writeFileSync(copy, "old proposal\n");
  const { request, owner, close } = await serve(store);
  const url = "/api/reviews/direct/b";
  const read = (): Promise<ReviewSnapshot> => request(url + "?viewerRoleId=owner");
  const plans = "/api/collaboration/plans";
  const resolve = url + "/resolve";
  const freshCopy = async (operationId: string) => createSnapshotCandidate(store, {
    projectId: store.projectId, taskId, roundId: store.createDraftRound(taskId, operationId).id,
    operationId, inputs: ["input.txt"], exclusions: [],
  });
  try {
    const { digest, recovery } = await read();
    assert.equal(recovery, undefined);
    const data = { ...owner, requestId: "recover", digest, comments: [] };
    await request(resolve, { ...data, token: "forged" }, 409);
    const prior = { path: "input.txt", side: "old", line: 1, text: "保留旧样式" };
    const local = { ...prior, side: "new", text: "检查排版" };
    await request(url + "/feedback", { ...data, requestId: "prior", comments: [prior] });
    const obsolete = await freshCopy("before-edit");
    writeFileSync(original, "another task\n");
    const review = await read();
    assert.equal(review.canApply, false);
    assert.equal(review.canFeedback, false);
    assert.equal(review.digest, digest);
    assert.deepEqual(review.recovery?.paths, ["input.txt"]);
    const token = review.recovery!.token;
    const file = url + "?viewerRoleId=owner&file=input.txt&digest=" + digest;
    const compare = file + "&recoveryToken=" + token;
    await request(file, undefined, 409);
    const compared: ReviewFileResponse = await request(compare);
    assert.equal(compared.recoveryToken, token);
    assert.equal(compared.digest, digest);
    assert.equal(compared.candidateId, candidate.candidateId);
    assert.match(compared.file.diff, /\n-another task\n\+old proposal/);
    await request(compare.replace("viewerRoleId=owner", "viewerRoleId=other"), undefined, 403);
    await request(compare + "&file=input.txt", undefined, 400);
    await request(compare + "&feedbackId=prior", undefined, 400);
    await request(compare + "&recoveryToken=" + token, undefined, 400);
    await request(compare.replace("input.txt", "..%2Finput.txt"), undefined, 400);
    await request(compare.replace("input.txt", "other.txt"), undefined, 404);
    await request(compare.replace(digest, "other"), undefined, 409);
    await request(compare.replace(token, "other"), undefined, 409);
    const input = { ...data, token, comments: [prior, local] };
    await request(resolve, { ...input, viewerRoleId: "dev" }, 403);
    await request(resolve + "?roleId=dev", input, 403);
    await request(resolve, { ...input, workspaceBinding: null }, 409);
    await request(resolve, { ...input, digest: "forged" }, 409);
    await request(resolve, { ...input, token: "forged" }, 409);
    await request(resolve, { ...input, requestId: "prior" }, 409);
    await request(url + "/feedback", input, 400);
    await request(url + "/feedback", { ...data, comments: [prior] }, 409);
    for (const invalid of [{ path: "other.txt" }, { side: "other" }, { line: 0 }, { acceptanceId: "forged" }]) {
      await request(resolve, { ...input, comments: [{ ...local, ...invalid }] }, 400);
    }
    writeFileSync(copy, "changed candidate\n");
    await request(compare, undefined, 409);
    await request(resolve, input, 409);
    writeFileSync(copy, "old proposal\n");
    writeFileSync(original, "another edit\n");
    const stale = await request(compare, undefined, 409);
    assert.doesNotMatch(JSON.stringify(stale), /another edit|old proposal/);
    await request(resolve, input, 409);
    assert.notEqual((await read()).recovery?.token, token);
    writeFileSync(original, "another task\n");
    const feedback: ReviewFeedback = await request(resolve, input);
    assert.deepEqual(await request(resolve, input), feedback);
    await request(resolve, { ...input, comments: [] }, 409);
    assert.deepEqual(feedback.comments.map(c => c.text), [prior.text, local.text]);
    const { reviewSource, title, body, paths, visibility, acceptance } = feedback.draft;
    assert.equal(reviewSource.recoveryToken, token);
    assert.ok(body.includes(requirement));
    assert.match(body, /旧版批注.*仅供参考/);
    assert.doesNotMatch(body, /old proposal|another task/);
    assert.equal(reviewSuccessors(store).size, 0);
    assert.equal((await read()).state, "ready");
    const next = await freshCopy("after-edit");
    const plan = { workspaceBinding: owner.workspaceBinding, reviewSource, sourceMessageId: messageId,
      requestId: "new-plan", title, body, paths, visibility, taskId, roundId: next.roundId, candidateId: next.candidateId,
      acceptance: acceptance.map(assertion => ({ id: "A1", assertion })),
      inputs: [{ path: "input.txt", hash: sha256Hex("another task\n") }] };
    await request(plans, { ...plan, candidateId: obsolete.candidateId, roundId: obsolete.roundId,
      inputs: [{ path: "input.txt", hash: sha256Hex("alpha\n") }] }, 409);
    await request(plans, { ...plan, reviewSource: { ...reviewSource, recoveryToken: undefined } }, 409);
    await request(plans, { ...plan, reviewSource: { ...reviewSource, requestId: "prior" } }, 409);
    await request(plans, { ...plan, visibility: [] }, 403);
    await request(plans, { ...plan, paths: [{ path: "input.txt", operation: "delete" }] }, 409);
    writeFileSync(original, "second edit\n");
    await request(plans, plan, 409);
    const refreshed = await read();
    const recovered: ReviewFeedback = await request(resolve, { ...data, token: refreshed.recovery!.token, requestId: "updated" });
    assert.deepEqual(recovered.comments, feedback.comments);
    writeFileSync(original, "another task\n");
    assert.equal(reviewSuccessors(store).size, 0);
    const saved: PlanVersion = await request(plans, plan, 201);
    assert.equal(saved.state, "draft");
    assert.deepEqual(await request(plans, plan, 201), saved);
    await request(plans, { ...plan, requestId: "duplicate" }, 409);
    const old = await read();
    assert.equal(old.supersededByPlanId, saved.planId);
    assert.equal(old.recovery, undefined);
    assert.equal(old.canApply, false);
    await request(compare, undefined, 409);
    await request(resolve, input, 409);
    assert.equal(readFileSync(original, "utf8"), "another task\n");
    assert.equal(readFileSync(copy, "utf8"), "old proposal\n");
    assert.equal(readFileSync(join(next.sourcePath, "input.txt"), "utf8"), "another task\n");
  } finally { await close(); }
});

test("multi-file direct feedback is private, durable, idempotent and tied to complete candidate bytes", async t => {
  const base = createTempTestDir("review-direct-");
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = join(base, "project");
  const backups = join(base, "backups");
  const targetRoot = join(base, "restored");
  mkdirSync(root);
  mkdirSync(backups);
  const store = project(root);
  const { candidate, taskId, roundId, messageId } = await fixture(store);
  const url = "/api/reviews/direct/b";
  const get = url + "?viewerRoleId=owner";
  const apply = "/api/direct-builds/b/apply";
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('b',?,'default',?,'dev',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, messageId, candidate.candidateId, taskId, roundId);
  mkdirSync(join(candidate.sourcePath, "src"));
  writeFileSync(join(candidate.sourcePath, "input.txt"), "beta\n");
  writeFileSync(join(candidate.sourcePath, "src/new.ts"), "a\nb\n");
  const binary = join(candidate.sourcePath, "file.bin");
  writeFileSync(binary, Buffer.from([0, 20]));
  const api = await serve(store);
  const { request, owner } = api;
  try {
    await request(url + "?roleId=other", undefined, 403);
    await request(get + "&roleId=other", undefined, 403);
    const review: ReviewSnapshot = await request(get);
    assert.equal(review.sourceMessageId, messageId);
    assert.equal(review.conversationId, "default");
    assert.equal(review.canApply, true);
    assert.equal(review.canFeedback, true);
    assert.equal(review.files.length, 3);
    assert.deepEqual(review.checks, []);
    const comments = [
      { path: "input.txt", side: "old", line: 1, text: "保留原始内容" },
      { path: "src/new.ts", side: "new", line: 1, endLine: 2, text: "改为单栏" },
    ];
    const data = { ...owner, requestId: "batch", digest: review.digest, comments };
    const submit = url + "/feedback";
    await request(submit, { ...data, viewerRoleId: "dev" }, 403);
    await request(submit, { ...data, workspaceBinding: null }, 409);
    for (const invalid of [{ path: "../input.txt" }, { path: "file.bin" }, { line: 25 },
        { side: "fake" }, { text: " " }, { acceptanceId: "unknown" }, { text: "a".repeat(1001) }]) {
      await request(submit, { ...data, comments: [comments[1], { ...comments[0], ...invalid }] }, 400);
    }
    assert.equal(store.hasTable("review_feedback"), false);
    const result: ReviewFeedback = await request(submit, data);
    await request(url + "/discard", { ...owner, digest: review.digest, confirmed: true }, 409);
    assert.equal(result.comments.length, 2);
    assert.equal(result.draft.sourceMessageId, messageId);
    assert.equal(result.draft.taskId, taskId);
    assert.deepEqual(result.draft.visibility.sort(), ["dev", "review"]);
    assert.ok(result.draft.body.includes("改为单栏") && result.draft.body.includes("保留原始内容"));
    assert.deepEqual(await request(submit, data), result);
    await request(submit, { ...data, comments: [comments[0]] }, 409);
    const { reviewSource, sourceMessageId, visibility } = result.draft;
    const plan = { workspaceBinding: owner.workspaceBinding, reviewSource, sourceMessageId, visibility, candidateId: "new" };
    await request("/api/collaboration/plans", { ...plan, visibility: [] }, 403);
    await request("/api/collaboration/plans", { ...plan, taskId, roundId }, 409);
    const nextRound = store.createDraftRound(taskId, result.draft.title);
    const next = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId, roundId: nextRound.id, operationId: "rework",
      inputs: ["input.txt"], exclusions: [],
    });
    const newPlan = {
      ...plan, requestId: "next-plan", taskId, roundId: nextRound.id, candidateId: next.candidateId,
      title: result.draft.title, body: result.draft.body, paths: result.draft.paths,
      inputs: [{ path: "input.txt", hash: sha256Hex("alpha\n") }],
      acceptance: result.draft.acceptance.map(assertion => ({ id: "A1", assertion })),
    };
    const adopt = { ...owner, reviewDigest: review.digest, confirmed: true };
    await request(apply, { ...adopt, viewerRoleId: "dev" }, 403);
    await request(apply, { ...adopt, confirmed: false }, 400);
    await request(apply, { ...adopt, reviewDigest: undefined }, 400);
    writeFileSync(binary, Buffer.from([0, 21]));
    await request(submit, { ...data, requestId: "stale" }, 409);
    await request(apply, adopt, 409);
    await request("/api/collaboration/plans", plan, 409);
    assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "alpha\n");
    const changed = await request(get);
    assert.notEqual(changed.digest, review.digest);
    assert.deepEqual(changed.feedback, [result]);
    writeFileSync(join(root, "input.txt"), "manual\n");
    assert.deepEqual((await request(get)).conflicts, ["input.txt"]);
    await request(apply, { ...adopt, reviewDigest: changed.digest }, 409);
    assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "manual\n");
    writeFileSync(join(root, "input.txt"), "alpha\n");
    writeFileSync(binary, Buffer.from([0, 20]));
    const saved = await request("/api/collaboration/plans", newPlan, 201);
    assert.equal(saved.state, "draft");
    assert.equal(saved.taskId, taskId);
    assert.equal(saved.sourceMessageId, messageId);
    assert.notEqual(saved.candidateId, candidate.candidateId);
    assert.equal((await request("/api/collaboration/plans", newPlan, 201)).planId, saved.planId);
    await request("/api/collaboration/plans", { ...newPlan, requestId: "next-plan-2" }, 409);
    assert.equal(reviewSuccessors(store).get("direct:b"), saved.planId);
    const oldReview = await request(get);
    assert.equal(oldReview.supersededByPlanId, saved.planId);
    assert.equal(oldReview.canApply, false);
    assert.equal(oldReview.canFeedback, false);
    await request(url + "/discard", { ...owner, digest: review.digest, confirmed: true }, 409);
    await request(apply, adopt, 409);
    await request(submit, { ...data, requestId: "another" }, 409);
    assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "alpha\n");
    const collab = new CollaborationStore(store);
    collab.setConfig({ expectedRevision: 0, requestId: "roles", implementationRoleId: "dev",
      reviewRoleId: "review", discussionRoleId: null });
    const frozen = await freeze(api, collab, saved);
    const revised: ReviewSnapshot = await request("/api/reviews/round/" + frozen.id + "?viewerRoleId=owner");
    assert.equal(revised.followUp?.candidateId, candidate.candidateId);
    assert.equal(revised.followUp?.kind, "direct");
    assert.equal(revised.followUp?.requestId, result.requestId);
    assert.deepEqual(revised.followUp?.comments.map(c => c.text), comments.map(c => c.text));
    assert.deepEqual(revised.feedback, []);
    const revisedPath = join(next.sourcePath, "input.txt");
    writeFileSync(revisedPath, "beta corrected\n");
    const refreshed = await request("/api/reviews/round/" + frozen.id + "?viewerRoleId=owner");
    const compare = "/api/reviews/round/" + frozen.id + "?" + new URLSearchParams({
      viewerRoleId: "owner", file: "input.txt", digest: refreshed.digest, previousDigest: review.digest,
      feedbackId: result.requestId,
    });
    const directComparison = await request(compare);
    assert.deepEqual(directComparison.previous, { ...reviewSource, candidateId: candidate.candidateId });
    assert.match(directComparison.file.diff, /\n-beta\n\+beta corrected$/);
    rmSync(join(candidate.sourcePath, "input.txt"));
    await request(compare, undefined, 409);
    writeFileSync(join(candidate.sourcePath, "input.txt"), "beta\n");
    writeFileSync(revisedPath, "alpha\n");
    const backup = await createBackup(store, {
      projectId: store.projectId, operationId: "review-backup", destinationRoot: backups, includeProjectPaths: ["input.txt"],
    });
    restoreBackup({
      operationId: "review-restore", backupPath: backup.backupPath, expectedManifestHash: backup.manifestHash,
      expectedProjectId: store.projectId, targetRoot,
    });
  } finally { await api.close(); }
  const ro = await serve(WorkspaceStore.open(targetRoot));
  try {
    const reopened: ReviewSnapshot = await ro.request(get);
    assert.equal(reopened.feedback.length, 1);
    assert.ok(reopened.supersededByPlanId);
    assert.equal(reopened.canFeedback, false);
    await ro.request(url + "/feedback", ro.owner, 403);
    await ro.request(url + "/discard", { ...ro.owner, digest: reopened.digest, confirmed: true }, 403);
    await ro.request(apply, ro.owner, 403);
  } finally { await ro.close(); }
});

test("a closed revision compares both linked proposals after reopening, never later workspace edits", async t => {
  const root = createTempTestDir("review-adopted-revision-");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = project(root);
  const { candidate, taskId, roundId, messageId } = await fixture(store);
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('first',?,'default',?,'dev',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, messageId, candidate.candidateId, taskId, roundId);
  const original = join(root, "input.txt");
  const firstFile = join(candidate.sourcePath, "input.txt");
  writeFileSync(firstFile, "first proposal\n");
  const collab = new CollaborationStore(store);
  collab.setConfig({ expectedRevision: 0, requestId: "roles", implementationRoleId: "dev",
    reviewRoleId: "review", discussionRoleId: null });
  const first = "/api/reviews/direct/first";
  const api = await serve(store);
  let compare: string, control: string, nextFile: string, reviewPath: string;
  try {
    const { request, owner } = api;
    const prior: ReviewSnapshot = await request(first + "?viewerRoleId=owner");
    const feedback: ReviewFeedback = await request(first + "/feedback", {
      ...owner, requestId: "notes", digest: prior.digest, comments: [
        { path: "input.txt", side: "new", line: 1, text: "改为 alpha-verified" },
      ],
    });
    const round = store.createDraftRound(taskId, feedback.draft.title);
    const next = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId, roundId: round.id, operationId: "revise", inputs: ["input.txt"], exclusions: [],
    });
    nextFile = join(next.sourcePath, "input.txt");
    const plan = await request("/api/collaboration/plans", {
      workspaceBinding: owner.workspaceBinding, reviewSource: feedback.draft.reviewSource, requestId: "revision",
      taskId, roundId: round.id, candidateId: next.candidateId, sourceMessageId: messageId,
      visibility: feedback.draft.visibility, title: feedback.draft.title, body: feedback.draft.body, paths: feedback.draft.paths,
      inputs: [{ path: "input.txt", hash: sha256Hex("alpha\n") }],
      acceptance: feedback.draft.acceptance.map(assertion => ({ id: "A1", assertion })),
    }, 201);
    const frozen = await freeze(api, collab, plan);
    control = "/api/development/rounds/" + frozen.id;
    const input = { ...owner, expectedRevision: frozen.revision, manifestHash: frozen.manifestHash, confirmed: true };
    const run = await request(control + "/execute", input);
    assert.equal(run.state, "verified", run.failureReason);
    reviewPath = "/api/reviews/round/" + frozen.id + "?viewerRoleId=owner";
    const revised: ReviewSnapshot = await request(reviewPath);
    compare = reviewPath + "&" + new URLSearchParams({
      file: "input.txt", digest: revised.digest, previousDigest: prior.digest, feedbackId: feedback.requestId,
    });
    assert.match((await request(compare)).file.diff, /\n-first proposal\n\+alpha-verified$/);
    const applied = await request(control + "/apply", {
      ...input, requestId: "firm", expectedRevision: revised.revision, reviewDigest: revised.digest, closeAfterApply: true,
    });
    assert.equal(applied.closure.status, "complete", applied.closureWarning);
  } finally { await api.close(); }

  const reopened = WorkspaceStore.open(root);
  const { request, owner, close } = await serve(reopened);
  try {
    const compared = await request(compare);
    assert.match(compared.file.diff, /\n-first proposal\n\+alpha-verified$/);
    assert.doesNotMatch(compared.file.diff, /\n-alpha\n/);
    assert.equal((await request(first + "?viewerRoleId=owner")).canApply, false);
    await request(compare.replace("feedbackId=notes", "feedbackId=other"), undefined, 409);
    await request(compare.replace("file=input.txt", "file=other.txt"), undefined, 404);
    writeFileSync(original, "a later edit\n");
    await request(compare, undefined, 409);
    assert.equal(readFileSync(original, "utf8"), "a later edit\n");
    writeFileSync(original, "alpha-verified\n");
    writeFileSync(firstFile, "other first proposal\n");
    await request(compare, undefined, 409);
    writeFileSync(firstFile, "first proposal\n");
    writeFileSync(nextFile, "other revision\n");
    const altered = await request(reviewPath);
    await request(compare.replace("digest=" + compared.digest, "digest=" + altered.digest), undefined, 409);
    writeFileSync(nextFile, "alpha-verified\n");
    const snapshot = reopened.db.prepare("UPDATE apply_snapshots SET before_bytes=? WHERE owner=? AND path='input.txt'");
    snapshot.run(Buffer.from("forged"), compared.id);
    await request(compare, undefined, 409);
    snapshot.run(Buffer.from("alpha\n"), compared.id);
    assert.deepEqual(await request(compare), compared);
    await request(control + "/rollback", { ...owner, confirmed: true, paths: ["input.txt"] });
    await request(compare, undefined, 409);
  } finally { await close(); }
});

for (const annotated of [false, true]) test("round conflict recovery preserves references and criteria " +
    (annotated ? "with distinctly numbered notes on consecutive proposals" : "with no notes and an embedded preamble"), async t => {
  const root = createTempTestDir("review-recover-round-");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = project(root);
  const taskId = store.createDraftTask("排版").id;
  const sourceMessageId = store.sendMessage({ author: "owner", body: "修改阅读页", audience: [] }).id;
  const original = join(root, "input.txt");
  const reference = join(root, "reference.txt");
  writeFileSync(reference, "reference\n");
  const copy = (operationId: string) => createSnapshotCandidate(store, {
    projectId: store.projectId, taskId, roundId: store.createDraftRound(taskId, operationId).id,
    operationId, inputs: ["input.txt", "reference.txt"], exclusions: [],
  });
  const candidate = await copy("original");
  const collab = new CollaborationStore(store);
  collab.setConfig({ expectedRevision: 0, requestId: "roles", implementationRoleId: "dev",
    reviewRoleId: "review", discussionRoleId: null });
  const inputs = () => ["input.txt", "reference.txt"].map(path => ({ path, hash: sha256Hex(readFileSync(join(root, path))) }));
  const plan = await collab.createPlan({
    requestId: "plan", taskId, roundId: candidate.roundId, candidateId: candidate.candidateId, sourceMessageId,
    title: "排版", body: "修改为 alpha-verified，参考最新样式",
    paths: [{ path: "input.txt", operation: "modify" }], inputs: inputs(),
    acceptance: [{ id: "A1", assertion: "[独立审查] 改为 alpha-verified" }], visibility: ["dev", "review"],
  });
  const api = await serve(store);
  const { request, owner, workspaceBinding } = api;
  try {
    const frozen = await freeze(api, collab, plan);
    const control = "/api/development/rounds/" + frozen.id;
    const url = "/api/reviews/round/" + frozen.id;
    const read = (): Promise<ReviewSnapshot> => request(url + "?viewerRoleId=owner");
    const input = { ...owner, expectedRevision: frozen.revision, manifestHash: frozen.manifestHash, confirmed: true };
    const run = await request(control + "/execute", input);
    assert.equal(run.state, "verified", run.failureReason);
    writeFileSync(original, "other task\n");
    const review = await read();
    assert.deepEqual(review.recovery?.paths, ["input.txt"]);
    await request(control + "/apply", {
      ...input, requestId: "apply", expectedRevision: review.revision, reviewDigest: review.digest,
    }, 409);
    const failed = await read();
    assert.equal(failed.state, "apply_conflict");
    assert.ok(failed.recovery?.token);
    assert.notEqual(failed.recovery.token, review.recovery?.token);
    const note = { path: "input.txt", side: "new", line: 1, text: "保留页眉" };
    const action = { ...owner, digest: failed.digest, token: failed.recovery.token,
      comments: annotated ? [note] : [], requestId: "resolve" };
    const compare = url + "?viewerRoleId=owner&file=input.txt&digest=" + action.digest + "&recoveryToken=" + action.token;
    assert.match((await request(compare)).file.diff, /\n-other task\n\+alpha-verified/);
    await request(compare.replace("input.txt", "reference.txt"), undefined, 404);
    await request(url + "/resolve", { ...action, token: review.recovery?.token }, 409);
    writeFileSync(reference, "changed\n");
    await request(compare, undefined, 409);
    await request(url + "/resolve", action, 409);
    writeFileSync(reference, "reference\n");
    const feedback: ReviewFeedback = await request(url + "/resolve", action);
    assert.deepEqual(feedback.comments.map(c => c.text), action.comments.map(c => c.text));
    const { draft } = feedback;
    assert.deepEqual(draft.paths, plan.paths);
    assert.deepEqual(draft.references, ["reference.txt"]);
    assert.deepEqual(draft.acceptance, plan.acceptance.map(a => a.assertion));
    assert.ok(draft.body.includes(plan.body));
    if (!annotated) assert.doesNotMatch(draft.body, /旧版批注/);
    const next = await copy("recover");
    const proposal = { workspaceBinding, taskId, sourceMessageId, requestId: "proposal",
      roundId: next.roundId, candidateId: next.candidateId, title: draft.title, body: draft.body,
      reviewSource: draft.reviewSource, visibility: draft.visibility, paths: draft.paths,
      inputs: inputs(), acceptance: plan.acceptance };
    await request("/api/collaboration/plans", { ...proposal, inputs: proposal.inputs.slice(0, 1) }, 409);
    const revision = await request("/api/collaboration/plans", proposal, 201);
    assert.equal(revision.state, "draft");
    assert.equal((await read()).supersededByPlanId, revision.planId);
    const versions = "/api/collaboration/plans/" + revision.planId + "/versions";
    const { sourceMessageId: source, reviewSource, ...fields } = proposal;
    const supplement = "新增要求：保留今天修改的样式。";
    const editedBody = annotated ? draft.body.replace("保留页眉", "保留页眉及背景") : "引用上个版本：\n" + draft.body;
    const edit = { ...fields, expectedVersion: 1, requestId: "edit", body: editedBody + "\n" + supplement };
    await request(versions, { ...edit, inputs: inputs().slice(0, 1) }, 409);
    await request(versions, { ...edit, paths: [{ path: "reference.txt", operation: "modify" }] }, 409);
    const other = await copy("unrelated");
    await request(versions, { ...edit, candidateId: other.candidateId, roundId: other.roundId }, 409);
    const edited = await request(versions, edit, 201);
    const nextRound = await freeze(api, collab, edited);
    const nextUrl = "/api/reviews/round/" + nextRound.id;
    const revised: ReviewSnapshot = await request(nextUrl + "?viewerRoleId=owner");
    assert.equal(revised.followUp?.recoveryToken, action.token);
    assert.deepEqual(revised.followUp?.comments.map(c => c.text), action.comments.map(c => c.text));
    assert.equal(revised.canApply, false);
    assert.equal(readFileSync(original, "utf8"), "other task\n");
    assert.equal(readFileSync(join(next.sourcePath, "input.txt"), "utf8"), "other task\n");
    const executed = await request("/api/development/rounds/" + nextRound.id + "/execute", {
      ...owner, expectedRevision: nextRound.revision, manifestHash: nextRound.manifestHash, confirmed: true,
    });
    assert.equal(executed.state, "verified", executed.failureReason);
    writeFileSync(original, "another task\n");
    const again: ReviewSnapshot = await request(nextUrl + "?viewerRoleId=owner");
    assert.ok(again.recovery?.token);
    const repeated: ReviewFeedback = await request(nextUrl + "/resolve", {
      ...owner, digest: again.digest, requestId: "repeat", token: again.recovery.token,
      comments: annotated ? [{ ...note, text: "核对页脚" }] : [],
    });
    assert.equal(repeated.draft.title, draft.title);
    if (annotated) {
      assert.ok(repeated.draft.body.includes(plan.body));
      assert.ok(repeated.draft.body.includes(supplement));
      assert.equal(repeated.draft.body.match(/请在最新项目副本/g)?.length, 1);
      assert.match(repeated.draft.body, /更早版本[^\n]*\n1\. input\.txt 修改后 第 1 行 保留页眉及背景/);
      assert.match(repeated.draft.body, /本次[^\n]*\n2\. input\.txt 修改后 第 1 行 核对页脚/);
      assert.equal(repeated.draft.body.match(/旧版批注 · 本次/g)?.length, 1);
    } else {
      assert.ok(repeated.draft.body.endsWith(edit.body), "a quoted preamble must remain part of the user's text");
    }
    assert.equal(readFileSync(original, "utf8"), "another task\n");
  } finally { await api.close(); }
});

for (const action of ["adopt", "revise"]) test("approved round rejects stale evidence before " + action, async () => {
  const root = createTempTestDir("review-round-");
  const store = project(root);
  const { candidate, taskId, roundId, messageId } = await fixture(store, []);
  const collab = new CollaborationStore(store);
  collab.setConfig({ expectedRevision: 0, requestId: "roles", implementationRoleId: "dev",
    reviewRoleId: "review", discussionRoleId: null });
  const plan = await collab.createPlan({
    requestId: "plan", taskId, roundId, candidateId: candidate.candidateId, title: "排版", body: "修改为 alpha-verified",
    sourceMessageId: messageId, paths: [{ path: "input.txt", operation: "modify" }],
    inputs: [{ path: "input.txt", hash: sha256Hex("alpha\n") }],
    acceptance: [{ id: "A1", assertion: "[独立审查] 改为 alpha-verified" }], visibility: ["dev", "review"],
  });
  const api = await serve(store);
  const { request, workspaceBinding, owner } = api;
  try {
    const frozen = await freeze(api, collab, plan);
    const control = "/api/development/rounds/" + frozen.id;
    const input = { ...owner, expectedRevision: frozen.revision, manifestHash: frozen.manifestHash, confirmed: true };
    const run = await request(control + "/execute", input);
    assert.equal(run.state, "verified", run.failureReason);
    const reviewPath = "/api/reviews/round/" + frozen.id;
    const get = reviewPath + "?viewerRoleId=owner";
    const review: ReviewSnapshot = await request(get);
    assert.equal(review.reviewVerdict, "approved");
    assert.equal(review.implementationName, "实施");
    assert.equal(review.reviewerName, "审核");
    assert.deepEqual(review.acceptance, plan.acceptance);
    assert.equal(review.canApply, true);
    const feedback = { ...owner, digest: review.digest, requestId: "batch", comments: [
      { path: "input.txt", side: "new", line: 1, text: "修订格式", acceptanceId: "A1" },
    ] };
    const record: ReviewFeedback = await request(reviewPath + "/feedback", feedback);
    assert.equal(record.draft.taskId, taskId);
    const adopt = { ...input, requestId: "apply", expectedRevision: review.revision, reviewDigest: review.digest };
    const target = join(candidate.sourcePath, "input.txt");
    const before = readFileSync(target);
    writeFileSync(target, "stale\n");
    await request(control + "/apply", adopt, 409);
    await request(reviewPath + "/feedback", { ...feedback, requestId: "stale" }, 409);
    const stale = await request(get);
    assert.equal(stale.canApply, false);
    assert.deepEqual(stale.conflicts, ["input.txt"]);
    assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "alpha\n");
    writeFileSync(target, before);
    if (action === "revise") {
      const nextRound = store.createDraftRound(taskId, record.draft.title);
      const next = await createSnapshotCandidate(store, {
        projectId: store.projectId, taskId, roundId: nextRound.id, operationId: "rework",
        inputs: ["input.txt"], exclusions: [],
      });
      // A newer unselected batch must not replace the linked one. Edited plan text
      // and re-used criterion IDs do not change the source of truth either.
      await request(reviewPath + "/feedback", { ...feedback, requestId: "other",
        comments: [{ ...feedback.comments[0], text: "不应随该批次返回" }] });
      const revisionInput = {
        workspaceBinding, reviewSource: record.draft.reviewSource, requestId: "next",
        taskId, roundId: nextRound.id, candidateId: next.candidateId,
        sourceMessageId: messageId, visibility: record.draft.visibility, title: record.draft.title,
        body: "请保留文件格式", paths: record.draft.paths, inputs: plan.inputs,
        acceptance: [{ id: "A1", assertion: "[独立审查] 文件格式" }],
      };
      await request("/api/collaboration/plans", { ...revisionInput,
        reviewSource: { ...record.draft.reviewSource, requestId: "forged" } }, 409);
      const revision = await request("/api/collaboration/plans", revisionInput, 201);
      assert.equal((await request(get)).supersededByPlanId, revision.planId);
      await request(control + "/apply", adopt, 409);
      await request(control + "/apply", { ...adopt, reviewDigest: undefined }, 409);
      const versions = "/api/collaboration/plans/" + revision.planId + "/versions";
      const { reviewSource, sourceMessageId, ...fields } = revisionInput;
      const edit = { ...fields, requestId: "edit", expectedVersion: 1 };
      await request(versions, { ...edit, visibility: [] }, 403);
      await request(versions, { ...edit, visibility: ["other"] }, 403);
      const otherTask = store.createDraftTask("另一个任务");
      const unrelatedRound = store.createDraftRound(otherTask.id, "其他轮次");
      const unrelated = await createSnapshotCandidate(store, {
        projectId: store.projectId, taskId: otherTask.id, roundId: unrelatedRound.id, operationId: "unrelated",
        inputs: ["input.txt"], exclusions: [],
      });
      await request(versions, { ...edit, taskId: otherTask.id, roundId: unrelatedRound.id, candidateId: unrelated.candidateId }, 409);
      const edited = await request(versions, edit, 201);
      const revised = await freeze(api, collab, edited);
      const url = "/api/reviews/round/" + revised.id;
      await request(url + "?viewerRoleId=other", undefined, 403);
      const snapshot: ReviewSnapshot = await request(url + "?viewerRoleId=owner");
      assert.equal(snapshot.planVersion, 2);
      assert.deepEqual(snapshot.followUp, {
        ...reviewSource, candidateId: candidate.candidateId, createdAt: record.createdAt,
        comments: [{ ...feedback.comments[0], assertion: plan.acceptance[0].assertion, endLine: 1 }],
      });
      assert.deepEqual(snapshot.feedback, []);
      assert.deepEqual(snapshot.acceptance, revisionInput.acceptance);
      assert.equal((await request(get)).feedback.length, 2);

      // The owner can compare only the proposed contents linked by this exact feedback batch.
      const revisionTarget = join(next.sourcePath, "input.txt");
      const loadRevision = async () => request(url + "?viewerRoleId=owner") as Promise<ReviewSnapshot>;
      const compare = (version: ReviewSnapshot, params: Record<string, string> = {}) => url + "?" + new URLSearchParams({
        viewerRoleId: "owner", file: "input.txt", digest: version.digest, previousDigest: review.digest,
        feedbackId: record.requestId, ...params,
      });
      await request(compare(snapshot), undefined, 409); // This version has not changed the file.
      writeFileSync(revisionTarget, "alpha-revised\n");
      const changed = await loadRevision();
      const comparison = await request(compare(changed));
      assert.deepEqual(comparison.previous, { ...reviewSource, candidateId: candidate.candidateId });
      assert.equal(comparison.digest, changed.digest);
      assert.equal(comparison.candidateId, next.candidateId);
      assert.equal(comparison.unchanged, false);
      assert.match(comparison.file.diff, /\n-alpha-verified\n\+alpha-revised$/);
      assert.doesNotMatch(comparison.file.diff, /\n-alpha\n/);
      await request(compare(changed, { viewerRoleId: "other" }), undefined, 403);
      await request(compare(changed, { feedbackId: "other" }), undefined, 409);
      await request(compare(changed, { previousDigest: "forged" }), undefined, 409);
      await request(compare(changed, { file: "other.txt" }), undefined, 404);
      await request(compare(changed) + "&feedbackId=other", undefined, 400);
      writeFileSync(target, "changed-after-review\n");
      await request(compare(changed), undefined, 409);
      writeFileSync(target, before);
      writeFileSync(revisionTarget, Buffer.from([0, 1]));
      await request(compare(changed), undefined, 409);
      assert.equal((await request(compare(await loadRevision()))).file.binary, true);
      writeFileSync(revisionTarget, "z".repeat(512 * 1024 + 1));
      const oversized = await request(compare(await loadRevision()));
      assert.equal(oversized.file.truncated, true);
      assert.equal(oversized.file.diff, "");
      writeFileSync(revisionTarget, "alpha\n");
      const checked = await request("/api/development/rounds/" + revised.id + "/execute", {
        ...owner, expectedRevision: revised.revision, manifestHash: revised.manifestHash, confirmed: true,
      });
      assert.equal(checked.state, "verified", checked.failureReason);
      const verified = await loadRevision();
      assert.equal((await request(compare(verified))).unchanged, true);
      assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "alpha\n");
      const accepted = await request("/api/development/rounds/" + revised.id + "/apply", {
        ...owner, requestId: "apply-revision", expectedRevision: verified.revision, manifestHash: revised.manifestHash,
        confirmed: true, reviewDigest: verified.digest,
      });
      assert.equal(accepted.state, "applied");
      assert.equal((await request(compare(verified))).unchanged, true);
      return;
    }
    const applied = await request(control + "/apply", adopt);
    assert.equal(applied.state, "applied");
    assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "alpha-verified\n");
  } finally {
    await api.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("execution preview checks phase, role and config version without dispatching or falling back to Codex", async () => {
  const root = createTempTestDir("execution-preview-");
  const store = project(root);
  store.addRole({ id: "api", name: "API", kind: "review", backend: "openai-api" });
  store.addRole({ id: "dsh", name: "DSH", kind: "review", backend: "deepseek-harness" });
  const api = await serve(store);
  const { request, owner } = api;
  try {
    const endpoint = "/api/execution/preview";
    const body = { ...owner, phase: "direct", roleId: "dev", configVersion: 1 };
    const allowed = await request(endpoint, body);
    assert.equal(allowed.access, "patch");
    assert.equal(allowed.available, true, allowed.reason);
    await request(endpoint, { ...body, configVersion: 3 }, 409);
    for (const [roleId, phase] of [["api", "plan_review"], ["dsh", "verification"], ["other", "direct"], ["review", "direct"]]) {
      const blocked = await request(endpoint, { ...body, roleId, phase });
      assert.equal(blocked.backend, store.getRole(roleId)?.backend);
      assert.equal(blocked.available, false);
      assert.ok(blocked.reason);
    }
    const message = await request("/api/messages", { body: "test", author: "owner", mentions: ["other"], mode: "build" }, 201);
    assert.equal(message.dispatch.status, "blocked");
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM agent_requests").get()?.n, 0);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM direct_builds").get()?.n, 0);
  } finally {
    await api.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
