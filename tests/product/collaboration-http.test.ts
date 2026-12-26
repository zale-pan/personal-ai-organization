import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { CODEX_BACKEND_ID } from "../../packages/execution/codex-protocol.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir, resolveTestRoot } from "./test-root.ts";

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const FIXTURE_SERVER = resolve("tests/product/fixtures/codex-app-server.ts");

async function apiJson(url: string, token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${url}${path}`, {
    ...init,
    headers: {
      "x-pa-token": token,
      "origin": url,
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = await res.json() as Record<string, unknown>;
  return { status: res.status, ok: res.ok, body };
}

test("CO10/CO12: HTTP endpoints, unknown field rejection, viewerRoleId projection & zero sentinel leak", async () => {
  const base = mkdtempSync(join(tmpdir(), "pa-collab-http-"));
  const projRoot = join(base, "proj");
  const tracePath = join(base, "trace.jsonl");
  mkdirSync(projRoot, { recursive: true });
  writeFileSync(join(projRoot, "app.ts"), "export const app = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(projRoot, "Collab HTTP", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
    { id: "disc", name: "Discuss", kind: "discussion", agentConfig: CODEX_BACKEND_ID },
  ]);
  const host: WorkspaceHost = {
    store,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "ready", tracePath],
      appServerArgs: [FIXTURE_SERVER, "ready", tracePath],
    },
  };
  const token = "collab-http-token";
  const server = await startServer(host, { token });

  try {
    const stateOwner = await apiJson(server.url, token, "/api/state");
    assert.equal(stateOwner.status, 200);
    const binding = stateOwner.body.workspaceBinding;

    const cfgRes = await apiJson(server.url, token, "/api/collaboration/config", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        expectedRevision: 0,
        requestId: "http-cfg-1",
        implementationRoleId: "impl",
        reviewRoleId: "review",
        discussionRoleId: "disc",
      }),
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.body.revision, 1);

    const taskRes = await apiJson(server.url, token, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ title: "HTTP Plan Task", requestId: "ht-1" }),
    });
    const roundRes = await apiJson(server.url, token, "/api/rounds", {
      method: "POST",
      body: JSON.stringify({ taskId: taskRes.body.id, title: "R1", requestId: "hr-1" }),
    });
    const cand = await createCandidate(store, {
      projectId: store.projectId,
      taskId: String(taskRes.body.id),
      roundId: String(roundRes.body.id),
      inputs: ["app.ts"],
      exclusions: [],
      operationId: "hc-1",
    });

    // Reject unknown field `onStage` on POST /api/collaboration/discussions
    const msgRes = await apiJson(server.url, token, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: "impl",
        author: "PlanTrigger",
        body: "@Impl @Review let us plan",
        mentions: ["impl", "review"],
        audience: ["impl", "review"],
        requestId: "hm-1",
      }),
    });
    assert.equal(msgRes.status, 201);
    assert.deepEqual(msgRes.body.mentions, ["impl", "review"]);

    const badDisc = await apiJson(server.url, token, "/api/collaboration/discussions", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hd-bad",
        messageId: msgRes.body.id,
        taskId: taskRes.body.id,
        roundId: roundRes.body.id,
        candidateId: cand.candidateId,
        participantRoleIds: ["impl", "review"],
        visibility: ["impl", "review"],
        maxTurns: 2,
        onStage: "hack",
      }),
    });
    assert.equal(badDisc.status, 400);

    const discRes = await apiJson(server.url, token, "/api/collaboration/discussions", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hd-1",
        messageId: msgRes.body.id,
        taskId: taskRes.body.id,
        roundId: roundRes.body.id,
        candidateId: cand.candidateId,
        participantRoleIds: ["impl", "review"],
        visibility: ["impl", "review"],
        maxTurns: 2,
      }),
    });
    assert.equal(discRes.status, 201);
    assert.equal(discRes.body.state, "prepared");

    const startRes = await apiJson(server.url, token, `/api/collaboration/discussions/${String(discRes.body.id)}/start`, {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        expectedRevision: 1,
        requestId: "hd-start-1",
      }),
    });
    assert.equal(startRes.status, 200);

    // Wait for completion
    let discDone = startRes.body;
    for (let i = 0; i < 1000 && discDone.state === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      discDone = (await apiJson(server.url, token, `/api/collaboration/discussions/${String(discRes.body.id)}`)).body;
    }
    assert.equal(discDone.state, "completed");

    // Role isolation: discussion role CANNOT see ['impl', 'review'] discussion, messages, agentRequests, agentSessions, queue, or runs
    const discSecretState = await apiJson(server.url, token, "/api/state?roleId=disc");
    assert.equal(discSecretState.status, 200);
    assert.equal((discSecretState.body.messages as unknown[]).length, 0);
    assert.equal((discSecretState.body.agentRequests as unknown[]).length, 0);
    assert.equal((discSecretState.body.agentSessions as unknown[]).length, 0);
    assert.equal((discSecretState.body.queue as unknown[]).length, 0);
    assert.equal((discSecretState.body.runs as unknown[]).length, 0);
    assert.equal(JSON.stringify(discSecretState.body).includes(String(discRes.body.id)), false);
    const collabView = discSecretState.body.collaboration as { discussions: unknown[]; plans: unknown[]; knowledge: unknown[] };
    assert.equal(collabView.discussions.length, 0);

    // Secret source check via /api/collaboration/context must return 403 without sentinel leak
    const secretMsg = await apiJson(server.url, token, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: "review",
        author: "Reviewer",
        body: "ULTRA_SECRET_SENTINEL_8899",
        audience: ["review"],
        requestId: "hm-secret",
      }),
    });
    const ctxForbidden = await apiJson(
      server.url,
      token,
      `/api/collaboration/context?roleId=disc&taskId=${String(taskRes.body.id)}&roundId=${String(roundRes.body.id)}&sourceIds=${encodeURIComponent(JSON.stringify([secretMsg.body.id]))}`,
    );
    assert.equal(ctxForbidden.status, 403);
    assert.equal(JSON.stringify(ctxForbidden.body).includes("ULTRA_SECRET_SENTINEL_8899"), false);

    // P3-F02: Public discussion must never inject private role message into prompt/context or leak into other role state
    const pubMsg = await apiJson(server.url, token, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: "impl",
        author: "PlanTrigger",
        body: "PUBLIC_TRIGGER_BODY",
        mentions: ["review"],
        audience: [],
        requestId: "hm-pub-trig",
      }),
    });
    const pubDisc = await apiJson(server.url, token, "/api/collaboration/discussions", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hd-pub-1",
        messageId: pubMsg.body.id,
        taskId: taskRes.body.id,
        roundId: roundRes.body.id,
        candidateId: cand.candidateId,
        participantRoleIds: ["review"],
        visibility: [],
        maxTurns: 1,
      }),
    });
    assert.equal(pubDisc.status, 201);
    await apiJson(server.url, token, `/api/collaboration/discussions/${String(pubDisc.body.id)}/start`, {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        expectedRevision: 1,
        requestId: "hd-pub-start-1",
      }),
    });
    let pubDiscDone = pubDisc.body;
    for (let i = 0; i < 1000 && (pubDiscDone.state === "prepared" || pubDiscDone.state === "running"); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      pubDiscDone = (await apiJson(server.url, token, `/api/collaboration/discussions/${String(pubDisc.body.id)}`)).body;
    }
    assert.equal(pubDiscDone.state, "completed");
    const discStateAfterPub = await apiJson(server.url, token, "/api/state?roleId=disc");
    assert.equal(JSON.stringify(discStateAfterPub.body).includes("ULTRA_SECRET_SENTINEL_8899"), false);

    // P3-F01: Structured PlanVersion validation rejects unstructured strings, invalid ops, wrong input hashes
    const appHash = sha256Text("export const app = 1;\n");
    const badUnstructured = await apiJson(server.url, token, "/api/collaboration/plans", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-bad-str",
        taskId: taskRes.body.id,
        roundId: roundRes.body.id,
        candidateId: cand.candidateId,
        title: "Bad String Plan",
        body: "Body text",
        paths: ["app.ts"],
        inputs: [{ path: "app.ts", hash: appHash }],
        acceptance: [{ id: "A1", assertion: "Pass" }],
      }),
    });
    assert.equal(badUnstructured.status, 400);

    // Plans lifecycle over HTTP
    const planRes = await apiJson(server.url, token, "/api/collaboration/plans", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-1",
        taskId: taskRes.body.id,
        roundId: roundRes.body.id,
        candidateId: cand.candidateId,
        title: "HTTP Approved Plan",
        body: "Body text",
        paths: [{ path: "app.ts", operation: "modify" }],
        inputs: [{ path: "app.ts", hash: appHash }],
        acceptance: [{ id: "A1", assertion: "Pass regression" }],
        visibility: ["impl", "review"],
      }),
    });
    assert.equal(planRes.status, 201);

    // Handoff rejected (409) before approval
    const preHandoff = await apiJson(server.url, token, `/api/collaboration/plans/${String(planRes.body.planId)}/handoff`);
    assert.equal(preHandoff.status, 409);

    const revRes = await apiJson(server.url, token, `/api/collaboration/plans/${String(planRes.body.planId)}/review`, {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-rev-1",
        version: 1,
        fingerprint: planRes.body.fingerprint,
        maxTurns: 1,
      }),
    });
    assert.equal(revRes.status, 200);

    let reviewedPlan = revRes.body;
    for (let i = 0; i < 1000 && reviewedPlan.state === "review_pending"; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      reviewedPlan = (await apiJson(server.url, token, `/api/collaboration/plans/${String(planRes.body.planId)}?version=1`)).body;
    }
    assert.equal(reviewedPlan.state, "awaiting_user");

    // Non-owner decision rejected with 403
    const roleDecide = await apiJson(server.url, token, `/api/collaboration/plans/${String(planRes.body.planId)}/decision`, {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-dec-role",
        version: 1,
        fingerprint: reviewedPlan.fingerprint,
        expectedRevision: reviewedPlan.revision,
        decision: "approve",
        viewerRoleId: "impl",
      }),
    });
    assert.equal(roleDecide.status, 403);

    const ownerDecide = await apiJson(server.url, token, `/api/collaboration/plans/${String(planRes.body.planId)}/decision`, {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-dec-owner",
        version: 1,
        fingerprint: reviewedPlan.fingerprint,
        expectedRevision: reviewedPlan.revision,
        decision: "approve",
        viewerRoleId: "owner",
      }),
    });
    assert.equal(ownerDecide.status, 200);
    assert.equal(ownerDecide.body.state, "approved");

    const handoff = await apiJson(server.url, token, `/api/collaboration/plans/${String(planRes.body.planId)}/handoff`);
    assert.equal(handoff.status, 200);
    assert.equal(handoff.body.dispatchStatus, "not_dispatched");

    // P3-F04: Changing collaboration config after review invalidates awaiting_user decision (409)
    const planCfgChange = await apiJson(server.url, token, "/api/collaboration/plans", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-cfg-chg",
        taskId: taskRes.body.id,
        roundId: roundRes.body.id,
        candidateId: cand.candidateId,
        title: "Config Change Plan",
        body: "Body text",
        paths: [{ path: "app.ts", operation: "modify" }],
        inputs: [{ path: "app.ts", hash: appHash }],
        acceptance: [{ id: "A1", assertion: "Pass" }],
      }),
    });
    assert.equal(planCfgChange.status, 201);
    const revCfgRes = await apiJson(server.url, token, `/api/collaboration/plans/${String(planCfgChange.body.planId)}/review`, {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-rev-cfg",
        version: 1,
        fingerprint: planCfgChange.body.fingerprint,
        maxTurns: 1,
      }),
    });
    let awaitedCfgPlan = revCfgRes.body;
    for (let i = 0; i < 1000 && awaitedCfgPlan.state === "review_pending"; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      awaitedCfgPlan = (await apiJson(server.url, token, `/api/collaboration/plans/${String(planCfgChange.body.planId)}?version=1`)).body;
    }
    assert.equal(awaitedCfgPlan.state, "awaiting_user");
    const cfgUpdateRes = await apiJson(server.url, token, "/api/collaboration/config", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        expectedRevision: 1,
        requestId: "http-cfg-2",
        implementationRoleId: "impl",
        reviewRoleId: "review",
        discussionRoleId: null,
      }),
    });
    assert.equal(cfgUpdateRes.status, 200);
    const staleCfgDecide = await apiJson(server.url, token, `/api/collaboration/plans/${String(planCfgChange.body.planId)}/decision`, {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "hp-dec-stale-cfg",
        version: 1,
        fingerprint: awaitedCfgPlan.fingerprint,
        expectedRevision: awaitedCfgPlan.revision,
        decision: "approve",
        viewerRoleId: "owner",
      }),
    });
    assert.equal(staleCfgDecide.status, 409);
  } finally {
    await server.close();
    await host.queue?.close();
    await host.codex?.close();
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P3-F03: unknown discussion rejects plain resume until queue job acknowledged + rebuildSession, and cumulative time budget persists across reopen", async (context) => {
  // 1. Unknown discussion boundary
  const base1 = mkdtempSync(join(tmpdir(), "pa-collab-unk-"));
  const proj1 = join(base1, "proj");
  const trace1 = join(base1, "trace.jsonl");
  mkdirSync(proj1, { recursive: true });
  writeFileSync(join(proj1, "app.ts"), "export const app = 1;\n", "utf8");
  const store1 = WorkspaceStore.initialize(proj1, "Unknown Resume", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const host1: WorkspaceHost = {
    store: store1,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "unknown-first-turn", trace1],
      appServerArgs: [FIXTURE_SERVER, "unknown-first-turn", trace1],
    },
  };
  const token = "unk-token";
  const server1 = await startServer(host1, { token });
  try {
    const binding = (await apiJson(server1.url, token, "/api/state")).body.workspaceBinding;
    await apiJson(server1.url, token, "/api/collaboration/config", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        expectedRevision: 0,
        requestId: "u-cfg",
        implementationRoleId: "impl",
        reviewRoleId: "review",
      }),
    });
    const t = (await apiJson(server1.url, token, "/api/tasks", { method: "POST", body: JSON.stringify({ title: "T", requestId: "u-t" }) })).body;
    const r = (await apiJson(server1.url, token, "/api/rounds", { method: "POST", body: JSON.stringify({ taskId: t.id, title: "R", requestId: "u-r" }) })).body;
    const cand = await createCandidate(store1, { projectId: store1.projectId, taskId: String(t.id), roundId: String(r.id), inputs: ["app.ts"], exclusions: [], operationId: "u-c" });
    const m = (await apiJson(server1.url, token, "/api/messages", {
      method: "POST",
      body: JSON.stringify({ roleId: "impl", author: "PlanTrigger", body: "@Impl @Review check", mentions: ["impl", "review"], requestId: "u-m" }),
    })).body;
    const d = (await apiJson(server1.url, token, "/api/collaboration/discussions", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        requestId: "u-d",
        messageId: m.id,
        taskId: t.id,
        roundId: r.id,
        candidateId: cand.candidateId,
        participantRoleIds: ["impl", "review"],
        maxTurns: 2,
      }),
    })).body;
    await apiJson(server1.url, token, `/api/collaboration/discussions/${String(d.id)}/start`, {
      method: "POST",
      body: JSON.stringify({ workspaceBinding: binding, expectedRevision: 1, requestId: "u-start" }),
    });
    let cur = d;
    for (let i = 0; i < 400 && (cur.state === "prepared" || cur.state === "running"); i += 1) {
      await new Promise((res) => setTimeout(res, 25));
      cur = (await apiJson(server1.url, token, `/api/collaboration/discussions/${String(d.id)}`)).body;
    }
    assert.equal(cur.state, "unknown");
    // Plain resume without acknowledging interrupted_unknown queue job must return 409
    const plainRes = await apiJson(server1.url, token, `/api/collaboration/discussions/${String(d.id)}/resume`, {
      method: "POST",
      body: JSON.stringify({ workspaceBinding: binding, expectedRevision: cur.revision, requestId: "u-res-plain" }),
    });
    assert.equal(plainRes.status, 409);

    const state = (await apiJson(server1.url, token, "/api/state")).body;
    const unkJob = (state.queue as Array<{ id: string; state: string }>).find((j) => j.state === "interrupted_unknown")!;
    assert.ok(unkJob);
    const ackRes = await apiJson(server1.url, token, `/api/queue/${unkJob.id}/acknowledge`, {
      method: "POST",
      body: JSON.stringify({ workspaceBinding: binding, requestId: "u-ack", allowNewExecution: true }),
    });
    assert.equal(ackRes.status, 200);
    // Resume without rebuildSession still rejected with 409
    const noRebuildRes = await apiJson(server1.url, token, `/api/collaboration/discussions/${String(d.id)}/resume`, {
      method: "POST",
      body: JSON.stringify({ workspaceBinding: binding, expectedRevision: cur.revision, requestId: "u-res-noreb", rebuildSession: false }),
    });
    assert.equal(noRebuildRes.status, 409);
    // Resume with rebuildSession: true succeeds
    const rebuildRes = await apiJson(server1.url, token, `/api/collaboration/discussions/${String(d.id)}/resume`, {
      method: "POST",
      body: JSON.stringify({ workspaceBinding: binding, expectedRevision: cur.revision, requestId: "u-res-reb", rebuildSession: true }),
    });
    assert.equal(rebuildRes.status, 200);
    let done = rebuildRes.body;
    for (let i = 0; i < 400 && done.state === "running"; i += 1) {
      await new Promise((res) => setTimeout(res, 25));
      done = (await apiJson(server1.url, token, `/api/collaboration/discussions/${String(d.id)}`)).body;
    }
    assert.equal(done.state, "budget_exhausted");
    assert.ok(Number(done.completedTurns) >= 1);
  } finally {
    await server1.close();
    await host1.queue?.close();
    await host1.codex?.close();
    store1.close();
    fs.rmSync(base1, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  // 2. All 3 checkpoints reopen via startServer with pre-bound host as 'paused', resume same step, and cumulative budget persists across restart
  for (const crashStage of ["after_step_reservation", "after_job_enqueue", "after_job_terminal"] as const) {
    const baseC = mkdtempSync(join(tmpdir(), `pa-http-chk-${crashStage}-`));
    const projC = join(baseC, "proj");
    const traceC = join(baseC, "trace.jsonl");
    mkdirSync(projC, { recursive: true });
    writeFileSync(join(projC, "app.ts"), "export const app = 1;\n", "utf8");
    const st1 = WorkspaceStore.initialize(projC, `HTTP Crash ${crashStage}`, [
      { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
      { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
    ]);
    let triggered = false;
    const h1: WorkspaceHost = {
      store: st1,
      codexConfig: {
        executable: process.execPath,
        expectedVersion: "0.169.0-alpha.11.1",
        model: "gpt-5.3-codex",
        versionArgs: [FIXTURE_SERVER, "--version", "ready", traceC],
        appServerArgs: [FIXTURE_SERVER, "ready", traceC],
      },
      collaborationOptions: {
        onStage: (s) => {
          if (s === crashStage && !triggered) {
            triggered = true;
            throw new Error(`injected-${crashStage}`);
          }
        },
      },
    };
    const tok = `chk-tok-${crashStage}`;
    const srv1 = await startServer(h1, { token: tok });
    let discId = "";
    let firstStepId = "";
    let firstJobId: string | null = null;
    let firstAgentRequestId: string | null = null;
    try {
      const b1 = (await apiJson(srv1.url, tok, "/api/state")).body.workspaceBinding;
      await apiJson(srv1.url, tok, "/api/collaboration/config", {
        method: "POST",
        body: JSON.stringify({
          workspaceBinding: b1,
          expectedRevision: 0,
          requestId: `cfg-${crashStage}`,
          implementationRoleId: "impl",
          reviewRoleId: "review",
        }),
      });
      const t = (await apiJson(srv1.url, tok, "/api/tasks", { method: "POST", body: JSON.stringify({ title: "T", requestId: `t-${crashStage}` }) })).body;
      const r = (await apiJson(srv1.url, tok, "/api/rounds", { method: "POST", body: JSON.stringify({ taskId: t.id, title: "R", requestId: `r-${crashStage}` }) })).body;
      const cand = await createCandidate(st1, { projectId: st1.projectId, taskId: String(t.id), roundId: String(r.id), inputs: ["app.ts"], exclusions: [], operationId: `c-${crashStage}` });
      const m = (await apiJson(srv1.url, tok, "/api/messages", {
        method: "POST",
        body: JSON.stringify({ roleId: "impl", author: "PlanTrigger", body: "@Impl @Review chk", mentions: ["impl", "review"], requestId: `m-${crashStage}` }),
      })).body;
      const d = (await apiJson(srv1.url, tok, "/api/collaboration/discussions", {
        method: "POST",
        body: JSON.stringify({
          workspaceBinding: b1,
          requestId: `d-${crashStage}`,
          messageId: m.id,
          taskId: t.id,
          roundId: r.id,
          candidateId: cand.candidateId,
          participantRoleIds: ["impl", "review"],
          maxTurns: 2,
        }),
      })).body;
      discId = String(d.id);
      await apiJson(srv1.url, tok, `/api/collaboration/discussions/${discId}/start`, {
        method: "POST",
        body: JSON.stringify({ workspaceBinding: b1, expectedRevision: 1, requestId: `s-${crashStage}` }),
      });
      for (let i = 0; i < 400 && !triggered; i += 1) {
        await new Promise((res) => setTimeout(res, 20));
      }
      assert.equal(triggered, true);
      await new Promise((res) => setTimeout(res, 60));
      const checkpoint = (await apiJson(srv1.url, tok, `/api/collaboration/discussions/${discId}`)).body;
      const checkpointSteps = checkpoint.steps as Array<{ id: string; agentRequestId: string | null; jobId: string | null }>;
      firstStepId = checkpointSteps[0].id;
      firstJobId = checkpointSteps[0].jobId;
      firstAgentRequestId = checkpointSteps[0].agentRequestId;
    } finally {
      await srv1.close();
      await h1.queue?.close();
      await h1.codex?.close();
      st1.close();
    }

    const st2 = WorkspaceStore.open(projC);
    const h2: WorkspaceHost = {
      store: st2,
      codexConfig: {
        executable: process.execPath,
        expectedVersion: "0.169.0-alpha.11.1",
        model: "gpt-5.3-codex",
        versionArgs: [FIXTURE_SERVER, "--version", "ready", traceC],
        appServerArgs: [FIXTURE_SERVER, "ready", traceC],
      },
    };
    const srv2 = await startServer(h2, { token: tok });
    try {
      const paused = (await apiJson(srv2.url, tok, `/api/collaboration/discussions/${discId}`)).body;
      assert.equal(paused.state, "paused");
      if (crashStage === "after_job_terminal") {
        assert.ok(Number(paused.elapsedMs) > 0);
      }
      const b2 = (await apiJson(srv2.url, tok, "/api/state")).body.workspaceBinding;
      const resResp = await apiJson(srv2.url, tok, `/api/collaboration/discussions/${discId}/resume`, {
        method: "POST",
        body: JSON.stringify({ workspaceBinding: b2, expectedRevision: paused.revision, requestId: `res-${crashStage}` }),
      });
      assert.equal(resResp.status, 200);
      let end = resResp.body;
      for (let i = 0; i < 400 && end.state === "running"; i += 1) {
        await new Promise((res) => setTimeout(res, 25));
        end = (await apiJson(srv2.url, tok, `/api/collaboration/discussions/${discId}`)).body;
      }
      assert.equal(end.state, "completed");
      assert.equal(end.reservedTurns, 2);
      assert.equal(end.completedTurns, 2);
      assert.ok(Number(end.elapsedMs) >= Number(paused.elapsedMs));
      const endSteps = end.steps as Array<{ id: string; agentRequestId: string; jobId: string }>;
      assert.equal(endSteps[0].id, firstStepId);
      if (crashStage !== "after_step_reservation") {
        assert.equal(endSteps[0].jobId, firstJobId);
        assert.equal(endSteps[0].agentRequestId, firstAgentRequestId);
      }
      assert.equal(new Set(endSteps.map((s) => s.agentRequestId)).size, 2);
      assert.equal(new Set(endSteps.map((s) => s.jobId)).size, 2);
    } finally {
      await srv2.close();
      await h2.queue?.close();
      await h2.codex?.close();
      st2.close();
      fs.rmSync(baseC, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }

  // 3. Cumulative native wait budget persists across committed-terminal restart via startServer
  const baseB = mkdtempSync(join(tmpdir(), "pa-http-budget-"));
  const projB = join(baseB, "proj");
  const traceB = join(baseB, "trace.jsonl");
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projB, "app.ts"), "export const app = 1;\n", "utf8");
  const stB1 = WorkspaceStore.initialize(projB, "HTTP Cumulative Budget", [
    { id: "impl", name: "Impl", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  let budgetInjected = false;
  const startedJobs = new Set<string>();
  const stepMs = 4000;
  const totalMs = 7000;
  // Charge a deterministic duration for a real job. Only Date.now during the
  // step is controlled. HTTP, polling, subprocesses and shutdown use real timers.
  const chargeStep = (host: WorkspaceHost, expectedId?: string) => {
    const queue = host.queue!;
    const start = queue.startNext.bind(queue);
    let now = Date.now();
    context.mock.method(Date, "now", () => now);
    context.mock.method(queue, "startNext", async (id?: string) => {
      const job = await start(id);
      if (job && job.id === expectedId) {
        startedJobs.add(job.id);
        now += stepMs;
      }
      return job;
    }, { times: 1 });
  };
  const hB1: WorkspaceHost = {
    store: stB1,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "budget-delay", traceB],
      appServerArgs: [FIXTURE_SERVER, "budget-delay", traceB],
    },
    collaborationOptions: {
      onStage: (s, step) => {
        if (s === "after_job_enqueue") chargeStep(hB1, step.jobId);
        if (s === "after_job_terminal" && !budgetInjected) {
          context.mock.reset();
          budgetInjected = true;
          throw new Error("BUDGET_CHECKPOINT");
        }
      },
    },
  };
  const tokB = "budget-tok";
  const srvB1 = await startServer(hB1, { token: tokB });
  let budgetDiscId = "";
  try {
    const b1 = (await apiJson(srvB1.url, tokB, "/api/state")).body.workspaceBinding;
    await apiJson(srvB1.url, tokB, "/api/collaboration/config", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: b1,
        expectedRevision: 0,
        requestId: "cfg-b",
        implementationRoleId: "impl",
        reviewRoleId: "review",
      }),
    });
    const t = (await apiJson(srvB1.url, tokB, "/api/tasks", { method: "POST", body: JSON.stringify({ title: "T", requestId: "t-b" }) })).body;
    const r = (await apiJson(srvB1.url, tokB, "/api/rounds", { method: "POST", body: JSON.stringify({ taskId: t.id, title: "R", requestId: "r-b" }) })).body;
    const cand = await createCandidate(stB1, { projectId: stB1.projectId, taskId: String(t.id), roundId: String(r.id), inputs: ["app.ts"], exclusions: [], operationId: "c-b" });
    const m = (await apiJson(srvB1.url, tokB, "/api/messages", {
      method: "POST",
      body: JSON.stringify({ roleId: "impl", author: "PlanTrigger", body: "@Impl @Review budget", mentions: ["impl", "review"], requestId: "m-b" }),
    })).body;
    const d = (await apiJson(srvB1.url, tokB, "/api/collaboration/discussions", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: b1,
        requestId: "d-b",
        messageId: m.id,
        taskId: t.id,
        roundId: r.id,
        candidateId: cand.candidateId,
        participantRoleIds: ["impl", "review"],
        maxTurns: 2,
        timeoutMs: 10000,
        totalTimeMs: totalMs,
      }),
    })).body;
    budgetDiscId = String(d.id);
    await apiJson(srvB1.url, tokB, `/api/collaboration/discussions/${budgetDiscId}/start`, {
      method: "POST",
      body: JSON.stringify({ workspaceBinding: b1, expectedRevision: 1, requestId: "s-b" }),
    });
    for (let i = 0; i < 600 && !budgetInjected; i += 1) {
      await new Promise((res) => setTimeout(res, 25));
    }
    assert.equal(budgetInjected, true);
    await new Promise((res) => setTimeout(res, 60));
  } finally {
    context.mock.reset();
    await srvB1.close();
    await hB1.queue?.close();
    await hB1.codex?.close();
    stB1.close();
  }

  const stB2 = WorkspaceStore.open(projB);
  const hB2: WorkspaceHost = {
    store: stB2,
    collaborationOptions: {
      onStage: (s, step) => {
        if (s === "after_job_enqueue") chargeStep(hB2, step.jobId);
        if (s === "after_job_terminal") context.mock.reset();
      },
    },
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "budget-delay", traceB],
      appServerArgs: [FIXTURE_SERVER, "budget-delay", traceB],
    },
  };
  const srvB2 = await startServer(hB2, { token: tokB });
  try {
    const reopened = (await apiJson(srvB2.url, tokB, `/api/collaboration/discussions/${budgetDiscId}`)).body;
    assert.equal(reopened.state, "paused");
    assert.equal(startedJobs.size, 1);
    assert.equal(reopened.completedTurns, 1);
    const firstMs = Number(reopened.elapsedMs);
    assert.equal(firstMs, stepMs);
    assert.ok(firstMs < totalMs);
    const b2 = (await apiJson(srvB2.url, tokB, "/api/state")).body.workspaceBinding;
    const resResp = await apiJson(srvB2.url, tokB, `/api/collaboration/discussions/${budgetDiscId}/resume`, {
      method: "POST",
      body: JSON.stringify({ workspaceBinding: b2, expectedRevision: reopened.revision, requestId: "res-b" }),
    });
    assert.equal(resResp.status, 200);
    let end = resResp.body;
    for (let i = 0; i < 600 && end.state === "running"; i += 1) {
      await new Promise((res) => setTimeout(res, 25));
      end = (await apiJson(srvB2.url, tokB, `/api/collaboration/discussions/${budgetDiscId}`)).body;
    }
    assert.equal(end.state, "budget_exhausted");
    assert.ok(Number(end.reservedTurns) <= 2);
    assert.equal(startedJobs.size, 2);
    const secondMs = Number(end.elapsedMs) - firstMs;
    assert.equal(secondMs, stepMs);
    assert.ok(secondMs < totalMs && firstMs + secondMs > totalMs);
  } finally {
    context.mock.reset();
    await srvB2.close();
    await hB2.queue?.close();
    await hB2.codex?.close();
    stB2.close();
    fs.rmSync(baseB, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P2-T02 HTTP capabilities, role config validation (rejects agy/invalid effort), and dual-backend @member routing", async () => {
  const base = mkdtempSync(join(tmpdir(), "pa-p2t02-http-"));
  const root = join(base, "proj");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, "input.txt"), "hello\n", "utf8");
  const codexTrace = join(base, "codex-trace.jsonl");
  const dshTrace = join(base, "dsh-trace.jsonl");
  const dshFixture = resolve("tests/product/fixtures/dsh-runtime.ts");

  const st = WorkspaceStore.initialize(root, "P2T02 HTTP", []);
  const host: WorkspaceHost = {
    store: st,
    codexConfig: {
      executable: process.execPath,
      appServerArgs: [FIXTURE_SERVER, "ready", codexTrace],
      versionArgs: [FIXTURE_SERVER, "--version", "ready"],
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
    },
    dshConfig: {
      executable: process.execPath,
      dshArgs: [dshFixture, "ready", dshTrace],
    },
  };
  const tok = "p2t02-http-tok";
  const srv = await startServer(host, { token: tok });
  try {
    const caps = await apiJson(srv.url, tok, "/api/backends/capabilities");
    assert.equal(caps.status, 200);
    const backends = caps.body.backends as Array<Record<string, unknown>>;
    assert.equal(backends.find((b) => b.id === "agy")?.available, false);
    assert.equal(backends.find((b) => b.id === "deepseek-harness")?.available, true);

    // Reject agy and unsupported effort
    const agyRes = await apiJson(srv.url, tok, "/api/roles", {
      method: "POST",
      body: JSON.stringify({ name: "BadAgy", kind: "implementation", backend: "agy" }),
    });
    assert.equal(agyRes.status, 400);

    const badEffortRes = await apiJson(srv.url, tok, "/api/roles", {
      method: "POST",
      body: JSON.stringify({ name: "BadEffort", kind: "implementation", backend: "deepseek-harness", effort: "xhigh" }),
    });
    assert.equal(badEffortRes.status, 400);

    const badDshMediumRes = await apiJson(srv.url, tok, "/api/roles", {
      method: "POST",
      body: JSON.stringify({
        name: "BadMedium",
        kind: "implementation",
        backend: "deepseek-harness",
        model: "deepseek-v4-flash",
        effort: "medium",
      }),
    });
    assert.equal(badDshMediumRes.status, 400);

    // Create DSH implementation role + Codex review role + DSH discussion role
    const dshRole = (
      await apiJson(srv.url, tok, "/api/roles", {
        method: "POST",
        body: JSON.stringify({
          name: "DSHDev",
          kind: "implementation",
          backend: "deepseek-harness",
          model: "deepseek-v4-flash",
          effort: "low",
        }),
      })
    ).body;
    assert.equal(dshRole.backend, "deepseek-harness");
    assert.equal(dshRole.configVersion, 1);

    const revRole = (
      await apiJson(srv.url, tok, "/api/roles", {
        method: "POST",
        body: JSON.stringify({
          name: "CodexRev",
          kind: "review",
          backend: "codex-app-server",
          model: "gpt-5.3-codex",
          effort: "high",
        }),
      })
    ).body;
    assert.equal(revRole.backend, "codex-app-server");

    // Reject unverified deepseek-v4 model on config update
    const badDshModelUpdate = await apiJson(srv.url, tok, `/api/roles/${String(dshRole.id)}/config`, {
      method: "POST",
      body: JSON.stringify({
        backend: "deepseek-harness",
        model: "deepseek-v4",
        effort: "high",
      }),
    });
    assert.equal(badDshModelUpdate.status, 400);

    // Update role config increments configVersion
    const updatedRole = (
      await apiJson(srv.url, tok, `/api/roles/${String(dshRole.id)}/config`, {
        method: "POST",
        body: JSON.stringify({
          backend: "deepseek-harness",
          model: "deepseek-v4-flash",
          effort: "high",
        }),
      })
    ).body;
    assert.equal(updatedRole.configVersion, 2);
    assert.equal(updatedRole.model, "deepseek-v4-flash");
    assert.equal(updatedRole.effort, "high");

    // Dual-@ discussion routes DSHDev to DSH and CodexRev to Codex
    const state0 = (await apiJson(srv.url, tok, "/api/state")).body;
    const binding = state0.workspaceBinding;
    await apiJson(srv.url, tok, "/api/collaboration/config", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: binding,
        expectedRevision: 0,
        requestId: "cfg-dual",
        implementationRoleId: dshRole.id,
        reviewRoleId: revRole.id,
        discussionRoleId: null,
      }),
    });
    const t = (await apiJson(srv.url, tok, "/api/tasks", { method: "POST", body: JSON.stringify({ title: "Dual", requestId: "t-dual" }) })).body;
    const rd = (await apiJson(srv.url, tok, "/api/rounds", { method: "POST", body: JSON.stringify({ taskId: t.id, title: "R1", requestId: "r-dual" }) })).body;
    const cand = await createCandidate(st, {
      projectId: st.projectId,
      taskId: String(t.id),
      roundId: String(rd.id),
      inputs: ["input.txt"],
      exclusions: [],
      operationId: "c-dual",
    });
    const msg = (
      await apiJson(srv.url, tok, "/api/messages", {
        method: "POST",
        body: JSON.stringify({ roleId: dshRole.id, author: "user", body: "@DSHDev @CodexRev inspect", mentions: [dshRole.id, revRole.id], audience: [dshRole.id, revRole.id], requestId: "m-dual" }),
      })
    ).body;
    const dualDispatch = msg.dispatch as Record<string, unknown>;
    assert.equal(dualDispatch.status, "dispatched", JSON.stringify(dualDispatch));
    assert.equal(dualDispatch.mode, "bounded_discussion");
    const dualDiscId = String(dualDispatch.discussionId);
    let dEnd = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${dualDiscId}`)).body;
    for (let i = 0; i < 400 && (dEnd.state === "prepared" || dEnd.state === "running" || dEnd.state === "queued"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      dEnd = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${dualDiscId}`)).body;
    }
    assert.equal(dEnd.state, "completed", JSON.stringify({ dEnd, job: host.queue?.get(String((dEnd.steps as Array<Record<string, unknown>>)[0]?.jobId ?? "")) }));
    assert.equal(fs.existsSync(dshTrace), true);
    assert.equal(fs.existsSync(codexTrace), true);

    // DSH-F02: single @mention via POST /api/messages dispatches once and is idempotent on requestId
    const singleMsg = await apiJson(srv.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: dshRole.id,
        author: "user",
        body: "@DSHDev single check",
        mentions: [dshRole.id],
        audience: [dshRole.id],
        requestId: "m-single-1",
      }),
    });
    assert.equal(singleMsg.status, 201);
    const singleDispatch = singleMsg.body.dispatch as Record<string, unknown>;
    assert.equal(singleDispatch.status, "dispatched");
    assert.equal(singleDispatch.mode, "single_mention");
    const singleDiscId = String(singleDispatch.discussionId);
    let sEnd = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${singleDiscId}`)).body;
    for (let i = 0; i < 400 && (sEnd.state === "prepared" || sEnd.state === "running" || sEnd.state === "queued"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      sEnd = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${singleDiscId}`)).body;
    }
    assert.equal(sEnd.state, "completed");
    assert.equal(sEnd.completedTurns, 1);

    // Re-sending same requestId must not append another turn
    const replayMsg = await apiJson(srv.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: dshRole.id,
        author: "user",
        body: "@DSHDev single check",
        mentions: [dshRole.id],
        audience: [dshRole.id],
        requestId: "m-single-1",
      }),
    });
    assert.equal(replayMsg.status, 201);
    assert.equal((replayMsg.body.dispatch as Record<string, unknown>).discussionId, singleDiscId);
    const sAfter = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${singleDiscId}`)).body;
    assert.equal(sAfter.completedTurns, 1);

    // DSH-F02: missing prerequisite (unconfigured role) returns actionable blocked status
    const noneRole = (
      await apiJson(srv.url, tok, "/api/roles", {
        method: "POST",
        body: JSON.stringify({ name: "NoBackend", kind: "discussion", backend: "none" }),
      })
    ).body;
    const blockedMsg = await apiJson(srv.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: String(noneRole.id),
        author: "user",
        body: "@NoBackend hello",
        mentions: [String(noneRole.id)],
        audience: [String(noneRole.id)],
        requestId: "m-blocked-1",
      }),
    });
    assert.equal(blockedMsg.status, 201);
    assert.equal((blockedMsg.body.dispatch as Record<string, unknown>).status, "blocked");
    assert.equal((blockedMsg.body.dispatch as Record<string, unknown>).code, "PREREQUISITE_MISSING");

    // DSH-F02 round-003: changing second member to high/v2 during first turn still executes second turn with low/v1 and replays low/v1
    const revLowRole = (
      await apiJson(srv.url, tok, `/api/roles/${String(revRole.id)}/config`, {
        method: "POST",
        body: JSON.stringify({
          backend: "codex-app-server",
          model: "gpt-5.3-codex",
          effort: "low",
        }),
      })
    ).body;
    assert.equal(revLowRole.effort, "low");
    const baselineVersion = Number(revLowRole.configVersion);

    const freezeMsg = await apiJson(srv.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: dshRole.id,
        author: "user",
        body: "@DSHDev @CodexRev freeze check",
        mentions: [dshRole.id, String(revRole.id)],
        audience: [dshRole.id, String(revRole.id)],
        requestId: "m-freeze-1",
      }),
    });
    assert.equal(freezeMsg.status, 201);
    const freezeDispatch = freezeMsg.body.dispatch as {
      status: string;
      discussionId: string;
      targets: Array<{ roleId: string; effort: string; configVersion: number }>;
    };
    assert.equal(freezeDispatch.status, "dispatched", JSON.stringify(freezeDispatch));
    assert.equal(freezeDispatch.targets[1]?.effort, "low");
    assert.equal(freezeDispatch.targets[1]?.configVersion, baselineVersion);

    // Mutate second member to high/(v+1) immediately while first turn is running
    const mutatedRev = (
      await apiJson(srv.url, tok, `/api/roles/${String(revRole.id)}/config`, {
        method: "POST",
        body: JSON.stringify({
          backend: "codex-app-server",
          model: "gpt-5.3-codex",
          effort: "high",
        }),
      })
    ).body;
    assert.equal(mutatedRev.effort, "high");
    assert.equal(mutatedRev.configVersion, baselineVersion + 1);

    let fEnd = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${freezeDispatch.discussionId}`)).body;
    for (let i = 0; i < 400 && (fEnd.state === "prepared" || fEnd.state === "running" || fEnd.state === "queued"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      fEnd = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${freezeDispatch.discussionId}`)).body;
    }
    assert.equal(fEnd.state, "completed");
    assert.equal(fEnd.completedTurns, 2);

    // Verify second member's agent_request for this discussion used frozen low/baselineVersion
    const stateAfterFreeze = (await apiJson(srv.url, tok, "/api/state")).body;
    const reqsAfterFreeze = stateAfterFreeze.agentRequests as Array<Record<string, unknown>>;
    const secondReq = reqsAfterFreeze
      .filter((r) => r.roleId === String(revRole.id) && r.purpose === "planning")
      .at(-1);
    assert.equal(secondReq?.effort, "low");
    assert.equal(secondReq?.memberConfigVersion, baselineVersion);

    // Replay same requestId must return original frozen low/baselineVersion receipt and NOT append turns
    const replayFreeze = await apiJson(srv.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: dshRole.id,
        author: "user",
        body: "@DSHDev @CodexRev freeze check",
        mentions: [dshRole.id, String(revRole.id)],
        audience: [dshRole.id, String(revRole.id)],
        requestId: "m-freeze-1",
      }),
    });
    assert.equal(replayFreeze.status, 201);
    const replayDispatch = replayFreeze.body.dispatch as {
      discussionId: string;
      targets: Array<{ roleId: string; effort: string; configVersion: number }>;
    };
    assert.equal(replayDispatch.discussionId, freezeDispatch.discussionId);
    assert.equal(replayDispatch.targets[1]?.effort, "low");
    assert.equal(replayDispatch.targets[1]?.configVersion, baselineVersion);
  } finally {
    await srv.close();
    await host.queue?.close();
    await host.codex?.close();
    await host.dsh?.close();
    st.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("cold AGY execution previews wait for one live probe without blocking state reads or accepting an obsolete model", async () => {
  const base = createTempTestDir("pa-agy-preview-");
  const path = join(base, "project");
  mkdirSync(path);
  const store = WorkspaceStore.initialize(path, "Cold AGY", [
    { id: "maker", name: "Maker", kind: "implementation", agentConfig: "none" },
  ]);
  const config = { backend: "agy" as const, provider: "antigravity-local", model: "gemini-4-neon-high", effort: null };
  const maker = store.updateRoleConfig("maker", config);
  const trace = join(base, "checks.log");
  const gate = join(base, "release");
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false, codexConfig: null,
    agyConfig: { executable: process.execPath, argsPrefix: [resolve("tests/product/fixtures/agy-stream.ts")],
      env: { PA_TEST_AGY_CHECK_GATE: gate, PA_TEST_AGY_CHECK_TRACE: trace, PA_TEST_AGY_SCENARIO: "ready" } },
  };
  const token = "cold-agy";
  const server = await startServer(host, { token });
  try {
    const get = (url: string) => apiJson(server.url, token, url);
    const { workspaceBinding } = (await get("/api/state")).body;
    const preview = (version: number) => apiJson(server.url, token, "/api/execution/preview", {
      method: "POST", body: JSON.stringify({ workspaceBinding, viewerRoleId: "owner", roleId: maker.id,
        phase: "implementation", configVersion: version }),
    });
    assert.equal(host.agy?.getStatus().checkedAt, null);
    const first = preview(maker.configVersion);
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(trace) && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
    assert.ok(fs.existsSync(trace), "the preview itself should start discovery");
    const second = preview(maker.configVersion);
    const capabilities = get("/api/backends/capabilities");
    const state = await get("/api/state");
    assert.equal(state.status, 200);
    assert.equal(host.agy?.checking, true, "state remains responsive while the CLI waits for a fixture gate");
    writeFileSync(gate, "");
    const [one, two, caps] = await Promise.all([first, second, capabilities]);
    assert.equal(caps.status, 200);
    for (const result of [one, two]) {
      assert.equal(result.status, 200);
      assert.equal(result.body.available, true, String(result.body.reason));
      assert.equal(result.body.access, "patch");
      assert.equal(result.body.model, config.model);
    }
    assert.equal(fs.readFileSync(trace, "utf8"), "--version\n--help\nmodels\n");
    const stale = store.updateRoleConfig("maker", { ...config, model: "old-unsupported" });
    const denied = await preview(stale.configVersion);
    assert.equal(denied.body.available, false);
    assert.equal(denied.body.access, "none");
    assert.equal(store.getRole("maker")?.model, "old-unsupported");
    assert.equal(host.queue!.list().length, 0);
  } finally {
    writeFileSync(gate, "");
    await server.close();
    if (store.db.isOpen) store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("a failed AGY model check blocks the first preview and does not expose CLI stderr", async () => {
  const base = createTempTestDir("pa-agy-preview-failure-");
  const store = WorkspaceStore.initialize(base, "Cold AGY", [
    { id: "maker", name: "Maker", kind: "implementation", agentConfig: "none" },
  ]);
  store.updateRoleConfig("maker", { backend: "agy", provider: "antigravity-local", model: "fixture-model", effort: null });
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false, codexConfig: null,
    agyConfig: { executable: process.execPath, argsPrefix: [resolve("tests/product/fixtures/agy-stream.ts")],
      env: { PA_TEST_AGY_SCENARIO: "models-failed" } },
  };
  const token = "agy-failure";
  const server = await startServer(host, { token });
  try {
    const { workspaceBinding } = (await apiJson(server.url, token, "/api/state")).body;
    const result = await apiJson(server.url, token, "/api/execution/preview", {
      method: "POST", body: JSON.stringify({ workspaceBinding, viewerRoleId: "owner", roleId: "maker", phase: "implementation" }),
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.available, false);
    assert.equal(result.body.access, "none");
    assert.match(String(result.body.reason), /登录 AGY/);
    assert.doesNotMatch(JSON.stringify(result.body), /fixture-private-error/);
    assert.equal(host.queue!.list().length, 0);
  } finally {
    await server.close();
    if (store.db.isOpen) store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  }
});

test("P2-T03 HTTP capabilities, /api/providers/agy/config, role creation, and @member routing to agy", async () => {
  const baseRoot = resolveTestRoot();
  fs.mkdirSync(baseRoot, { recursive: true });
  const base = mkdtempSync(join(baseRoot, "pa-p2t03-http-"));
  const projRoot = join(base, "proj");
  fs.mkdirSync(projRoot, { recursive: true });
  fs.writeFileSync(join(projRoot, "README.md"), "p2-t03\n", "utf8");
  const st = WorkspaceStore.initialize(projRoot, "P2-T03 HTTP", [
    { name: "Impl", kind: "implementation", agentConfig: "none" },
  ]);
  const agyFixture = resolve("tests/product/fixtures/agy-stream.ts");
  const host: WorkspaceHost = {
    store: st,
    agyConfig: {
      executable: process.execPath,
      argsPrefix: [agyFixture],
      env: { PA_TEST_AGY_SCENARIO: "ready", PA_TEST_AGY_VERSION: "1.4.12" },
    },
  };
  const tok = "p2-t03-http-tok";
  const srv = await startServer(host, { token: tok });
  try {
    const capRes = await apiJson(srv.url, tok, "/api/backends/capabilities");
    assert.equal(capRes.status, 200);
    const backends = capRes.body.backends as Array<{
      id: string;
      available: boolean;
      entryVersion: string | null;
      providers: Array<{ id: string; models: Array<{ id: string }> }>;
    }>;
    const agyCap = backends.find((b) => b.id === "agy");
    assert.equal(agyCap?.available, true);
    assert.equal(agyCap?.entryVersion, "1.4.12");
    assert.ok(agyCap?.providers[0]?.models.some((m) => m.id === "gemini-4-neon-high"));

    const roleRes = await apiJson(srv.url, tok, "/api/roles", {
      method: "POST",
      body: JSON.stringify({
        name: "AGYDisc",
        kind: "discussion",
        backend: "agy",
        model: "gemini-4-neon-high",
        effort: null,
      }),
    });
    assert.equal(roleRes.status, 201);
    const agyRole = roleRes.body as { id: string; backend: string };
    assert.equal(agyRole.backend, "agy");

    const implRole = st.listRoles()[0]!;
    const implCfgRes = await apiJson(srv.url, tok, "/api/roles/" + implRole.id + "/config", {
      method: "POST",
      body: JSON.stringify({ backend: "agy", model: "gemini-4-neon-high", effort: null }),
    });
    assert.equal(implCfgRes.status, 200, JSON.stringify(implCfgRes.body));
    const revRoleRes = await apiJson(srv.url, tok, "/api/roles", {
      method: "POST",
      body: JSON.stringify({ name: "AGYRev", kind: "review", backend: "agy", model: "gemini-4-neon-high", effort: null }),
    });
    assert.equal(revRoleRes.status, 201);
    const revRole = revRoleRes.body as { id: string };
    const state0 = await apiJson(srv.url, tok, "/api/state");
    const agyMembers = state0.body.roles as { id: string; providerStatus: string }[];
    for (const id of [implRole.id, revRole.id, agyRole.id]) {
      assert.equal(agyMembers.find(member => member.id === id)?.providerStatus, "ready");
    }
    const collabCfgRes = await apiJson(srv.url, tok, "/api/collaboration/config", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: state0.body.workspaceBinding,
        expectedRevision: 0,
        requestId: "cfg-agy-1",
        implementationRoleId: implRole.id,
        reviewRoleId: revRole.id,
        discussionRoleId: agyRole.id,
      }),
    });
    assert.equal(collabCfgRes.status, 200, JSON.stringify(collabCfgRes.body));

    const tRes = await apiJson(srv.url, tok, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ title: "AGY Task", requestId: "t-agy-1" }),
    });
    assert.equal(tRes.status, 201);
    const taskId = String(tRes.body.id);
    const rRes = await apiJson(srv.url, tok, "/api/rounds", {
      method: "POST",
      body: JSON.stringify({ taskId, title: "Round 1", requestId: "r-agy-1" }),
    });
    assert.equal(rRes.status, 201);
    const roundId = String(rRes.body.id);
    await createCandidate(st, {
      projectId: st.projectId,
      taskId,
      roundId,
      inputs: ["README.md"],
      exclusions: [],
      operationId: "cand-agy-1",
    });

    const msgRes = await apiJson(srv.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: agyRole.id,
        author: "user",
        body: "@AGYDisc hello",
        mentions: [agyRole.id],
        audience: [agyRole.id],
        requestId: "m-agy-1",
      }),
    });
    assert.equal(msgRes.status, 201);
    const dispatch = msgRes.body.dispatch as Record<string, unknown>;
    assert.equal(dispatch.status, "dispatched", JSON.stringify(dispatch));
    const discId = String(dispatch.discussionId);
    let disc = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${discId}`)).body;
    for (let i = 0; i < 200 && ["prepared", "running", "queued"].includes(String(disc.state)); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      disc = (await apiJson(srv.url, tok, `/api/collaboration/discussions/${discId}`)).body;
    }
    assert.equal(disc.state, "completed");
    assert.equal(disc.completedTurns, 1);

    // Invalid executable config returns unavailable
    const badCfg = await apiJson(srv.url, tok, "/api/providers/agy/config", {
      method: "POST",
      body: JSON.stringify({ executable: join(base, "nonexistent-agy.exe") }),
    });
    assert.equal(badCfg.status, 200);
    assert.equal((badCfg.body.agyStatus as { available: boolean }).available, false);
    const offline = (await apiJson(srv.url, tok, "/api/state")).body.roles as typeof agyMembers;
    assert.notEqual(offline.find(member => member.id === agyRole.id)?.providerStatus, "ready");
  } finally {
    await srv.close();
    await host.queue?.close();
    await host.agy?.close();
    st.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P2-T04 HTTP capabilities, role persistence across reopen, and @member routing to openai-api and deepseek-api", async () => {
  const { startModelApiFixtureServer } = await import("./fixtures/model-api-server.ts");
  const fixture = await startModelApiFixtureServer("tool-roundtrip");
  const baseRoot = resolveTestRoot();
  const base = mkdtempSync(join(baseRoot, "pa-p2t04-http-"));
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "allowed.txt"), "fixture-47", "utf8");
  let st = WorkspaceStore.initialize(proj, "P2-T04 HTTP", [
    { name: "Impl", kind: "implementation", agentConfig: "none" },
  ]);
  const tok = "p2t04-http-tok";
  let host: WorkspaceHost = {
    store: st,
    openAiApiConfig: { apiKey: "sk-http-openai", baseUrl: fixture.url },
    deepSeekApiConfig: { apiKey: "sk-http-deepseek", baseUrl: fixture.url },
  };
  let srv = await startServer(host, { token: tok });
  try {
    const caps = (await apiJson(srv.url, tok, "/api/backends/capabilities")).body as {
      backends: Array<{ id: string; credentialConfigured?: boolean }>;
    };
    const openAiCap = caps.backends.find((b) => b.id === "openai-api");
    const deepSeekCap = caps.backends.find((b) => b.id === "deepseek-api");
    assert.equal(openAiCap?.credentialConfigured, true);
    assert.equal(deepSeekCap?.credentialConfigured, true);

    const rOpenAi = await apiJson(srv.url, tok, "/api/roles", {
      method: "POST",
      body: JSON.stringify({
        name: "OpenAIReviewer",
        kind: "review",
        backend: "openai-api",
        provider: "openai-official",
        model: "gpt-5-mini-2025-08-07",
        effort: "low",
      }),
    });
    assert.equal(rOpenAi.status, 201);
    const openAiRoleId = String((rOpenAi.body as { id?: string; role?: { id: string } }).role?.id ?? rOpenAi.body.id);

    const rDeepSeek = await apiJson(srv.url, tok, "/api/roles", {
      method: "POST",
      body: JSON.stringify({
        name: "DeepSeekReviewer",
        kind: "review",
        backend: "deepseek-api",
        provider: "deepseek-official",
        model: "deepseek-flash",
        effort: null,
      }),
    });
    assert.equal(rDeepSeek.status, 201);
    const deepSeekRoleId = String((rDeepSeek.body as { id?: string; role?: { id: string } }).role?.id ?? rDeepSeek.body.id);

    // Reopen workspace and verify role configs persist
    await srv.close();
    await host.queue?.close();
    st.close();

    st = WorkspaceStore.open(proj);
    host = {
      store: st,
      openAiApiConfig: { apiKey: "sk-http-openai", baseUrl: fixture.url },
      deepSeekApiConfig: { apiKey: "sk-http-deepseek", baseUrl: fixture.url },
    };
    srv = await startServer(host, { token: tok });
    const stateAfterReopen = (await apiJson(srv.url, tok, "/api/state")).body as {
      roles: Array<{ id: string; backend: string; model: string | null }>;
    };
    assert.equal(stateAfterReopen.roles.find((r) => r.id === openAiRoleId)?.backend, "openai-api");
    assert.equal(stateAfterReopen.roles.find((r) => r.id === deepSeekRoleId)?.backend, "deepseek-api");

    // Create task, round, candidate, and @mention OpenAIReviewer
    const t = (await apiJson(srv.url, tok, "/api/tasks", { method: "POST", body: JSON.stringify({ title: "T", requestId: "t-p2t04" }) })).body;
    const round = (await apiJson(srv.url, tok, "/api/rounds", { method: "POST", body: JSON.stringify({ taskId: t.id, title: "R", requestId: "r-p2t04" }) })).body;
    await createCandidate(st, {
      projectId: st.projectId,
      taskId: String(t.id),
      roundId: String(round.id),
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand-p2t04",
    });

    const implRoleId = stateAfterReopen.roles.find((r) => r.backend === "none")?.id ?? stateAfterReopen.roles[0]!.id;
    const msgResp = await apiJson(srv.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: implRoleId,
        author: "User",
        body: "@OpenAIReviewer read allowed.txt",
        mentions: [openAiRoleId],
        requestId: "msg-p2t04-1",
      }),
    });
    assert.equal(msgResp.status, 201);
    const dispatch = msgResp.body.dispatch as { status: string; jobIds?: string[] };
    assert.equal(dispatch.status, "dispatched");
    const jobId = String(dispatch.jobIds?.[0] ?? "");
    assert.ok(jobId);

    for (let i = 0; i < 200; i += 1) {
      const q = (await apiJson(srv.url, tok, "/api/queue")).body as unknown as Array<{ id: string; state: string }>;
      const list = Array.isArray(q) ? q : [];
      const found = list.find((j) => j.id === jobId);
      if (found?.state === "succeeded") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const qFinal = (await apiJson(srv.url, tok, "/api/queue")).body as unknown as Array<{ id: string; state: string }>;
    assert.equal((Array.isArray(qFinal) ? qFinal : []).find((j) => j.id === jobId)?.state, "succeeded");
  } finally {
    await srv.close();
    await host.queue?.close();
    await host.openAiApi?.close();
    await host.deepSeekApi?.close();
    st.close();
    await fixture.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("Model API @mentions keep Windows monitoring for configured commands even on read-only discussions",
  { skip: process.platform !== "win32" }, async t => {
    const root = createTempTestDir("pa-chat-monitor-");
    const store = WorkspaceStore.initialize(root, "Chat monitoring", [{
      id: "review", name: "Reviewer", kind: "review", backend: "deepseek-api",
      provider: "deepseek-official", model: "deepseek-flash",
    }]);
    const token = "chat-monitor-test";
    const commands: { executable: string; argv: string[]; cwd: string }[] = [];
    const advertised: boolean[] = [];
    const host: WorkspaceHost = { store, autoDiscoverEnabled: false, deepSeekApiConfig: {
      apiKey: "synthetic", baseUrl: "http://127.0.0.1:1", allowedCommands: commands,
      fetchImpl: async (_url, init) => {
        const { tools } = JSON.parse(String(init?.body));
        advertised.push(tools.some((tool: { function: { name: string } }) => tool.function.name === "run_command"));
        return Response.json({
          choices: [{ message: { role: "assistant", content: "reply" } }],
          usage: { prompt_tokens: 12, completion_tokens: 3 },
        });
      },
    } };
    const server = await startServer(host, { token });
    const mkdir = t.mock.method(fs, "mkdirSync");
    syncBuiltinESMExports();
    const monitors = () => mkdir.mock.calls.filter(call => String(call.arguments[0]).includes(`pa-job-pin-${process.pid}-`)).length;
    const send = async (id: string) => {
      const { body } = await apiJson(server.url, token, "/api/messages", {
        method: "POST", body: JSON.stringify({ author: "user", requestId: id, body: id, mentions: ["review"] }),
      });
      const [jobId] = (body.dispatch as { jobIds: string[] }).jobIds;
      const deadline = Date.now() + 20_000;
      while (["starting", "running", "queued"].includes(host.queue!.get(jobId).state) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(host.queue!.get(jobId).state, "succeeded");
    };
    try {
      await send("without-command");
      assert.equal(monitors(), 0);
      commands.push({ executable: process.execPath, argv: ["--version"], cwd: root });
      await send("with-command");
      assert.equal(monitors(), 1);
      assert.deepEqual(advertised, [false, true]);
    } finally {
      mkdir.mock.restore();
      syncBuiltinESMExports();
      await server.close();
      store.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

test("Model API @mentions drain serially after success, failure and cancellation, respecting manual work and restarts", async () => {
  const root = createTempTestDir("pa-chat-fifo-");
  const nextRoot = createTempTestDir("pa-chat-switch-");
  const role = { kind: "review" as const, backend: "deepseek-api", provider: "deepseek-official", model: "deepseek-flash" };
  let store = WorkspaceStore.initialize(root, "Chat FIFO", [
    { ...role, id: "first", name: "First" }, { ...role, id: "second", name: "Second" },
    { id: "local", name: "Local", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const other = store.createConversation({ title: "Another topic" }).id;
  const token = "chat-fifo-test";
  const calls: Array<(status?: number) => void> = [];
  let active = 0;
  let peak = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    peak = Math.max(peak, ++active);
    try {
      const text = "reply-" + calls.length;
      return await new Promise<Response>((resolve, reject) => {
        calls.push((status = 200) => resolve(Response.json({
          choices: [{ message: { role: "assistant", content: text } }],
          usage: { prompt_tokens: 12, completion_tokens: 3 },
        }, { status })));
        init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    } finally { active--; }
  };
  const config = { apiKey: "synthetic", fetchImpl, baseUrl: "http://127.0.0.1:1", maxRequests: 15 };
  let host: WorkspaceHost = { store, autoDiscoverEnabled: false, deepSeekApiConfig: config };
  let srv = await startServer(host, { token });
  const post = async (path: string, payload: unknown) => {
    const response = await apiJson(srv.url, token, path, { method: "POST", body: JSON.stringify(payload) });
    assert.ok(response.ok, JSON.stringify(response.body));
    return response.body;
  };
  const send = async (requestId: string, mentions: string[], conversationId = "default") =>
    (await post("/api/messages", { author: "user", body: requestId, requestId, mentions, conversationId }))
      .dispatch as { status: string; code?: string; reason?: string; jobIds: string[] };
  const waitFor = async (jobId: string, state: string, count: number) => {
    for (let i = 0; i < 400; i++) {
      if (host.queue!.get(jobId).state === state && calls.length === count) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(host.queue!.get(jobId).state, state, JSON.stringify(host.queue!.list()));
    assert.equal(calls.length, count);
  };
  try {
    const { workspaceBinding } = (await apiJson(srv.url, token, "/api/state")).body;
    const preview = await post("/api/execution/preview", {
      viewerRoleId: "owner", workspaceBinding, roleId: "first", phase: "discussion", mentions: ["first", "local"],
    });
    const mixed = await send("mixed", ["first", "local"]);
    assert.equal(mixed.code, "MIXED_DISCUSSION_BACKENDS");
    assert.equal(preview.available, false);
    assert.equal(preview.reason, mixed.reason);
    assert.match(mixed.reason!, /分开发送/);
    assert.equal(host.queue!.list().length, 0);
    assert.equal(calls.length, 0);

    const pair = await send("pair", ["first", "second"]);
    assert.equal(pair.status, "dispatched", JSON.stringify(pair));
    const [first, second] = pair.jobIds;
    await waitFor(first!, "running", 1);
    const members = (await apiJson(srv.url, token, "/api/state")).body.roles as { id: string; providerStatus: string }[];
    assert.equal(members.find(member => member.id === "first")?.providerStatus, "running");
    assert.equal(members.find(member => member.id === "second")?.providerStatus, "configured");
    await send("pair", ["first", "second"]);
    assert.equal(host.queue!.list().length, 2, "a replay must not re-arm or submit duplicate calls");
    const [third] = (await send("third", ["first"], other)).jobIds;
    assert.equal(host.queue!.get(second!).state, "queued");
    assert.equal(host.queue!.get(third!).state, "queued");
    calls[0]!();
    await waitFor(second!, "running", 2);
    calls[1]!();
    await waitFor(third!, "running", 3);
    assert.deepEqual(store.listMessages(undefined, "default").filter(m => m.body.startsWith("reply-"))
      .map(m => [m.roleId, m.body]), [["first", "reply-0"], ["second", "reply-1"]]);
    const [fourth, fifth] = (await send("pair-after-failure", ["first", "second"], other)).jobIds;
    calls[2]!(503);
    await waitFor(fourth!, "running", 4);
    assert.equal(host.queue!.get(third!).state, "failed");
    await host.queue!.cancel(fourth!);
    await waitFor(fifth!, "running", 5);
    assert.equal(host.queue!.get(fourth!).state, "cancelled");
    calls[4]!();
    await waitFor(fifth!, "succeeded", 5);
    assert.deepEqual(store.listMessages(undefined, other).filter(m => m.body.startsWith("reply-")).map(m => m.body), ["reply-4"]);

    const task = store.createDraftTask("Manual");
    const round = store.createDraftRound(task.id, "manual-001");
    const manual = host.queue!.submit({ taskId: task.id, roundId: round.id, backend: "local-diagnostic",
      backendVersion: "1", requestId: "chat-mention-job:fake" });
    const [stale, next] = (await send("after-manual", ["first", "second"])).jobIds;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(host.queue!.get(manual.id).state, "queued");
    assert.equal(host.queue!.get(stale!).state, "queued");
    store.updateRoleConfig("first", { backend: "none", provider: null, model: null, effort: null });
    await host.queue!.cancel(manual.id);
    await waitFor(next!, "running", 6);
    assert.equal(host.queue!.get(stale!).state, "cancelled");
    const [pending] = (await send("pending", ["second"])).jobIds;
    await srv.close();
    assert.equal(host.queue!.get(pending!).state, "queued");
    assert.equal(calls.length, 6);
    store.close();

    store = WorkspaceStore.open(root);
    host = { store, autoDiscoverEnabled: false, deepSeekApiConfig: config };
    srv = await startServer(host, { token });
    await send("pending", ["second"]);
    const [fresh] = (await send("fresh", ["second"])).jobIds;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(host.queue!.get(pending!).state, "queued");
    assert.equal(host.queue!.get(fresh!).state, "queued");
    await host.queue!.cancel(pending!);
    await waitFor(fresh!, "running", 7);
    calls[6]!();
    await waitFor(fresh!, "succeeded", 7);

    // Older diagnostic runs have no RunQueue terminal callback.
    const { RunStore } = await import("../../packages/execution/run-store.ts");
    const runs = new RunStore(store);
    const diagnostic = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "legacy" });
    const [afterDiagnostic] = (await send("after-diagnostic", ["second"])).jobIds;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(host.queue!.get(afterDiagnostic!).state, "queued");
    runs.finish(diagnostic.id, "succeeded", 0, "finished", 0, 0, false, null, null);
    await waitFor(afterDiagnostic!, "running", 8);
    calls[7]!();
    await waitFor(afterDiagnostic!, "succeeded", 8);

    const unknown = runs.create({ taskId: task.id, roundId: round.id,
      backend: "local-diagnostic", requestId: "unknown" });
    runs.finish(unknown.id, "interrupted_unknown", null, "unknown", 0, 0, false, null, null);
    const [blocked] = (await send("unknown-blocked", ["second"])).jobIds;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(host.queue!.get(blocked!).state, "queued");
    assert.equal(calls.length, 8);

    const oldApi = host.deepSeekApi;
    const oldOpenAi = host.openAiApi;
    await post("/api/workspace", { path: nextRoot, name: "New project" });
    store = host.store!;
    assert.notEqual(host.deepSeekApi, oldApi, "DeepSeek backend must bind the new workspace");
    assert.notEqual(host.openAiApi, oldOpenAi, "OpenAI backend must bind the new workspace");
    store.addRole({ ...role, id: "second", name: "Second" });
    const [switched] = (await send("after-switch", ["second"])).jobIds;
    await waitFor(switched!, "running", 9);
    calls[8]!();
    await waitFor(switched!, "succeeded", 9);
    assert.deepEqual(store.listMessages().map(m => m.body), ["after-switch", "reply-8"]);
    assert.equal(peak, 1);
  } finally {
    await srv.close();
    await host.deepSeekApi?.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    fs.rmSync(nextRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("P3-T03 HTTP: GET /api/collaboration/context-deliveries enforces binding, role visibility, read-only safety, and rejects PUT ack", async () => {
  const base = createTempTestDir("pa-p3t03-http-");
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "note.txt"), "hello\n", "utf8");
  const st = WorkspaceStore.initialize(proj, "P3-T03 HTTP Test", [
    { name: "Impl", kind: "implementation" },
    { name: "Rev", kind: "review" },
  ]);
  const tok = "p3t03-http-token";
  const host: WorkspaceHost = { store: st };
  const srv = await startServer(host, { token: tok });
  try {
    const { draftRound, draftTask } = await import("../../packages/collaboration/drafts.ts");
    const roles = st.listRoles();
    const impl = roles.find((r) => r.kind === "implementation")!;
    const rev = roles.find((r) => r.kind === "review")!;
    const task = draftTask(st, "Task HTTP", "t-http-1");
    const round = draftRound(st, task.id, "Round HTTP", "r-http-1");
    const cand = await createCandidate(st, {
      projectId: st.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["note.txt"],
      exclusions: [],
      operationId: "cand-http-1",
    });

    const { prepareContextDelivery } = await import("../../packages/memory/context.ts");
    const privDelivery = prepareContextDelivery(st, {
      roleId: rev.id,
      taskId: task.id,
      roundId: round.id,
      purpose: "planning",
      candidateId: cand.candidateId,
      requestId: "http-del-1",
      sessionId: null,
      targetVisibility: [rev.id],
    });

    // List endpoint returns projection without raw prompt
    const listRes = await apiJson(srv.url, tok, `/api/collaboration/context-deliveries?roleId=${encodeURIComponent(rev.id)}`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.available, true);
    const items = listRes.body.items as Array<Record<string, unknown>>;
    assert.equal(items.length, 1);
    assert.equal(items[0].id, privDelivery.id);
    assert.equal("contextText" in items[0], false);

    // Detail endpoint allows authorized role, rejects unauthorized role with 403
    const okDetail = await apiJson(srv.url, tok, `/api/collaboration/context-deliveries/${privDelivery.id}?roleId=${encodeURIComponent(rev.id)}`);
    assert.equal(okDetail.status, 200);
    assert.equal(okDetail.body.id, privDelivery.id);

    const deniedDetail = await apiJson(srv.url, tok, `/api/collaboration/context-deliveries/${privDelivery.id}?roleId=${encodeURIComponent(impl.id)}`);
    assert.equal(deniedDetail.status, 403);

    // Invalid roleId rejected with 400
    const badRole = await apiJson(srv.url, tok, "/api/collaboration/context-deliveries?roleId=nonexistent-role");
    assert.equal(badRole.status, 400);

    // Stale workspaceBinding rejected with 409
    const staleBinding = encodeURIComponent(JSON.stringify({ epoch: 999, instanceId: "wrong", projectId: "wrong", root: proj, workspaceMode: "read-write" }));
    const staleRes = await apiJson(srv.url, tok, `/api/collaboration/context-deliveries?workspaceBinding=${staleBinding}`);
    assert.equal(staleRes.status, 409);

    // No PUT ack route exists
    const putRes = await apiJson(srv.url, tok, `/api/collaboration/context-deliveries/${privDelivery.id}/ack`, {
      method: "PUT",
      body: JSON.stringify({ state: "acknowledged" }),
    });
    assert.ok([404, 405].includes(putRes.status));
  } finally {
    await srv.close();
    st.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
