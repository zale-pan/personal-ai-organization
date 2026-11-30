import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { CollaborationStore } from "../../packages/collaboration/collaboration-store.ts";
import { CollaborationError } from "../../packages/collaboration/contracts.ts";
import {
  bindMemberSessionFromAttempt,
  ensureProjectDiscussionScope,
  getActiveProjectDiscussionScope,
  getMemberRuntimeSnapshot,
  onMemberConfigOrRoleChanged,
  prepareProjectMembers,
  rebuildMemberSession,
} from "../../packages/collaboration/member-sessions.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "../../packages/execution/codex-protocol.ts";
import { computeEffectivePolicy, ProviderStore } from "../../packages/execution/provider-store.ts";
import { getBackendCapabilities } from "../../packages/execution/role-backends.ts";
import { buildProjection } from "../../packages/graph/projection.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { listContextDeliveries } from "../../packages/memory/context.ts";
import { readAllStoredResources, ResourceStore } from "../../packages/memory/resource-store.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const FIXTURE_SERVER = fileURLToPath(new URL("./fixtures/codex-app-server.ts", import.meta.url));

function makeTestRoot(prefix: string): string {
  const baseRoot = process.env.PA_TEST_ROOT ? resolve(process.env.PA_TEST_ROOT) : tmpdir();
  mkdirSync(baseRoot, { recursive: true });
  return mkdtempSync(join(baseRoot, prefix));
}

