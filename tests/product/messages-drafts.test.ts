import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { attachText, postMessage, visibleMessages } from "../../packages/memory/messages.ts";
import { draftRound, draftTask, listDrafts } from "../../packages/collaboration/drafts.ts";
import { buildProjection } from "../../packages/graph/projection.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

function root(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  return mkdtempSync(join(resolve(configured), "messages-"));
}

test("messages persist attachments and filter by role", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Messages", [
      { id: "impl", name: "Implementation", kind: "implementation" },
      { id: "review", name: "Review", kind: "review" },
    ]);
    const message = postMessage(store, {
      roleId: "impl", author: "user", body: "hello", audience: ["review"],
      attachments: [attachText("note.txt", "evidence")], requestId: "request-1",
    });
    assert.equal(message.attachments[0].sha256.length, 64);
    assert.throws(() => postMessage(store, {
      roleId: "impl", author: "different", body: "hello", audience: ["review"],
      attachments: [attachText("note.txt", "evidence")], requestId: "request-1",
    }), /different content/);
    assert.throws(() => postMessage(store, {
      roleId: "impl", author: "user", body: "hello", audience: ["review"],
      attachments: [{ name: "note.txt", mime: "application/json", bytes: new TextEncoder().encode("evidence") }],
      requestId: "request-1",
    }), /different content/);
    assert.equal(postMessage(store, {
      roleId: "impl", author: "user", body: "hello", audience: ["review"],
      attachments: [attachText("note.txt", "evidence")], requestId: "request-1",
    }).id, message.id);
    assert.equal(visibleMessages(store, "review").length, 1);
    assert.equal(visibleMessages(store, "impl").length, 0);
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* disposable scratch */ }
  }
});

test("audience uses complete role ids and task requests are idempotent", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Isolation", [
      { id: "review", name: "Review", kind: "review" },
      { id: "review-private", name: "Review private", kind: "review" },
    ]);
    postMessage(store, {
      roleId: "review", author: "user", body: "private", audience: ["review-private"],
    });
    assert.equal(visibleMessages(store, "review").length, 0);
    assert.equal(visibleMessages(store, "review-private").length, 1);
    const first = draftTask(store, "Idempotent", "task-request");
    const second = draftTask(store, "Idempotent", "task-request");
    assert.equal(first.id, second.id);
    assert.throws(() => draftTask(store, "Different", "task-request"), /different content/);
    assert.equal(store.listTasks().length, 1);
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("draft tasks and rounds are synthetic and project consistently", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Drafts");
    const task = draftTask(store, "Draft task");
    const round = draftRound(store, task.id, "Draft round");
    assert.equal(task.synthetic, true);
    assert.equal(round.state, "draft");
    const drafts = listDrafts(store);
    assert.equal(drafts.tasks.length, 1);
    assert.equal(drafts.rounds.length, 1);
    const graph = buildProjection(store);
    assert.equal(graph.nodes.length, 2);
    assert.deepEqual(graph.edges, [{ from: task.id, to: round.id, kind: "contains" }]);
    assert.equal(graph.nodes.every((node) => node.synthetic), true);
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* disposable scratch */ }
  }
});

