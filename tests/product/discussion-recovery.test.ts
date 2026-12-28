import assert from "node:assert/strict";
import test from "node:test";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { resumeFailure } from "../../packages/execution/resume-receipt.ts";
import { currentMemberChat } from "../../packages/collaboration/discussion-recovery.ts";
import { recoveryFixture } from "./fixtures/discussion-recovery.ts";

async function interrupted(at: "after_job_enqueue" | "after_job_terminal") {
  let crash = false;
  const f = await recoveryFixture({ interrupt: { onStage(stage) {
    if (!crash && stage === at) {
      crash = true;
      throw new Error("simulated exit");
    }
  } } });
  try {
    const id = await f.send("项目中断后继续");
    for (let i = 0; i < 800 && !crash; i++) await new Promise(done => setTimeout(done, 40));
    assert.equal(crash, true);
    await new Promise(done => setImmediate(done));
    const disc = f.collab.getDiscussion(id);
    assert.equal(disc.state, "running");
    return { ...f, id, jobId: disc.steps!.at(-1)!.jobId! };
  } catch (error) {
    await f.close();
    throw error;
  }
}

test("only a live dispatch can retain an edited member's frozen model, never a revoked scope or reset identity", async () => {
  const f = await interrupted("after_job_enqueue");
  try {
    const { db } = f.store;
    const disc = f.collab.getDiscussion(f.id);
    const active = () => currentMemberChat(f.store, disc, "dispatch");
    assert.equal(currentMemberChat(f.store, disc), true);
    f.store.updateRoleConfig("impl", { backend: "codex-app-server", provider: "openai", model: "gpt-5.4", effort: "high" });
    assert.equal(active(), true);
    assert.equal(currentMemberChat(f.store, disc), false);
    for (const change of [
      "UPDATE member_bindings SET generation=generation+1 WHERE role_id='impl'",
      "UPDATE roles SET deleted_at='removed' WHERE id='impl'",
      "UPDATE roles SET backend='none', agent_config='none' WHERE id='impl'",
      "UPDATE roles SET provider='other' WHERE id='impl'",
      "UPDATE roles SET config_version=config_version-1 WHERE id='impl'",
      "UPDATE conversations SET archived_at='closed'",
      "UPDATE messages SET audience='rev'",
      "UPDATE project_discussion_scopes SET status='closed'",
    ]) {
      db.exec("SAVEPOINT revoked");
      try {
        db.exec(change);
        assert.equal(active(), false, change);
      } finally {
        db.exec("ROLLBACK TO revoked; RELEASE revoked");
      }
    }
    assert.equal(f.requests().length, 0);
  } finally { await f.close(); }
});

test("an unrelated resume cannot interrupt a running chat, verified unstarted claims retain their job", async () => {
  const f = await interrupted("after_job_enqueue");
  const queue = new RunQueue(f.store, { backends: [f.host.codex!], onStage(stage) {
    if (stage === "after_claim") throw new Error("claim without spawn");
  } });
  try {
    assert.throws(() => f.host.orchestrator!.resumeDiscussion("missing", { expectedRevision: 1, requestId: "missing" }));
    assert.equal(f.collab.getDiscussion(f.id).state, "running");
    await assert.rejects(queue.startNext(f.jobId), /claim without spawn/);
    f.collab.reconcileOnOpen();
    const unknown = f.collab.getDiscussion(f.id);
    assert.equal(unknown.recovery?.action, "verify");
    const path = "collaboration/discussions/" + f.id + "/resume";
    await f.post(path, { expectedRevision: unknown.revision, requestId: "unsafe", rebuildSession: true }, 409);
    await f.post("queue/" + f.jobId + "/recover");
    const paused = f.collab.getDiscussion(f.id);
    assert.equal(paused.state, "paused");
    assert.equal(paused.steps![0].state, "queued");
    assert.equal(f.requests().length, 0);
    await f.post(path, { expectedRevision: paused.revision, requestId: "resume" });
    const done = await f.wait(f.id);
    assert.equal(done.state, "completed");
    assert.equal(done.steps![0].jobId, f.jobId);
    assert.equal(f.requests().length, 1);
  } finally {
    await queue.close();
    await f.close();
  }
});