async function apiJson(
  url: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "x-pa-token": token,
    origin: url,
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${url}${path}`, { ...init, headers });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

test("P3-T04 M01/M02/M05/M06/M09: empty project zero-inference prepare, crash recovery, strict planning-only guard, rebuild generation guard, and shared consumer lifecycle", async () => {
  const base = makeTestRoot("pa-p3t04-unit-");
  const proj = join(base, "empty-proj");
  mkdirSync(proj, { recursive: true });
  // Completely empty project (0 user files!)
  let store = WorkspaceStore.initialize(proj, "P3-T04 Empty Project", [
    { name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Review", kind: "review", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Broken", kind: "discussion", backend: "none" },
  ]);
  try {
    const roles = store.listRoles();
    const impl = roles.find((r) => r.name === "Impl")!;
    const rev = roles.find((r) => r.name === "Review")!;
    const broken = roles.find((r) => r.name === "Broken")!;

    // Before prepare: all roles are unprepared (never connected!)
    const beforeSnap = getMemberRuntimeSnapshot(store);
    assert.equal(beforeSnap.discussionScope, null);
    assert.equal(beforeSnap.members.every((m) => m.status === "unprepared" && m.nativeSessionId === null), true);

    const collab = new CollaborationStore(store);
    const cfg = collab.setConfig({
      expectedRevision: 0,
      requestId: "cfg-m01-1",
      implementationRoleId: impl.id,
      reviewRoleId: rev.id,
      discussionRoleId: null,
    });

    const caps = getBackendCapabilities({ codexVersion: CODEX_BACKEND_VERSION, codexAvailable: true });
    let probeCalls = 0;

    // M02: Fault injection after task/round creation, then after candidate creation -> re-entry recovers single scope!
    await assert.rejects(
      () =>
        ensureProjectDiscussionScope(store, {
          afterTaskRound: () => {
            throw new Error("INJECTED_CRASH_AFTER_TASK_ROUND");
          },
        }),
      /INJECTED_CRASH_AFTER_TASK_ROUND/,
    );
    await assert.rejects(
      () =>
        ensureProjectDiscussionScope(store, {
          afterCandidate: () => {
            throw new Error("INJECTED_CRASH_AFTER_CANDIDATE");
          },
        }),
      /INJECTED_CRASH_AFTER_CANDIDATE/,
    );

    // M01: Prepare recovers scope cleanly, probes Codex ONCE for both Impl and Review, and isolates Broken member
    const prepared = await prepareProjectMembers(store, {
      requestId: "prep-m01-1",
      expectedRevision: cfg.revision,
      capabilities: caps,
      probeBackend: async (backend) => {
        probeCalls += 1;
        return backend === CODEX_BACKEND_ID ? { available: true } : { available: false, reason: "unavailable" };
      },
    });
    assert.equal(probeCalls, 1, "CLI probe must be deduplicated across multiple members sharing the same backend");
    assert.ok(prepared.discussionScope, "system_project_discussion scope must be created");
    assert.equal(prepared.discussionScope!.containerKind, "system_project_discussion");

    // System discussion container MUST NOT appear in user task list or task graph projection!
    assert.equal(store.listTasks().length, 0);
    assert.equal(buildProjection(store).nodes.length, 0);

    const mImpl = prepared.members.find((m) => m.roleId === impl.id)!;
    const mRev = prepared.members.find((m) => m.roleId === rev.id)!;
    const mBroken = prepared.members.find((m) => m.roleId === broken.id)!;
    assert.equal(mImpl.status, "ready_without_session");
    assert.equal(mImpl.nativeSessionId, null);
    assert.equal(mRev.status, "ready_without_session");
    assert.equal(mRev.nativeSessionId, null);
    assert.equal(mBroken.status, "blocked", "one blocked member must not wipe other ready members");

    // M02: Idempotent repeat prepare with same requestId does not duplicate scopes or bump generation
    const preparedAgain = await prepareProjectMembers(store, {
      requestId: "prep-m01-1",
      expectedRevision: cfg.revision,
      capabilities: caps,
      probeBackend: async () => {
        probeCalls += 1;
        return { available: true };
      },
    });
    assert.equal(probeCalls, 1, "idempotent prepare replay must not re-probe");
    assert.equal(preparedAgain.discussionScope!.id, prepared.discussionScope!.id);
    assert.equal(preparedAgain.members.find((m) => m.roleId === impl.id)!.generation, 1);

    // M05: Strict planning-only enforcement on system_project_discussion container
    const scope = getActiveProjectDiscussionScope(store)!;
    const providerStore = new ProviderStore(store);
    await assert.rejects(
      () =>
        providerStore.createAgentRequest({
          requestId: "forbid-exec-on-sys-scope",
          taskId: scope.taskId,
          roundId: scope.roundId,
          roleId: impl.id,
          candidateId: scope.candidateId,
          sessionId: null,
          prompt: "try execute on system discussion container",
          backend: CODEX_BACKEND_ID,
          model: "gpt-5.3-codex",
          purpose: "execute",
          visibility: [],
        }),
      /system_project_discussion|read-only planning|forbidden/i,
    );
    await assert.rejects(
      () =>
        collab.createPlan({
          requestId: "forbid-plan-on-sys-scope",
          taskId: scope.taskId,
          roundId: scope.roundId,
          candidateId: scope.candidateId,
          title: "Illegal Plan",
          body: "Should be rejected",
          paths: [{ path: "a.txt", operation: "add" }],
          inputs: [],
          acceptance: [{ id: "AC1", assertion: "none" }],
          visibility: [],
        }),
      (err) => err instanceof CollaborationError && err.code === "forbidden",
    );

    // M06 / T04-F03: Create real persisted agent_request + run_queue_job + succeeded agent_attempt via ProviderStore
    const candPath = join(proj, ".personal-agent", "workspaces", scope.candidateId, "source");
    const { request: realReq1 } = await providerStore.createAgentRequest({
      requestId: "real-req-gen1",
      taskId: scope.taskId,
      roundId: scope.roundId,
      roleId: impl.id,
      candidateId: scope.candidateId,
      sessionId: null,
      prompt: "authoritative planning turn 1",
      backend: CODEX_BACKEND_ID,
      provider: "openai",
      model: "gpt-5.3-codex",
      effort: "medium",
      memberConfigVersion: impl.configVersion,
      memberConfigFingerprint: mImpl.memberConfigFingerprint,
      purpose: "planning",
      visibility: [impl.id],
    });
    const tsJob = new Date().toISOString();
    store.db
      .prepare(
        "INSERT INTO run_queue_jobs (id, project_id, sequence, task_id, round_id, backend, backend_version, request_id, input_hash, state, attempt, run_id, agent_request_id, created_at, updated_at) " +
          "VALUES ('job-real-gen1', ?, 1, ?, ?, ?, ?, 'q-real-gen1', 'hash-1', 'succeeded', 1, 'run-real-gen1', ?, ?, ?)",
      )
      .run(store.projectId, scope.taskId, scope.roundId, CODEX_BACKEND_ID, CODEX_BACKEND_VERSION, realReq1.id, tsJob, tsJob);

    const sess1 = providerStore.createSession({
      roleId: impl.id,
      taskId: scope.taskId,
      roundId: scope.roundId,
      candidateId: scope.candidateId,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      threadId: "thread-real-gen1",
      provider: "openai",
      model: "gpt-5.3-codex",
      effort: "medium",
      memberConfigVersion: impl.configVersion,
      memberConfigFingerprint: mImpl.memberConfigFingerprint,
      purpose: "planning",
      visibility: [impl.id],
      effectivePolicy: computeEffectivePolicy("implementation", candPath, "planning"),
    });
    providerStore.recordAttemptStart({
      jobId: "job-real-gen1",
      runId: "run-real-gen1",
      attempt: 1,
      agentRequestId: realReq1.id,
      sessionId: sess1.id,
      threadId: sess1.threadId,
      mode: "start",
    });
    providerStore.recordAttemptTurnId("job-real-gen1", 1, "turn-real-1");
    providerStore.recordAttemptTerminal({ jobId: "job-real-gen1", attempt: 1, state: "succeeded" });

    // T04-F03 negative controls: missing attempt, wrong turn, missing generation -> all rejected!
    assert.equal(
      bindMemberSessionFromAttempt(store, {
        roleId: impl.id,
        candidateId: scope.candidateId,
        jobId: "nonexistent-job",
        sessionId: sess1.id,
        turnId: "turn-real-1",
        expectedGeneration: 1,
        outcome: "succeeded",
      }),
      false,
    );
    assert.equal(
      bindMemberSessionFromAttempt(store, {
        roleId: impl.id,
        candidateId: scope.candidateId,
        jobId: "job-real-gen1",
        sessionId: sess1.id,
        turnId: "wrong-turn-id",
        expectedGeneration: 1,
        outcome: "succeeded",
      }),
      false,
    );
    assert.equal(
      bindMemberSessionFromAttempt(store, {
        roleId: impl.id,
        candidateId: scope.candidateId,
        jobId: "job-real-gen1",
        sessionId: sess1.id,
        turnId: "turn-real-1",
        expectedGeneration: null,
        outcome: "succeeded",
      }),
      false,
      "missing expectedGeneration without persisted step must not act as wildcard",
    );

    // T04-F03 positive control: matching persisted request + succeeded job + succeeded attempt binds cleanly
    assert.equal(
      bindMemberSessionFromAttempt(store, {
        roleId: impl.id,
        candidateId: scope.candidateId,
        jobId: "job-real-gen1",
        sessionId: sess1.id,
        turnId: "turn-real-1",
        expectedGeneration: 1,
        outcome: "succeeded",
      }),
      true,
    );
    const connectedSnap = getMemberRuntimeSnapshot(store);
    const connectedImpl = connectedSnap.members.find((m) => m.roleId === impl.id)!;
    assert.equal(connectedImpl.status, "connected");
    assert.equal(connectedImpl.nativeSessionId, sess1.id);
    assert.equal(connectedImpl.nativeThreadId, "thread-real-gen1");

    // Config change marks Impl rebuild_required without affecting Review
    store.updateRoleConfig(impl.id, {
      backend: CODEX_BACKEND_ID,
      provider: "openai",
      model: "gpt-5.3-codex",
      effort: "high",
    });
    onMemberConfigOrRoleChanged(store, impl.id, "updated");
    const driftedSnap = getMemberRuntimeSnapshot(store);
    const driftedImpl = driftedSnap.members.find((m) => m.roleId === impl.id)!;
    assert.equal(driftedImpl.status, "rebuild_required");
    assert.equal(driftedImpl.nativeSessionId, null);
    assert.equal(driftedSnap.members.find((m) => m.roleId === rev.id)!.status, "ready_without_session");

    // Explicit rebuild (0 model calls) bumps generation 1 -> 2 and closes old session
    const rebuilt = await rebuildMemberSession(store, {
      roleId: impl.id,
      requestId: "reb-impl-1",
      expectedGeneration: 1,
      expectedConfigVersion: driftedImpl.memberConfigVersion,
      capabilities: caps,
      probeBackend: async () => ({ available: true }),
    });
    assert.equal(rebuilt.member.generation, 2);
    assert.equal(rebuilt.member.status, "ready_without_session");
    assert.equal(rebuilt.member.nativeSessionId, null);
    assert.equal(providerStore.getSession(sess1.id)?.status, "closed");

    // Late receipt from generation 1 MUST NOT bind to generation 2!
    assert.equal(
      bindMemberSessionFromAttempt(store, {
        roleId: impl.id,
        candidateId: scope.candidateId,
        jobId: "job-real-gen1",
        sessionId: sess1.id,
        turnId: "turn-real-1",
        expectedGeneration: 1,
        outcome: "succeeded",
      }),
      false,
    );
    assert.equal(getMemberRuntimeSnapshot(store).members.find((m) => m.roleId === impl.id)!.status, "ready_without_session");

    // M09: Shared discussion candidate keeps active consumers for remaining member after one member is removed
    onMemberConfigOrRoleChanged(store, impl.id, "removed");
    const candRes = readAllStoredResources(store).find(
      (r) => r.kind === "candidate" && r.producerId === scope.candidateId,
    )!;
    assert.equal(
      candRes.consumers.find((c) => c.consumerId === `member-binding:${impl.id}`)?.state,
      "released",
    );
    assert.equal(
      candRes.consumers.find((c) => c.consumerId === `member-binding:${rev.id}`)?.state,
      "active",
      "remaining active member must retain shared discussion candidate",
    );
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("P3-T04 M03/M04/M07: HTTP continuous group chat on empty project (first @ creates native session, follow-up & reopen reuse with delta, dual-role isolation, read-only restore rejects prepare/rebuild)", async () => {
  const base = makeTestRoot("pa-p3t04-http-");
  const proj = join(base, "proj");
  const traceFile = join(base, "codex-trace.jsonl");
  mkdirSync(proj, { recursive: true });
  const tok = "p3t04-http-token";

  let store = WorkspaceStore.initialize(proj, "P3-T04 HTTP Continuous Chat", [
    { name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Review", kind: "review", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
  ]);
  const impl = store.listRoles().find((r) => r.name === "Impl")!;
  const rev = store.listRoles().find((r) => r.name === "Review")!;

  const makeHost = (s: WorkspaceStore): WorkspaceHost => ({
    store: s,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "ready", traceFile],
      appServerArgs: [FIXTURE_SERVER, "ready", traceFile],
    },
  });

  let host = makeHost(store);
  let server = await startServer(host, { token: tok });
  let firstSessionId = "";
  let firstThreadId = "";
  let firstScopeId = "";

  try {
    const state1 = (await apiJson(server.url, tok, "/api/state")).body;
    const wb1 = state1.workspaceBinding;
    assert.equal((state1.tasks as unknown[]).length, 0, "empty project starts with 0 tasks");

    // Confirm config + prepare (0 model calls)
    const cfgRes = await apiJson(server.url, tok, "/api/collaboration/config", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: wb1,
        expectedRevision: 0,
        requestId: "cfg-http-1",
        implementationRoleId: impl.id,
        reviewRoleId: rev.id,
        discussionRoleId: null,
      }),
    });
    assert.equal(cfgRes.status, 200);

    const prepRes = await apiJson(server.url, tok, "/api/collaboration/members/prepare", {
      method: "POST",
      body: JSON.stringify({
        workspaceBinding: wb1,
        requestId: "prep-http-1",
        expectedRevision: cfgRes.body.revision,
      }),
    });
    assert.equal(prepRes.status, 200);
    firstScopeId = (prepRes.body.discussionScope as { id: string }).id;
    const membersAfterPrep = prepRes.body.members as Array<{ roleId: string; status: string; nativeSessionId: string | null }>;
    assert.equal(membersAfterPrep.find((m) => m.roleId === impl.id)?.status, "ready_without_session", JSON.stringify(membersAfterPrep));
    assert.equal(membersAfterPrep.find((m) => m.roleId === impl.id)?.nativeSessionId, null);
    const preChatTrace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, "utf8") : "";
    assert.equal(preChatTrace.includes("turn/start"), false, "prepare must send 0 turn/start model calls");
    assert.equal(preChatTrace.includes("thread/start"), false, "prepare must not create native threads");

    // 1st @Impl message on empty project (no manual task/round/candidate!)
    const msg1 = await apiJson(server.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: impl.id,
        author: "User",
        body: "@Impl first project discussion question",
        mentions: [impl.id],
        requestId: "msg-p3t04-1",
      }),
    });
    assert.equal(msg1.status, 201);
    const disp1 = msg1.body.dispatch as { status: string; discussionId: string };
    assert.equal(disp1.status, "dispatched");

    // Wait for discussion 1 to complete
    for (let i = 0; i < 400; i += 1) {
      const d = (await apiJson(server.url, tok, `/api/collaboration/discussions/${disp1.discussionId}`)).body;
      if (d.state === "completed" || d.state === "failed") {
        assert.equal(d.state, "completed", JSON.stringify(d));
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }

    const rtAfter1 = (await apiJson(server.url, tok, "/api/collaboration/members/runtime")).body;
    const implAfter1 = (rtAfter1.members as Array<{ roleId: string; status: string; nativeSessionId: string | null; nativeThreadId: string | null }>)
      .find((m) => m.roleId === impl.id)!;
    assert.equal(implAfter1.status, "connected");
    assert.ok(implAfter1.nativeSessionId);
    assert.ok(implAfter1.nativeThreadId);
    firstSessionId = implAfter1.nativeSessionId!;
    firstThreadId = implAfter1.nativeThreadId!;

    // 2nd @Impl message reuses EXACT same nativeSessionId & nativeThreadId with delta delivery
    const msg2 = await apiJson(server.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: impl.id,
        author: "User",
        body: "@Impl follow-up question in same project scope",
        mentions: [impl.id],
        requestId: "msg-p3t04-2",
      }),
    });
    assert.equal(msg2.status, 201);
    const disp2 = msg2.body.dispatch as { status: string; discussionId: string };
    for (let i = 0; i < 400; i += 1) {
      const d = (await apiJson(server.url, tok, `/api/collaboration/discussions/${disp2.discussionId}`)).body;
      if (d.state === "completed" || d.state === "failed") {
        assert.equal(d.state, "completed", JSON.stringify(d));
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }

    const rtAfter2 = (await apiJson(server.url, tok, "/api/collaboration/members/runtime")).body;
    const implAfter2 = (rtAfter2.members as Array<{ roleId: string; status: string; nativeSessionId: string | null; nativeThreadId: string | null }>)
      .find((m) => m.roleId === impl.id)!;
    assert.equal(implAfter2.nativeSessionId, firstSessionId, "follow-up must reuse same nativeSessionId");
    assert.equal(implAfter2.nativeThreadId, firstThreadId, "follow-up must reuse same nativeThreadId");

    // Verify P3-T03 incremental delta delivery happened on the 2nd turn
    const deliveries = listContextDeliveries(store, { roleId: impl.id }).items;
    assert.ok(deliveries.some((d) => d.mode === "initial" && d.state === "acknowledged"));
    assert.ok(deliveries.some((d) => d.mode === "delta" && d.state === "acknowledged"));

    // M04: @Review on same backend gets its OWN separate native session
    const msgRev = await apiJson(server.url, tok, "/api/messages", {
      method: "POST",
      body: JSON.stringify({
        roleId: rev.id,
        author: "User",
        body: "@Review independent review member question",
        mentions: [rev.id],
        requestId: "msg-p3t04-rev-1",
      }),
    });
    assert.equal(msgRev.status, 201);
    const dispRev = msgRev.body.dispatch as { discussionId: string };
    for (let i = 0; i < 400; i += 1) {
      const d = (await apiJson(server.url, tok, `/api/collaboration/discussions/${dispRev.discussionId}`)).body;
      if (d.state === "completed" || d.state === "failed") {
        assert.equal(d.state, "completed", JSON.stringify(d));
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    const rtAfterRev = (await apiJson(server.url, tok, "/api/collaboration/members/runtime")).body;
    const revAfter = (rtAfterRev.members as Array<{ roleId: string; status: string; nativeSessionId: string | null }>)
      .find((m) => m.roleId === rev.id)!;
    assert.equal(revAfter.status, "connected");
    assert.ok(revAfter.nativeSessionId && revAfter.nativeSessionId !== firstSessionId, "Impl and Review must have separate native sessions");
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    store.close();
  }

  // M03 Reopen persistence: reopen project -> GET runtime still connected -> 3rd @Impl reuses same session
  const reopenedStore = WorkspaceStore.open(proj);
  const reopenedHost = makeHost(reopenedStore);
  const reopenedServer = await startServer(reopenedHost, { token: tok });
  try {
    const rtReopen = (await apiJson(reopenedServer.url, tok, "/api/collaboration/members/runtime")).body;
    assert.equal((rtReopen.discussionScope as { id: string }).id, firstScopeId);
    const implReopen = (rtReopen.members as Array<{ roleId: string; status: string; nativeSessionId: string | null }>)
      .find((m) => m.roleId === impl.id)!;
    assert.equal(implReopen.status, "connected");
    assert.equal(implReopen.nativeSessionId, firstSessionId);

    // Create backup and verify M07 read-only restored DB rejects prepare/rebuild with 403 while GET runtime succeeds
    const backupDir = join(base, "backups");
    const restoreDir = join(base, "restored");
    mkdirSync(backupDir, { recursive: true });
    const bkp = await createBackup(reopenedStore, {
      projectId: reopenedStore.projectId,
      operationId: "bkp-p3t04-1",
      destinationRoot: backupDir,
      includeProjectPaths: [],
    });
    restoreBackup({
      operationId: "rst-p3t04-1",
      backupPath: bkp.backupPath,
      expectedProjectId: reopenedStore.projectId,
      expectedManifestHash: bkp.manifestHash,
      targetRoot: restoreDir,
    });
    const roStore = WorkspaceStore.open(restoreDir);
    assert.equal(roStore.workspaceMode, "restored-read-only");
    const roServer = await startServer({ store: roStore }, { token: tok });
    try {
      const roRt = await apiJson(roServer.url, tok, "/api/collaboration/members/runtime");
      assert.equal(roRt.status, 200);
      assert.equal(roRt.body.workspaceMode, "restored-read-only");

      const roPrep = await apiJson(roServer.url, tok, "/api/collaboration/members/prepare", {
        method: "POST",
        body: JSON.stringify({ requestId: "ro-prep-1", expectedRevision: 1 }),
      });
      assert.equal(roPrep.status, 403);

      const roReb = await apiJson(roServer.url, tok, `/api/collaboration/members/${impl.id}/rebuild`, {
        method: "POST",
        body: JSON.stringify({ requestId: "ro-reb-1", expectedGeneration: 1, expectedConfigVersion: 1 }),
      });
      assert.equal(roReb.status, 403);
    } finally {
      await roServer.close();
      roStore.close();
    }
  } finally {
    await reopenedServer.close();
    await reopenedHost.orchestrator?.close();
    await reopenedHost.queue?.close();
    await reopenedHost.codex?.close();
    reopenedStore.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("P3-T04 round-002 T04-F01/F02/F04: concurrent same-member @messages serialize and reuse one session, rebuild CAS allows exactly one winner, and throwing/rejecting probe is isolated per backend", async () => {
  const base = makeTestRoot("pa-p3t04-r2-");
  const proj = join(base, "proj");
  const traceFile = join(base, "codex-trace-r2.jsonl");
  mkdirSync(proj, { recursive: true });
  const tok = "p3t04-r2-token";

  const store = WorkspaceStore.initialize(proj, "P3-T04 Round2 Repairs", [
    { name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "RevCodex", kind: "review", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "DiscDsh", kind: "discussion", backend: "deepseek-harness", provider: "deepseek-official", model: "deepseek-v4-flash", effort: "low" },
    { name: "DiscAgy", kind: "discussion", backend: "agy", provider: "antigravity-local", model: "gemini-3.8-flash-low", effort: null },
  ]);
  const roles = store.listRoles();
  const impl = roles.find((r) => r.name === "Impl")!;
  const revCodex = roles.find((r) => r.name === "RevCodex")!;
  const discDsh = roles.find((r) => r.name === "DiscDsh")!;
  const discAgy = roles.find((r) => r.name === "DiscAgy")!;

  // -------------------------------------------------------------------------
  // T04-F04: Single-backend probe throw/rejection is isolated; healthy backends proceed & probe is deduplicated
  // -------------------------------------------------------------------------
  const collab = new CollaborationStore(store);
  const cfg = collab.setConfig({
    expectedRevision: 0,
    requestId: "r2-cfg-1",
    implementationRoleId: impl.id,
    reviewRoleId: revCodex.id,
    discussionRoleId: discDsh.id,
  });
  const caps = getBackendCapabilities({
    codexVersion: CODEX_BACKEND_VERSION,
    codexAvailable: true,
    dshAvailable: true,
    agyAvailable: true,
    agyModels: [{ id: "gemini-3.8-flash-low", efforts: [], defaultEffort: null, verified: true }],
  });
  const probeCounts: Record<string, number> = {};
  const isolatedSnap = await prepareProjectMembers(store, {
    requestId: "r2-prep-isolate-1",
    expectedRevision: cfg.revision,
    capabilities: caps,
    probeBackend: async (backend) => {
      probeCounts[backend] = (probeCounts[backend] ?? 0) + 1;
      if (backend === "deepseek-harness") {
        throw new Error("DSH_SYNC_PROBE_CRASH");
      }
      if (backend === "agy") {
        return Promise.reject(new Error("AGY_ASYNC_PROBE_REJECT"));
      }
      return { available: true };
    },
  });
  assert.equal(probeCounts[CODEX_BACKEND_ID], 1, "codex probe shared once across Impl and RevCodex");
  assert.equal(probeCounts["deepseek-harness"], 1);
  assert.equal(probeCounts["agy"], 1);
  assert.equal(isolatedSnap.members.find((m) => m.roleId === impl.id)?.status, "ready_without_session");
  assert.equal(isolatedSnap.members.find((m) => m.roleId === revCodex.id)?.status, "ready_without_session");
  const dshBlocked = isolatedSnap.members.find((m) => m.roleId === discDsh.id)!;
  const agyBlocked = isolatedSnap.members.find((m) => m.roleId === discAgy.id)!;
  assert.equal(dshBlocked.status, "blocked");
  assert.match(dshBlocked.reason ?? "", /DSH_SYNC_PROBE_CRASH/);
  assert.equal(agyBlocked.status, "blocked");
  assert.match(agyBlocked.reason ?? "", /AGY_ASYNC_PROBE_REJECT/);

  // -------------------------------------------------------------------------
  // T04-F02: Concurrent rebuildMemberSession CAS race (same expectedGeneration, different requestIds -> exactly 1 wins)
  // -------------------------------------------------------------------------
  const raceResults = await Promise.allSettled([
    rebuildMemberSession(store, {
      roleId: impl.id,
      requestId: "r2-rebuild-race-A",
      expectedGeneration: 1,
      expectedConfigVersion: impl.configVersion,
      capabilities: caps,
      probeBackend: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { available: true };
      },
    }),
    rebuildMemberSession(store, {
      roleId: impl.id,
      requestId: "r2-rebuild-race-B",
      expectedGeneration: 1,
      expectedConfigVersion: impl.configVersion,
      capabilities: caps,
      probeBackend: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { available: true };
      },
    }),
  ]);
  const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
  const rejected = raceResults.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(fulfilled.length, 1, "exactly one concurrent rebuild must win CAS");
  assert.equal(rejected.length, 1, "losing concurrent rebuild must fail with 409 stale_revision");
  assert.ok(rejected[0]!.reason instanceof CollaborationError && rejected[0]!.reason.status === 409);
  assert.equal(getMemberRuntimeSnapshot(store).members.find((m) => m.roleId === impl.id)?.generation, 2);

  // -------------------------------------------------------------------------
  // T04-F01: Concurrent HTTP @Impl messages serialize cleanly on same project discussion scope and reuse 1 session
  // -------------------------------------------------------------------------
  const host: WorkspaceHost = {
    store,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "ready", traceFile],
      appServerArgs: [FIXTURE_SERVER, "ready", traceFile],
    },
  };
  const server = await startServer(host, { token: tok });
  try {
    const [m1, m2] = await Promise.all([
      apiJson(server.url, tok, "/api/messages", {
        method: "POST",
        body: JSON.stringify({
          roleId: impl.id,
          author: "User",
          body: "@Impl concurrent message ONE",
          mentions: [impl.id],
          requestId: "r2-conc-msg-1",
        }),
      }),
      apiJson(server.url, tok, "/api/messages", {
        method: "POST",
        body: JSON.stringify({
          roleId: impl.id,
          author: "User",
          body: "@Impl concurrent message TWO",
          mentions: [impl.id],
          requestId: "r2-conc-msg-2",
        }),
      }),
    ]);
    assert.equal(m1.status, 201);
    assert.equal(m2.status, 201);
    const d1Id = (m1.body.dispatch as { discussionId: string }).discussionId;
    const d2Id = (m2.body.dispatch as { discussionId: string }).discussionId;
    assert.ok(d1Id && d2Id && d1Id !== d2Id);

    // Wait for BOTH concurrent discussions to finish
    let d1State = "";
    let d2State = "";
    for (let i = 0; i < 600; i += 1) {
      d1State = String((await apiJson(server.url, tok, `/api/collaboration/discussions/${d1Id}`)).body.state);
      d2State = String((await apiJson(server.url, tok, `/api/collaboration/discussions/${d2Id}`)).body.state);
      if (["completed", "failed", "blocked", "cancelled"].includes(d1State) &&
          ["completed", "failed", "blocked", "cancelled"].includes(d2State)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 35));
    }
    assert.equal(d1State, "completed", "first concurrent discussion must complete");
    assert.equal(d2State, "completed", "second concurrent discussion must auto-continue and complete");

    const sessions = store.db
      .prepare("SELECT id, thread_id FROM agent_sessions WHERE project_id = ? AND role_id = ? AND status = 'active'")
      .all(store.projectId, impl.id) as Array<{ id: string; thread_id: string }>;
    assert.equal(sessions.length, 1, "concurrent @Impl messages must create only ONE native session and reuse it");

    const attempts = store.db
      .prepare("SELECT session_id, turn_id, state FROM agent_attempts WHERE project_id = ? ORDER BY created_at ASC")
      .all(store.projectId) as Array<{ session_id: string; turn_id: string; state: string }>;
    const implAttempts = attempts.filter((a) => a.session_id === sessions[0]!.id);
    assert.equal(implAttempts.length, 2, "exactly 2 attempts on the single shared native session");
    assert.ok(implAttempts.every((a) => a.state === "succeeded" && a.turn_id.length > 0));

    // Verify incremental delta delivery on the 2nd concurrent turn
    const deliveries = listContextDeliveries(store, { roleId: impl.id }).items;
    assert.ok(deliveries.some((d) => d.mode === "delta" && d.state === "acknowledged"));
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("P3-T04 round-003 T04-F03 & T04-F05: concurrent prepareProjectMembers with barrier converges cleanly and bindMemberSessionFromAttempt rejects conflicting attemptId/jobId/agentRequestId", async () => {
  const base = makeTestRoot("pa-p3t04-r3-");
  const proj = join(base, "proj");
  mkdirSync(proj, { recursive: true });

  const store = WorkspaceStore.initialize(proj, "P3-T04 Round3 Repairs", [
    { name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Review", kind: "review", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
  ]);
  try {
    const roles = store.listRoles();
    const impl = roles.find((r) => r.name === "Impl")!;
    const rev = roles.find((r) => r.name === "Review")!;
    const collab = new CollaborationStore(store);
    const cfg = collab.setConfig({
      expectedRevision: 0,
      requestId: "r3-cfg-1",
      implementationRoleId: impl.id,
      reviewRoleId: rev.id,
      discussionRoleId: null,
    });
    const caps = getBackendCapabilities({ codexVersion: CODEX_BACKEND_VERSION, codexAvailable: true });

    // -------------------------------------------------------------------------
    // T04-F05: Two concurrent prepareProjectMembers with DIFFERENT requestIds + probe barrier
    // -------------------------------------------------------------------------
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((res) => {
      releaseBarrier = res;
    });
    const barrierProbe = async () => {
      arrived += 1;
      if (arrived >= 2) releaseBarrier();
      await barrier;
      return { available: true };
    };

    const [prepA, prepB] = await Promise.all([
      prepareProjectMembers(store, {
        requestId: "r3-prep-concurrent-A",
        expectedRevision: cfg.revision,
        capabilities: caps,
        probeBackend: barrierProbe,
      }),
      prepareProjectMembers(store, {
        requestId: "r3-prep-concurrent-B",
        expectedRevision: cfg.revision,
        capabilities: caps,
        probeBackend: barrierProbe,
      }),
    ]);

    assert.ok(prepA.discussionScope && prepB.discussionScope);
    assert.equal(prepA.discussionScope!.id, prepB.discussionScope!.id);
    const scopeCount = (
      store.db
        .prepare("SELECT COUNT(*) AS cnt FROM project_discussion_scopes WHERE project_id = ? AND status = 'active'")
        .get(store.projectId) as { cnt: number }
    ).cnt;
    assert.equal(scopeCount, 1, "must converge to exactly 1 active discussion scope");

    const bindingRows = store.db
      .prepare("SELECT role_id, generation, status FROM member_bindings WHERE project_id = ?")
      .all(store.projectId) as Array<{ role_id: string; generation: number; status: string }>;
    assert.equal(bindingRows.length, 2, "exactly 1 binding per member");
    assert.ok(bindingRows.every((b) => b.generation === 1 && b.status === "ready_without_session"));

    // -------------------------------------------------------------------------
    // T04-F03: Conflicting attemptId / jobId / agentRequestId (nonexistent OR another valid record) MUST reject
    // -------------------------------------------------------------------------
    const scope = getActiveProjectDiscussionScope(store)!;
    const providerStore = new ProviderStore(store);
    const mImpl = prepA.members.find((m) => m.roleId === impl.id)!;
    const candPath = join(proj, ".personal-agent", "workspaces", scope.candidateId, "source");

    const { request: req1 } = await providerStore.createAgentRequest({
      requestId: "r3-req-1",
      taskId: scope.taskId,
      roundId: scope.roundId,
      roleId: impl.id,
      candidateId: scope.candidateId,
      sessionId: null,
      prompt: "r3 planning turn 1",
      backend: CODEX_BACKEND_ID,
      provider: "openai",
      model: "gpt-5.3-codex",
      effort: "medium",
      memberConfigVersion: impl.configVersion,
      memberConfigFingerprint: mImpl.memberConfigFingerprint,
      purpose: "planning",
      visibility: [impl.id],
    });
    const { request: req2 } = await providerStore.createAgentRequest({
      requestId: "r3-req-2",
      taskId: scope.taskId,
      roundId: scope.roundId,
      roleId: impl.id,
      candidateId: scope.candidateId,
      sessionId: null,
      prompt: "r3 planning turn 2",
      backend: CODEX_BACKEND_ID,
      provider: "openai",
      model: "gpt-5.3-codex",
      effort: "medium",
      memberConfigVersion: impl.configVersion,
      memberConfigFingerprint: mImpl.memberConfigFingerprint,
      purpose: "planning",
      visibility: [impl.id],
    });
    const ts = new Date().toISOString();
    store.db
      .prepare(
        "INSERT INTO run_queue_jobs (id, project_id, sequence, task_id, round_id, backend, backend_version, request_id, input_hash, state, attempt, run_id, agent_request_id, created_at, updated_at) " +
          "VALUES ('r3-job-1', ?, 1, ?, ?, ?, ?, 'r3-q-1', 'h1', 'succeeded', 1, 'r3-run-1', ?, ?, ?)",
      )
      .run(store.projectId, scope.taskId, scope.roundId, CODEX_BACKEND_ID, CODEX_BACKEND_VERSION, req1.id, ts, ts);
    store.db
      .prepare(
        "INSERT INTO run_queue_jobs (id, project_id, sequence, task_id, round_id, backend, backend_version, request_id, input_hash, state, attempt, run_id, agent_request_id, created_at, updated_at) " +
          "VALUES ('r3-job-2', ?, 2, ?, ?, ?, ?, 'r3-q-2', 'h2', 'succeeded', 1, 'r3-run-2', ?, ?, ?)",
      )
      .run(store.projectId, scope.taskId, scope.roundId, CODEX_BACKEND_ID, CODEX_BACKEND_VERSION, req2.id, ts, ts);

    const sess1 = providerStore.createSession({
      roleId: impl.id,
      taskId: scope.taskId,
      roundId: scope.roundId,
      candidateId: scope.candidateId,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      threadId: "thread-r3-1",
      provider: "openai",
      model: "gpt-5.3-codex",
      effort: "medium",
      memberConfigVersion: impl.configVersion,
      memberConfigFingerprint: mImpl.memberConfigFingerprint,
      purpose: "planning",
      visibility: [impl.id],
      effectivePolicy: computeEffectivePolicy("implementation", candPath, "planning"),
    });
    const att1 = providerStore.recordAttemptStart({
      jobId: "r3-job-1",
      runId: "r3-run-1",
      attempt: 1,
      agentRequestId: req1.id,
      sessionId: sess1.id,
      threadId: sess1.threadId,
      mode: "start",
    });
    providerStore.recordAttemptTurnId("r3-job-1", 1, "turn-r3-1");
    providerStore.recordAttemptTerminal({ jobId: "r3-job-1", attempt: 1, state: "succeeded" });

    providerStore.recordAttemptStart({
      jobId: "r3-job-2",
      runId: "r3-run-2",
      attempt: 1,
      agentRequestId: req2.id,
      sessionId: sess1.id,
      threadId: sess1.threadId,
      mode: "resume",
    });
    providerStore.recordAttemptTurnId("r3-job-2", 1, "turn-r3-2");
    providerStore.recordAttemptTerminal({ jobId: "r3-job-2", attempt: 1, state: "succeeded" });

    const beforeBindRev = getMemberRuntimeSnapshot(store).members.find((m) => m.roleId === impl.id)!.revision;

    // Conflicting receipts MUST all return false and preserve binding state/revision
    const conflictCases = [
      { attemptId: att1.id, jobId: "nonexistent-job", agentRequestId: req1.id },
      { attemptId: att1.id, jobId: "r3-job-2", agentRequestId: req1.id },
      { attemptId: att1.id, jobId: "r3-job-1", agentRequestId: "nonexistent-req" },
      { attemptId: att1.id, jobId: "r3-job-1", agentRequestId: req2.id },
      { attemptId: null, jobId: "r3-job-1", agentRequestId: req2.id },
    ];
    for (const c of conflictCases) {
      assert.equal(
        bindMemberSessionFromAttempt(store, {
          roleId: impl.id,
          candidateId: scope.candidateId,
          attemptId: c.attemptId,
          jobId: c.jobId,
          agentRequestId: c.agentRequestId,
          sessionId: sess1.id,
          turnId: "turn-r3-1",
          expectedGeneration: 1,
          outcome: "succeeded",
        }),
        false,
        `conflicting receipt ${JSON.stringify(c)} must be rejected`,
      );
    }
    const afterConflicts = getMemberRuntimeSnapshot(store).members.find((m) => m.roleId === impl.id)!;
    assert.equal(afterConflicts.status, "ready_without_session");
    assert.equal(afterConflicts.nativeSessionId, null);
    assert.equal(afterConflicts.revision, beforeBindRev);

    // Consistent receipt succeeds cleanly
    assert.equal(
      bindMemberSessionFromAttempt(store, {
        roleId: impl.id,
        candidateId: scope.candidateId,
        attemptId: att1.id,
        jobId: "r3-job-1",
        agentRequestId: req1.id,
        sessionId: sess1.id,
        turnId: "turn-r3-1",
        expectedGeneration: 1,
        outcome: "succeeded",
      }),
      true,
    );
    assert.equal(getMemberRuntimeSnapshot(store).members.find((m) => m.roleId === impl.id)!.status, "connected");
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("P3-T04 round-004 T04-F06: post-commit ResourceStore.retain interruption (before 1st retain and between 2 retains) compensates consumers on same-requestId re-entry after reopen without re-probing or resurrecting closed/drifted members", async () => {
  const base = makeTestRoot("pa-p3t04-r4-");
  const caps = getBackendCapabilities({ codexVersion: CODEX_BACKEND_VERSION, codexAvailable: true });
  const origRetain = ResourceStore.prototype.retain;

  // Scenario A: Crash AFTER SQL commit, BEFORE 1st member-binding retain
  const projA = join(base, "proj-a");
  mkdirSync(projA, { recursive: true });
  let storeA = WorkspaceStore.initialize(projA, "P3-T04 R4 Scenario A", [
    { name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Review", kind: "review", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
  ]);
  try {
    const impl = storeA.listRoles().find((r) => r.name === "Impl")!;
    const rev = storeA.listRoles().find((r) => r.name === "Review")!;
    const cfg = new CollaborationStore(storeA).setConfig({
      expectedRevision: 0,
      requestId: "r4-a-cfg",
      implementationRoleId: impl.id,
      reviewRoleId: rev.id,
      discussionRoleId: null,
    });

    // Inject fault on first member-binding retain
    let probeCount = 0;
    ResourceStore.prototype.retain = function (req) {
      if (req.consumer.consumerId.startsWith("member-binding:")) {
        throw new Error("INJECTED_CRASH_BEFORE_FIRST_MEMBER_RETAIN");
      }
      return origRetain.call(this, req);
    };
    try {
      await assert.rejects(
        () =>
          prepareProjectMembers(storeA, {
            requestId: "r4-a-prep",
            expectedRevision: cfg.revision,
            capabilities: caps,
            probeBackend: async () => {
              probeCount += 1;
              return { available: true };
            },
          }),
        /INJECTED_CRASH_BEFORE_FIRST_MEMBER_RETAIN/,
        "retain failure must not be swallowed",
      );
    } finally {
      ResourceStore.prototype.retain = origRetain;
    }
    assert.equal(probeCount, 1);

    // Reopen workspace and verify member consumers are missing before re-entry
    storeA.close();
    storeA = WorkspaceStore.open(projA);
    const scopeA = getActiveProjectDiscussionScope(storeA)!;
    const resBefore = readAllStoredResources(storeA).find((r) => r.kind === "candidate" && r.producerId === scopeA.candidateId)!;
    assert.equal(resBefore.consumers.filter((c) => c.consumerId.startsWith("member-binding:")).length, 0);

    // Same-requestId re-entry compensates BOTH active member consumers with 0 probes and no gen bump
    const recoveredA = await prepareProjectMembers(storeA, {
      requestId: "r4-a-prep",
      expectedRevision: cfg.revision,
      capabilities: caps,
      probeBackend: async () => {
        probeCount += 1;
        return { available: true };
      },
    });
    assert.equal(probeCount, 1, "re-entry compensation must not re-probe CLI");
    assert.equal(recoveredA.members.find((m) => m.roleId === impl.id)?.generation, 1);
    assert.equal(recoveredA.members.find((m) => m.roleId === rev.id)?.generation, 1);

    const resAfter = readAllStoredResources(storeA).find((r) => r.kind === "candidate" && r.producerId === scopeA.candidateId)!;
    assert.equal(resAfter.consumers.filter((c) => c.consumerId === `member-binding:${impl.id}` && c.state === "active").length, 1);
    assert.equal(resAfter.consumers.filter((c) => c.consumerId === `member-binding:${rev.id}` && c.state === "active").length, 1);

    // Repeated healthy re-entry stays idempotent (no duplicate consumers, 0 probes, generation=1)
    await prepareProjectMembers(storeA, {
      requestId: "r4-a-prep",
      expectedRevision: cfg.revision,
      capabilities: caps,
      probeBackend: async () => {
        probeCount += 1;
        return { available: true };
      },
    });
    assert.equal(probeCount, 1);
    const resReplay = readAllStoredResources(storeA).find((r) => r.kind === "candidate" && r.producerId === scopeA.candidateId)!;
    assert.equal(resReplay.consumers.filter((c) => c.consumerId === `member-binding:${impl.id}`).length, 1);
    assert.equal(resReplay.consumers.filter((c) => c.consumerId === `member-binding:${rev.id}`).length, 1);
  } finally {
    ResourceStore.prototype.retain = origRetain;
    storeA.close();
  }

  // Scenario B: Crash BETWEEN 1st member retain and 2nd member retain + closed/removed member NOT resurrected
  const projB = join(base, "proj-b");
  mkdirSync(projB, { recursive: true });
  let storeB = WorkspaceStore.initialize(projB, "P3-T04 R4 Scenario B", [
    { name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Review", kind: "review", backend: CODEX_BACKEND_ID, provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
  ]);
  try {
    const impl = storeB.listRoles().find((r) => r.name === "Impl")!;
    const rev = storeB.listRoles().find((r) => r.name === "Review")!;
    const cfg = new CollaborationStore(storeB).setConfig({
      expectedRevision: 0,
      requestId: "r4-b-cfg",
      implementationRoleId: impl.id,
      reviewRoleId: rev.id,
      discussionRoleId: null,
    });

    let memberRetainCalls = 0;
    ResourceStore.prototype.retain = function (req) {
      if (req.consumer.consumerId.startsWith("member-binding:")) {
        memberRetainCalls += 1;
        if (memberRetainCalls === 2) {
          throw new Error("INJECTED_CRASH_BETWEEN_TWO_MEMBER_RETAINS");
        }
      }
      return origRetain.call(this, req);
    };
    try {
      await assert.rejects(
        () =>
          prepareProjectMembers(storeB, {
            requestId: "r4-b-prep",
            expectedRevision: cfg.revision,
            capabilities: caps,
            probeBackend: async () => ({ available: true }),
          }),
        /INJECTED_CRASH_BETWEEN_TWO_MEMBER_RETAINS/,
      );
    } finally {
      ResourceStore.prototype.retain = origRetain;
    }

    // Reopen workspace: 1st member has active consumer, 2nd is missing
    storeB.close();
    storeB = WorkspaceStore.open(projB);
    const scopeB = getActiveProjectDiscussionScope(storeB)!;
    const resMid = readAllStoredResources(storeB).find((r) => r.kind === "candidate" && r.producerId === scopeB.candidateId)!;
    assert.equal(resMid.consumers.filter((c) => c.consumerId.startsWith("member-binding:") && c.state === "active").length, 1);

    // Same-requestId re-entry completes the 2nd member without duplicating the 1st
    await prepareProjectMembers(storeB, {
      requestId: "r4-b-prep",
      expectedRevision: cfg.revision,
      capabilities: caps,
      probeBackend: async () => ({ available: true }),
    });
    const resFull = readAllStoredResources(storeB).find((r) => r.kind === "candidate" && r.producerId === scopeB.candidateId)!;
    assert.equal(resFull.consumers.filter((c) => c.consumerId === `member-binding:${impl.id}` && c.state === "active").length, 1);
    assert.equal(resFull.consumers.filter((c) => c.consumerId === `member-binding:${rev.id}` && c.state === "active").length, 1);

    // Remove/close rev binding -> re-entering old requestId MUST NOT resurrect rev's consumer!
    onMemberConfigOrRoleChanged(storeB, rev.id, "removed");
    await prepareProjectMembers(storeB, {
      requestId: "r4-b-prep",
      expectedRevision: cfg.revision,
      capabilities: caps,
      probeBackend: async () => ({ available: true }),
    });
    const resAfterClose = readAllStoredResources(storeB).find((r) => r.kind === "candidate" && r.producerId === scopeB.candidateId)!;
    assert.equal(resAfterClose.consumers.find((c) => c.consumerId === `member-binding:${rev.id}`)?.state, "released");
    assert.equal(resAfterClose.consumers.find((c) => c.consumerId === `member-binding:${impl.id}`)?.state, "active");
  } finally {
    ResourceStore.prototype.retain = origRetain;
    storeB.close();
    rmSync(base, { recursive: true, force: true });
  }
});