test("P4-T01: task dependencies support fork/join/independent, replay compatibility, validation, and legacy read-only DB", async () => {
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Deps");
    const taskA = draftTask(store, "A", "req-a");
    // Replay with explicit empty dependsOnTaskIds matches omitted request
    const taskAReplay = draftTask(store, "A", "req-a", []);
    assert.equal(taskAReplay.id, taskA.id);

    const taskB = draftTask(store, "B", "req-b", [taskA.id]);
    const taskC = draftTask(store, "C", "req-c", [taskA.id]);
    const taskD = draftTask(store, "D", "req-d", [taskC.id, taskB.id]);
    // Replay with differently ordered same dependency set returns same ID
    const taskDReplay = draftTask(store, "D", "req-d", [taskB.id, taskC.id]);
    assert.equal(taskDReplay.id, taskD.id);
    const taskE = draftTask(store, "E", "req-e");

    // Reject same requestId with different dependency set
    assert.throws(() => draftTask(store, "A", "req-a", [taskB.id]), /different content/);
    // Reject duplicate and missing dependencies without residue
    assert.throws(() => draftTask(store, "BadDup", "req-dup", [taskA.id, taskA.id]), /duplicate/);
    assert.throws(() => draftTask(store, "BadMiss", "req-miss", ["non-existent-task-id"]), /not found/);

    const graph = buildProjection(store);
    const alias: Record<string, string> = {
      [taskA.id]: "A",
      [taskB.id]: "B",
      [taskC.id]: "C",
      [taskD.id]: "D",
      [taskE.id]: "E",
    };
    const depPairs = graph.edges
      .filter((e) => e.kind === "depends_on")
      .map((e) => `${alias[e.from]}>${alias[e.to]}`)
      .sort();
    assert.deepEqual(depPairs, ["A>B", "A>C", "B>D", "C>D"]);
    assert.equal(graph.nodes.filter((n) => n.kind === "task").length, 5);
    assert.equal(typeof graph.revision, "string");
    assert.equal(graph.revision.length, 64);

    // Simulate legacy DB without task_dependencies table opened read-only
    store.db.exec("DROP TABLE task_dependencies");
    const dbPath = join(store.dataPath, "state.sqlite");
    store.close();
    const beforeSha = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    const legacyReadOnly = WorkspaceStore.open(path, { readOnly: true });
    const legacyGraph = buildProjection(legacyReadOnly);
    assert.deepEqual(legacyGraph.edges.filter((e) => e.kind === "depends_on"), []);
    legacyReadOnly.close();
    const afterSha = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    assert.equal(afterSha, beforeSha);
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* disposable scratch */ }
  }
});

test("FLOW-F03: buildProjection uses locator metadata without reading summary bodies on disk; detail endpoint verifies and rejects tampering", async () => {
  const { writeFileSync } = await import("node:fs");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "FlowF03");
    const task = draftTask(store, "T-F03", "req-t-f03");
    const r1 = draftRound(store, task.id, "round-001", "req-r1-f03");
    const r2 = draftRound(store, task.id, "round-002", "req-r2-f03");
    const summaryStore = new RoundSummaryStore(store);

    const w1 = summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: r1.id,
      operationId: "op-f03-r1",
      expectedVersion: 0,
      summary: {
        result: "verified",
        changes: "r1 changes",
        validation: "r1 ok",
        importantDefects: "none",
        remaining: "none",
        limitations: "none",
      },
    });
    const w2 = summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: r2.id,
      operationId: "op-f03-r2",
      expectedVersion: 0,
      summary: {
        result: "failed",
        changes: "r2 changes",
        validation: "r2 failed",
        importantDefects: "defect",
        remaining: "fix",
        limitations: "none",
      },
    });

    // Tamper r2 body on disk: buildProjection must NOT read disk bodies (stays metadata-only with verifiedBody=false)
    writeFileSync(join(store.root, w2.locator.path), "# tampered body\n", "utf8");
    const p1 = buildProjection(store);
    const p2 = buildProjection(store);
    assert.equal(p1.revision, p2.revision);
    assert.equal(p1.roundDetails[r1.id]?.summaryRef.available, true);
    assert.equal(p1.roundDetails[r1.id]?.summaryRef.verifiedBody, false);
    assert.equal(p1.roundDetails[r2.id]?.summaryRef.available, true);
    assert.equal(p1.roundDetails[r2.id]?.summaryRef.verifiedBody, false);

    // On-demand detail verification succeeds for intact r1 and rejects tampered r2
    assert.equal(summaryStore.getSummary(r1.id).locator.version, 1);
    assert.throws(() => summaryStore.getSummary(r2.id));

    // Writing v2 of r1 invalidates projection revision
    summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: r1.id,
      operationId: "op-f03-r1-v2",
      expectedVersion: w1.locator.version,
      summary: {
        result: "verified",
        changes: "r1 v2 changes",
        validation: "r1 v2 ok",
        importantDefects: "none",
        remaining: "none",
        limitations: "none",
      },
    });
    const p3 = buildProjection(store);
    assert.notEqual(p3.revision, p1.revision);
    assert.equal(p3.roundDetails[r1.id]?.summaryRef.version, 2);

    // Observed detail verification failure invalidates matching locator version+hash without reading disk bodies,
    // and automatically clears when a new version is written
    const observed = new Map([
      [
        r2.id,
        {
          projectId: store.projectId,
          roundId: r2.id,
          locatorVersion: w2.locator.version,
          locatorContentHash: w2.locator.contentHash,
          status: "tampered" as const,
          reason: "summary markdown contentHash mismatch",
        },
      ],
    ]);
    const pBlocked = buildProjection(store, { observedSummaryFailures: observed });
    assert.notEqual(pBlocked.revision, p3.revision);
    assert.equal(pBlocked.roundDetails[r2.id]?.summaryRef.available, false);
    assert.equal(pBlocked.roundDetails[r2.id]?.summaryRef.status, "tampered");
    assert.equal(pBlocked.roundDetails[r2.id]?.summaryRef.result, null);
    assert.equal(pBlocked.roundDetails[r2.id]?.verdict, "unknown");
    assert.equal(pBlocked.roundDetails[r2.id]?.verdictSource, "summary_blocked");
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* disposable scratch */ }
  }
});