test("recovered receipts finish a discussion exactly once without redispatch", async () => {
  const f = await interrupted("after_job_terminal");
  try {
    const { db } = f.store;
    db.prepare("UPDATE run_queue_jobs SET state='running',stage='after_receipt' WHERE id=?").run(f.jobId);
    db.prepare("UPDATE run_queue_attempts SET state='running',stage='after_receipt' WHERE job_id=?").run(f.jobId);
    f.collab.reconcileOnOpen();
    assert.equal(f.collab.getDiscussion(f.id).recovery?.action, "verify");
    await f.post("queue/" + f.jobId + "/recover");
    await f.post("queue/" + f.jobId + "/recover");
    const done = f.collab.getDiscussion(f.id);
    assert.equal(done.state, "completed");
    assert.equal(done.completedTurns, 1);
    assert.ok(done.steps![0].resultMessageId);
    assert.equal(f.requests().length, 1);
  } finally {
    await f.close();
  }
});

test("an unknown turn cannot be replayed, even after process clearance and owner acknowledgement", async () => {
  const f = await recoveryFixture({ scenario: "unknown-first-turn" });
  try {
    const id = await f.send("这条消息不能重复");
    const unknown = await f.wait(id);
    const jobId = unknown.steps![0].jobId!;
    assert.equal(unknown.state, "unknown");
    const resume = () => f.post("collaboration/discussions/" + id + "/resume", {
      expectedRevision: f.collab.getDiscussion(id).revision, requestId: "unsafe", rebuildSession: true,
    }, 409);
    await resume();
    await f.post("queue/" + jobId + "/recover");
    await resume();
    // The fixture process has exited. Simulate the OS clearance if it is
    // still pending, then exercise both sides of the consent boundary.
    f.store.db.prepare("UPDATE run_queue_jobs SET unknown_live_cleared=1 WHERE id=?").run(jobId);
    assert.equal(f.collab.getDiscussion(id).recovery?.action, "acknowledge");
    await resume();
    await f.post("queue/" + jobId + "/acknowledge", { requestId: "ack", allowNewExecution: true });
    assert.equal(f.collab.getDiscussion(id).recovery?.action, "settled");
    await resume();
    assert.equal(f.requests().length, 1);
    assert.equal(f.collab.getDiscussion(id).reservedTurns, 1);
  } finally {
    await f.close();
  }
});

test("native writer conflict retires only the local session and waits for a single manual rebuild", async () => {
  assert.equal(resumeFailure("thread abc already has an active writer"), "occupied");
  assert.equal(resumeFailure("database is locked"), "occupied");
  assert.equal(resumeFailure("failed to acquire rollout lock"), "occupied");
  assert.equal(resumeFailure("request timed out"), "unavailable");
  assert.equal(resumeFailure("thread not found on native store"), "missing");
  const f = await recoveryFixture({ scenario: "resume-active-writer" });
  try {
    const first = await f.wait(await f.send("青梅"));
    assert.equal(first.state, "completed");
    const id = await f.send("继续上次讨论");
    const failed = await f.wait(id);
    assert.equal(failed.state, "failed");
    assert.deepEqual(failed.recovery, { action: "rebuild", resumeFailure: "occupied" });
    const step = failed.steps![0];
    assert.equal(step.sessionId, first.steps![0].sessionId);
    const db = f.store.db;
    const session = db.prepare("SELECT status,native_available FROM agent_sessions WHERE id=?").get(step.sessionId!);
    assert.equal(session?.status, "closed");
    assert.equal(session?.native_available, 1);
    assert.equal(db.prepare("SELECT 1 FROM agent_attempts WHERE job_id=?").get(step.jobId!), undefined);
    const path = "collaboration/discussions/" + id + "/resume";
    const retry = { requestId: "once", expectedRevision: failed.revision, rebuildSession: true };
    await f.post(path, { ...retry, rebuildSession: false }, 409);
    db.exec("SAVEPOINT bad");
    try {
      db.exec("UPDATE requests SET result='{}' WHERE key LIKE 'codex-resume-rejected:%'");
      assert.equal(f.collab.getDiscussion(id).recovery, undefined);
    } finally { db.exec("ROLLBACK TO bad; RELEASE bad"); }
    assert.equal(f.requests().length, 1);
    await f.post(path, retry);
    await f.post(path, retry);
    const done = await f.wait(id);
    assert.equal(done.state, "completed");
    assert.equal(done.steps![0].id, step.id);
    assert.notEqual(done.steps![0].sessionId, step.sessionId);
    assert.equal(done.completedTurns, 1);
    assert.equal(f.requests().length, 2);
  } finally { await f.close(); }
});