test("FLOW-F04: buildProjection filters restricted round summary metadata, verdict, and evidence per viewerRoleId", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const { ResourceStore } = await import("../../packages/memory/resource-store.ts");
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "FlowF04", [
      { id: "impl", name: "Impl", kind: "implementation" },
      { id: "review", name: "Review", kind: "review" },
      { id: "outsider", name: "Outsider", kind: "review" },
    ]);
    const task = draftTask(store, "T-F04", "req-t-f04");
    const rPriv = draftRound(store, task.id, "round-private", "req-r-priv");

    // Seed a restricted collaboration plan bound to rPriv visible only to impl + review
    store.db.prepare(
      "INSERT INTO collaboration_plans (plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, state, fingerprint, created_at, updated_at) " +
      "VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '{}', ?, 'approved', 'fp-1', datetime('now'), datetime('now'))",
    ).run("plan-priv", store.projectId, "req-plan-1", task.id, rPriv.id, "cand-1", "Private Plan", "Secret body", JSON.stringify(["impl", "review"]));

    const summaryStore = new RoundSummaryStore(store);
    summaryStore.writeSummary({
      projectId: store.projectId,
      taskId: task.id,
      roundId: rPriv.id,
      operationId: "op-f04-priv",
      expectedVersion: 0,
      summary: {
        result: "failed",
        changes: "private changes",
        validation: "private fail",
        importantDefects: "secret defect",
        remaining: "fix",
        limitations: "none",
      },
    });
    const privDir = join(store.dataPath, "runtime", "producer-1");
    mkdirSync(privDir, { recursive: true });
    writeFileSync(join(privDir, "priv-artifact.txt"), "secret-material", "utf8");
    new ResourceStore(store).register({
      projectId: store.projectId,
      taskId: task.id,
      roundId: rPriv.id,
      operationId: "op-res-f04",
      kind: "temporary",
      producerId: "producer-1",
      path: ".personal-agent/runtime/producer-1",
      consumer: {
        consumerId: "c-1",
        taskId: task.id,
        roundId: rPriv.id,
        reason: "private check",
        releaseCondition: "after review",
        nextTrigger: "review",
      },
    });

    const ownerProj = buildProjection(store);
    assert.equal(ownerProj.roundDetails[rPriv.id]?.summaryRef.status, "available");
    assert.equal(ownerProj.roundDetails[rPriv.id]?.summaryRef.version, 1);
    assert.equal(ownerProj.roundDetails[rPriv.id]?.verdict, "failed");
    assert.ok((ownerProj.roundDetails[rPriv.id]?.evidenceRefs.length ?? 0) >= 2);

    const allowedProj = buildProjection(store, { viewerRoleId: "review" });
    assert.equal(allowedProj.roundDetails[rPriv.id]?.summaryRef.status, "available");
    assert.equal(allowedProj.roundDetails[rPriv.id]?.verdict, "failed");

    const deniedProj = buildProjection(store, { viewerRoleId: "outsider" });
    const deniedDetail = deniedProj.roundDetails[rPriv.id]!;
    assert.equal(deniedDetail.summaryRef.available, false);
    assert.equal(deniedDetail.summaryRef.status, "unauthorized");
    assert.equal(deniedDetail.summaryRef.version, null);
    assert.equal(deniedDetail.summaryRef.result, null);
    assert.equal(deniedDetail.summaryRef.contentHash, null);
    assert.equal(deniedDetail.verdict, "unknown");
    assert.equal(deniedDetail.verdictSource, "restricted");
    assert.deepEqual(deniedDetail.evidenceRefs, []);
    assert.deepEqual(deniedDetail.runs, []);
    assert.equal(deniedDetail.modelApiUsage, null);
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* disposable scratch */ }
  }
});

test("FLOW-F06: buildProjection resolves controlled resource paths against store.root instead of process.cwd", async () => {
  const { mkdirSync, renameSync, writeFileSync } = await import("node:fs");
  const { ResourceStore } = await import("../../packages/memory/resource-store.ts");
  const wsPath = root();
  const cwdPath = root();
  const oldCwd = process.cwd();
  try {
    const store = WorkspaceStore.initialize(wsPath, "FlowF06");
    const t1 = draftTask(store, "T1", "req-f06-t1");
    const t2 = draftTask(store, "T2", "req-f06-t2");
    const r1 = draftRound(store, t1.id, "round-1", "req-f06-r1");
    const r2 = draftRound(store, t2.id, "round-2", "req-f06-r2");

    const rel = ".personal-agent/runtime/shared";
    const abs = join(wsPath, rel);
    mkdirSync(abs, { recursive: true });
    writeFileSync(join(abs, "retained.txt"), "original", "utf8");

    const resources = new ResourceStore(store);
    const registered = resources.register({
      projectId: store.projectId,
      taskId: t1.id,
      roundId: r1.id,
      operationId: "op-f06-reg",
      kind: "temporary",
      producerId: "probe",
      path: rel,
      consumer: {
        consumerId: "c-first",
        taskId: t1.id,
        roundId: r1.id,
        reason: "fixture",
        releaseCondition: "first-reviewed",
        nextTrigger: "review",
      },
    });
    resources.retain({
      projectId: store.projectId,
      resourceId: registered.resourceId,
      operationId: "op-f06-ret",
      consumer: {
        consumerId: "c-second",
        taskId: t2.id,
        roundId: r2.id,
        reason: "shared",
        releaseCondition: "second-reviewed",
        nextTrigger: "review",
      },
    });
    const recordsBefore = JSON.stringify(resources.list());

    process.chdir(cwdPath);
    // 1. Present in workspace, absent in cwd -> available with both consumers & release conditions
    const pAvail = buildProjection(store);
    const evAvail = pAvail.roundDetails[r1.id]?.evidenceRefs.find((e) => e.id === registered.resourceId);
    assert.equal(evAvail?.status, "available");
    assert.equal(evAvail?.consumers?.length, 2);
    assert.deepEqual(
      evAvail?.consumers?.map((c) => c.releaseCondition).sort(),
      ["first-reviewed", "second-reviewed"],
    );

    // 2. Removed from workspace -> missing
    renameSync(abs, `${abs}-moved`);
    const pMissing = buildProjection(store);
    const evMissing = pMissing.roundDetails[r1.id]?.evidenceRefs.find((e) => e.id === registered.resourceId);
    assert.equal(evMissing?.status, "missing");

    // 3. Decoy exists in cwd while workspace resource is still missing -> MUST remain missing
    const decoyDir = join(cwdPath, rel);
    mkdirSync(decoyDir, { recursive: true });
    writeFileSync(join(decoyDir, "decoy.txt"), "not a workspace resource", "utf8");
    const pDecoy = buildProjection(store);
    const evDecoy = pDecoy.roundDetails[r1.id]?.evidenceRefs.find((e) => e.id === registered.resourceId);
    assert.equal(evDecoy?.status, "missing");

    // Resource records unchanged by projection reads
    assert.equal(JSON.stringify(resources.list()), recordsBefore);
    store.close();
  } finally {
    process.chdir(oldCwd);
    for (const dir of [wsPath, cwdPath]) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
    }
  }
});