test("member chat rebuilds only an undelivered rejected resume, in its original slot and scope", async () => {
  const f = await recoveryFixture();
  try {
    const { db } = f.store;
    const first = await f.wait(await f.send("上一条资料是青梅"));
    assert.equal(first.state, "completed");
    f.store.sendMessage({ author: "owner", body: "仅限审查者", audience: ["rev"] });
    const other = f.store.createConversation({ title: "另一条讨论" });
    f.store.sendMessage({ author: "owner", body: "另一个房间", conversationId: other.id });
    const id = await f.send("结合上一条资料回答");
    const failed = await f.wait(id);
    assert.equal(failed.recovery?.action, "rebuild");
    assert.equal(failed.recovery?.resumeFailure, "missing");
    assert.equal(failed.completedTurns, 0);
    const step = failed.steps!.at(-1)!;
    const resume = (overrides: object, status: number) => f.post("collaboration/discussions/" + id + "/resume", {
      expectedRevision: failed.revision, requestId: "manual", rebuildSession: true, ...overrides,
    }, status);
    await resume({ rebuildSession: false }, 409);
    await resume({ rebuildSession: "false" }, 400);
    await resume({ expectedRevision: failed.revision - 1 }, 409);
    db.prepare("UPDATE roles SET config_version=config_version+1 WHERE id='impl'").run();
    assert.equal(f.collab.getDiscussion(id).recovery?.action, "changed");
    await resume({}, 409);
    db.prepare("UPDATE roles SET config_version=config_version-1 WHERE id='impl'").run();
    db.prepare("UPDATE collaboration_discussions SET elapsed_ms=total_time_ms WHERE id=?").run(id);
    await resume({}, 409);
    db.prepare("UPDATE collaboration_discussions SET elapsed_ms=? WHERE id=?").run(failed.elapsedMs ?? 0, id);
    for (const mutation of [
      "UPDATE requests SET fingerprint='tampered' WHERE key LIKE 'codex-resume-rejected:%'",
      "UPDATE agent_requests SET prompt='different'",
      "UPDATE context_deliveries SET acknowledged_at='already delivered' WHERE acknowledged_at IS NULL",
      "UPDATE context_deliveries SET state='planned' WHERE state='failed'",
      "UPDATE collaboration_steps SET context_delivery_id=NULL WHERE state='failed'",
      "UPDATE collaboration_steps SET agent_request_id=NULL WHERE state='failed'",
      "UPDATE collaboration_steps SET session_id=NULL WHERE state='failed'",
      "UPDATE run_queue_jobs SET state='running' WHERE state='succeeded'",
      "UPDATE member_bindings SET generation=generation+1 WHERE role_id='impl'",
      "UPDATE member_bindings SET session_id=NULL WHERE role_id='impl'",
      "UPDATE member_bindings SET member_config_fingerprint='stale' WHERE role_id='impl'",
      "UPDATE messages SET body='伪造正文'",
      "UPDATE run_queue_jobs SET state='interrupted_unknown' WHERE state='failed'",
      "UPDATE collaboration_steps SET role_id='rev' WHERE state='failed'",
    ]) {
      db.exec("SAVEPOINT bad");
      try {
        db.exec(mutation);
        assert.notEqual(f.collab.getDiscussion(id).recovery?.action, "rebuild", mutation);
      } finally {
        db.exec("ROLLBACK TO bad; RELEASE bad");
      }
    }
    assert.equal(f.requests().length, 1);
    await resume({}, 200);
    await resume({}, 200);
    await resume({ requestId: "another" }, 409);
    const done = await f.wait(id);
    assert.equal(done.state, "completed");
    assert.equal(done.completedTurns, 1);
    assert.equal(done.reservedTurns, 1);
    const replacement = done.steps![0];
    assert.equal(replacement.id, step.id);
    assert.notEqual(replacement.jobId, step.jobId);
    assert.notEqual(replacement.sessionId, step.sessionId);
    assert.equal(db.prepare("SELECT state FROM run_queue_jobs WHERE id=?").get(step.jobId)?.state, "failed");
    const delivered = db.prepare("SELECT mode,state,context_text FROM context_deliveries WHERE agent_request_id=?")
      .get(replacement.agentRequestId)!;
    assert.equal(delivered.mode, "rebuild");
    assert.equal(delivered.state, "acknowledged");
    assert.match(String(delivered.context_text), /青梅/);
    assert.match(String(delivered.context_text), /结合上一条资料回答/);
    assert.doesNotMatch(String(delivered.context_text), /仅限审查者|另一个房间/);
    assert.equal(f.requests().length, 2);
  } finally {
    await f.close();
  }
});
