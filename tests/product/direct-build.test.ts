import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { CollaborationStore } from "../../packages/collaboration/collaboration-store.ts";
import { ensureProjectDiscussionScope } from "../../packages/collaboration/member-sessions.ts";
import {
  applyDirectBuild,
  directHistoryBudget,
  discardDirectBuild,
  getDirectBuild,
  recoverInterruptedDirectBuilds,
  selectDirectBuildRole,
  waitForActiveDirectBuilds,
  type DirectBuildRecord,
} from "../../packages/collaboration/direct-build.ts";
import { CODEX_BACKEND_ID } from "../../packages/execution/codex-protocol.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { OPENAI_API_BACKEND_ID } from "../../packages/execution/role-backends.ts";
import { scanCandidateDirectoryFiles } from "../../packages/workspace/apply-verified.ts";
import { directCandidateOperation, reviewDigest } from "../../packages/workspace/candidate-diff.ts";
import { getCandidate } from "../../packages/workspace/candidates.ts";
import { DEFAULT_CONVERSATION_ID, WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

const FIXTURE = resolve("tests/product/fixtures/codex-app-server.ts");

function codexCfg(scenario = "ready") {
  return {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model: "gpt-5.3-codex",
    appServerArgs: [FIXTURE, scenario],
    versionArgs: [FIXTURE, "--version", scenario],
    requestTimeoutMs: 5_000,
    turnTimeoutMs: 15_000,
  };
}

function cleanup(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* disposable scratch */
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const val = await fn();
    if (predicate(val)) return val;
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${JSON.stringify(val)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

test("queued quick changes in different conversations start in order once, skipping a cancelled item", async () => {
  const dir = createTempTestDir("queued-direct-");
  writeFileSync(join(dir, "index.ts"), "export const v = 1;\n");
  const store = WorkspaceStore.initialize(dir, "Quick changes", [
    { id: "impl", name: "开发", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
  ]);
  const claims: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queue = new RunQueue(store, { onStage: async (stage, job) => {
    if (stage !== "after_claim") return;
    claims.push(job.id);
    if (claims.length === 1) await gate;
  } });
  const host: WorkspaceHost = { store, queue, autoDiscoverEnabled: false,
    codexConfig: { ...codexCfg(), requestTimeoutMs: 15_000, turnTimeoutMs: 30_000 } };
  const token = "queued-direct";
  const server = await startServer(host, { token });
  const send = async (title: string) => {
    const conversationId = store.createConversation({ title }).id;
    const response = await fetch(server.url + "/api/messages", {
      method: "POST", headers: { "content-type": "application/json", "x-pa-token": token, origin: server.url },
      body: JSON.stringify({ author: "user", conversationId, body: title, mode: "build", autoDispatch: true }),
    });
    const { dispatch } = await response.json();
    assert.equal(dispatch.status, "dispatched", dispatch.reason);
    const build = await getDirectBuild(store, dispatch.directBuildId);
    assert.ok(build?.jobId);
    return { id: build.id, jobId: build.jobId, conversationId };
  };
  try {
    const a = await send("first"), b = await send("second"), cancelled = await send("cancelled"), c = await send("third");
    assert.deepEqual(claims, [a.jobId]);
    assert.equal(queue.get(b.jobId).state, "queued");
    await queue.cancel(cancelled.jobId);
    release();
    await waitFor(async () => queue.get(c.jobId).state,
      state => !["queued", "starting", "running"].includes(state), 90_000);
    await waitForActiveDirectBuilds();
    assert.deepEqual(claims, [a.jobId, b.jobId, c.jobId]);
    assert.equal(queue.get(cancelled.jobId).attempt, 0);
    for (const item of [a, b, c]) {
      const build = await getDirectBuild(store, item.id);
      assert.ok(build);
      assert.equal(build.state, "ready", build.errorMessage ?? "expected a completed quick change");
      assert.ok(build.summaryMessageId);
      assert.equal(store.getMessage(build.summaryMessageId).conversationId, item.conversationId);
      assert.equal(queue.get(item.jobId).attempt, 1);
      assert.equal(await queue.startDriven(item.jobId, () => true), null);
    }
  } finally {
    release();
    for (const job of queue.list()) if (job.state === "queued") await queue.cancel(job.id);
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("a driver never bypasses manual work, retries an interrupted attempt or claims a revoked job", async () => {
  const dir = createTempTestDir("queue-guards-");
  const store = WorkspaceStore.initialize(dir, "Queue guards", [
    { id: "disc", name: "讨论", kind: "discussion", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
  ]);
  const queue = new RunQueue(store);
  queue.registerBackend({ id: CODEX_BACKEND_ID, version: "fixture", start: async () => assert.fail("unexpected launch") });
  const token = "queue-guards";
  const server = await startServer({ store, queue, autoDiscoverEnabled: false }, { token });
  try {
    const headers = { "content-type": "application/json", "x-pa-token": token, origin: server.url };
    const { workspaceBinding } = await (await fetch(server.url + "/api/state", { headers })).json();
    const { taskId, roundId, candidateId } = await ensureProjectDiscussionScope(store);
    const { request } = await new ProviderStore(store).createAgentRequest({
      requestId: "message", taskId, roundId, candidateId, sessionId: null, roleId: "disc", prompt: "Read only",
      backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex", purpose: "planning", visibility: ["disc"],
    });
    const agent = { taskId, roundId, agentRequestId: request.id, backend: CODEX_BACKEND_ID, backendVersion: "fixture" };
    const automatic = queue.submit({ ...agent, requestId: "automatic" });
    let checked = false;
    assert.equal(await queue.startDriven(automatic.id, () => false, async () => {
      // A click arriving while the driver registers cannot take over the job.
      await assert.rejects(queue.startNext(automatic.id, "manual"), { code: "RESOURCE_BUSY" });
      for (const body of [{ workspaceBinding }, { workspaceBinding, expectedJobId: automatic.id }]) {
        const result = await fetch(server.url + "/api/queue/start", { method: "POST", headers, body: JSON.stringify(body) });
        assert.equal(result.status, 409);
        assert.equal((await result.json()).code, "RESOURCE_BUSY");
      }
      checked = true;
    }), null);
    assert.ok(checked);
    assert.equal(queue.get(automatic.id).attempt, 0);
    await queue.cancel(automatic.id);
    const manual = queue.submit({ taskId, roundId, requestId: "manual", backend: "local-diagnostic", backendVersion: "1" });
    const pending = queue.submit({ ...agent, requestId: "driven" });
    assert.equal(await queue.startDriven(manual.id, () => true), null);
    assert.equal(await queue.startDriven(pending.id, () => true), null);
    assert.equal(queue.get(manual.id).attempt, 0);
    // A prior process left an unresolved effect; the fresh request must not pass it.
    store.db.prepare("UPDATE run_queue_jobs SET state='interrupted_unknown', attempt=1 WHERE id=?").run(manual.id);
    await assert.rejects(queue.startDriven(pending.id, () => true), { code: "UNKNOWN_EFFECT" });
    assert.equal(queue.get(pending.id).attempt, 0);
    assert.equal(await queue.startDriven(pending.id, () => false), null);
    store.db.prepare("UPDATE run_queue_jobs SET attempt=1 WHERE id=?").run(pending.id);
    assert.equal(await queue.startDriven(pending.id, () => true), null);
    assert.deepEqual(queue.attempts(pending.id), []);
  } finally {
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("POST /api/messages with mode: 'build' (without @mentions) creates a direct_builds record instead of a Plan discussion", async () => {
  const dir = createTempTestDir("direct-build-mode-");
  writeFileSync(join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  const store = WorkspaceStore.initialize(dir, "DirectBuildMode", [
    { id: "disc", name: "产品讨论", kind: "discussion", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "impl", name: "代码实施", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
  ]);
  const token = "tok-direct-build-1";
  const host: WorkspaceHost = { store, codexConfig: codexCfg("ready"), autoDiscoverEnabled: false };
  const server = await startServer(host, { token });
  const headers = {
    "content-type": "application/json",
    "x-pa-token": token,
    origin: server.url,
  };

  try {
    // Verify role selection prefers implementation role with codex when no mentions
    const selected = selectDirectBuildRole(store.listRoles(), []);
    assert.equal(selected?.id, "impl");

    const res = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        author: "user",
        body: "帮我把 index.ts 改成 v = 2",
        mode: "build",
        autoDispatch: true,
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      id: string;
      dispatch?: {
        status: string;
        mode: string;
        directBuildId: string;
        roleId: string;
        candidateId: string;
      };
    };
    assert.equal(body.dispatch?.status, "dispatched");
    assert.equal(body.dispatch?.mode, "direct_build");
    assert.equal(body.dispatch?.roleId, "impl");
    assert.ok(body.dispatch?.directBuildId);
    assert.ok(body.dispatch?.candidateId);

    // No Plan discussion should have been created
    const collabStore = new CollaborationStore(store);
    assert.equal(collabStore.listDiscussions().length, 0);

    // Wait for background build to finish
    await waitForActiveDirectBuilds();
    const state = await waitFor(
      async () => {
        const sRes = await fetch(`${server.url}/api/state`, {
          headers: { "x-pa-token": token },
        });
        assert.equal(sRes.status, 200);
        return (await sRes.json()) as { directBuilds: DirectBuildRecord[]; messages: Array<{ id: string; conversationId?: string }> };
      },
      (s) => s.directBuilds.some((b) => b.id === body.dispatch!.directBuildId && b.state === "ready"),
    );

    const build = state.directBuilds.find((b) => b.id === body.dispatch!.directBuildId)!;
    assert.equal(build.state, "ready");
    assert.equal(build.roleId, "impl");
    assert.equal(build.roleName, "代码实施");
    assert.ok(build.summaryMessageId);
    assert.equal(build.statsAvailable, true);
    assert.equal(build.changedFilesCount, 0);
    const candidate = await getCandidate(store, build.candidateId);
    writeFileSync(join(candidate.sourcePath, "image.bin"), Buffer.from([0, 4, 1]));
    writeFileSync(join(candidate.sourcePath, "long.txt"), "line\n".repeat(2000));
    const stats = await getDirectBuild(store, build.id);
    assert.equal(stats?.files.find(f => f.path === "image.bin")?.binary, true);
    assert.equal(stats?.files.find(f => f.path === "long.txt")?.truncated, true);
    writeFileSync(candidate.baselinePath, "invalid baseline");
    const missing = await getDirectBuild(store, build.id);
    assert.equal(missing?.statsAvailable, false);
  } finally {
    await waitForActiveDirectBuilds();
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("role views exclude private direct tasks, including legacy titles, from state and graph", async () => {
  const dir = createTempTestDir("private-direct-");
  writeFileSync(join(dir, "private-input.txt"), "private baseline\n");
  const store = WorkspaceStore.initialize(dir, "PrivateDirect", [
    { id: "impl", name: "开发", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "other", name: "旁观", kind: "review" },
  ]);
  const token = "private-direct";
  const server = await startServer({ store, codexConfig: codexCfg(), autoDiscoverEnabled: false }, { token });
  const headers = { "x-pa-token": token, origin: server.url, "content-type": "application/json" };
  const state = async (role = "") => {
    const res = await fetch(server.url + "/api/state" + (role ? "?roleId=" + role : ""), { headers });
    assert.equal(res.status, 200);
    return await res.json() as {
      tasks: { id: string; title: string }[];
      candidates: { candidateId: string }[];
      graph: { nodes: { id: string }[]; roundDetails: Record<string, unknown> };
      directBuilds: DirectBuildRecord[];
    };
  };
  try {
    const ordinary = store.createDraftTask("Manual task");
    const secret = "PRIVATE_DIRECT_REQUEST";
    const res = await fetch(server.url + "/api/messages", {
      method: "POST", headers,
      body: JSON.stringify({ author: "user", body: secret, mode: "build", audience: ["impl"],
        mentions: ["impl"], autoDispatch: true }),
    });
    assert.equal(res.status, 201);
    await waitForActiveDirectBuilds();
    const owner = await state();
    const [build] = owner.directBuilds;
    assert.ok(build);
    assert.deepEqual(owner.tasks, store.listTasks());
    const candidateUrl = server.url + "/api/candidates/" + build.candidateId;
    for (const key of ["roleId", "viewerRoleId"]) {
      assert.equal((await fetch(candidateUrl + "?" + key + "=other", { headers })).status, 403);
      assert.equal((await fetch(candidateUrl + "?" + key + "=impl", { headers })).status, 200);
    }
    assert.equal((await fetch(candidateUrl, { headers })).status, 200);
    assert.equal((await fetch(candidateUrl + "?roleId=other&viewerRoleId=owner", { headers })).status, 403);
    const hidden = async () => {
      const outsider = await state("other");
      assert.ok(outsider.tasks.some(task => task.id === ordinary.id));
      assert.ok(outsider.graph.nodes.some(node => node.id === ordinary.id));
      const serialized = JSON.stringify(outsider);
      for (const value of [secret, build.taskId, build.roundId, build.candidateId, "private-input.txt"]) {
        assert.ok(!serialized.includes(value), "leaked " + value);
      }
      const summary = await fetch(server.url + "/api/rounds/" + build.roundId + "/summary?roleId=other", { headers });
      assert.equal(summary.status, 403);
    };
    await hidden();
    assert.ok(!owner.tasks.find(task => task.id === build.taskId)!.title.includes(secret));
    // Simulate an older workspace which copied the prompt into a task title.
    store.db.prepare("UPDATE tasks SET title = ? WHERE id = ?").run("Direct Build: " + secret, build.taskId);
    store.db.prepare("UPDATE direct_builds SET state = 'failed' WHERE id = ?").run(build.id);
    await hidden();
    for (const view of [await state(), await state("impl")]) {
      assert.ok(view.tasks.find(task => task.id === build.taskId)?.title.includes(secret));
      assert.ok(view.candidates.some(c => c.candidateId === build.candidateId));
      assert.ok(view.graph.roundDetails[build.roundId]);
      assert.equal(view.directBuilds[0]?.id, build.id);
    }
  } finally {
    await waitForActiveDirectBuilds();
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("applyDirectBuild copies added/modified files into project root, discardDirectBuild marks discarded, and HTTP endpoints enforce auth/origin guards", async () => {
  const dir = createTempTestDir("direct-build-apply-");
  writeFileSync(join(dir, "existing.txt"), "old content\n", "utf8");
  const store = WorkspaceStore.initialize(dir, "DirectBuildApply", [
    { id: "impl", name: "代码实施", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
  ]);
  const token = "tok-direct-build-2";
  const host: WorkspaceHost = { store, codexConfig: codexCfg("ready"), autoDiscoverEnabled: false };
  const server = await startServer(host, { token });
  const headers = {
    "content-type": "application/json",
    "x-pa-token": token,
    origin: server.url,
  };

  try {
    // 1. Trigger a direct build and let it reach 'ready'
    const res1 = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ author: "user", body: "修改文件", mode: "build" }),
    });
    assert.equal(res1.status, 201);
    const b1 = (await res1.json()) as { dispatch: { directBuildId: string; candidateId: string } };
    await waitForActiveDirectBuilds();

    // Simulate agent edits inside candidate workspace
    const cand1 = await getCandidate(store, b1.dispatch.candidateId);
    writeFileSync(join(cand1.sourcePath, "existing.txt"), "new content\n", "utf8");
    mkdirSync(join(cand1.sourcePath, "src"), { recursive: true });
    writeFileSync(join(cand1.sourcePath, "src", "added.ts"), "export const added = true;\n", "utf8");

    // Auth & origin guard checks on /apply
    const noAuthRes = await fetch(`${server.url}/api/direct-builds/${b1.dispatch.directBuildId}/apply`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: "{}",
    });
    assert.equal(noAuthRes.status, 401);

    const badOriginRes = await fetch(`${server.url}/api/direct-builds/${b1.dispatch.directBuildId}/apply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": token, origin: "http://evil.example" },
      body: "{}",
    });
    assert.equal(badOriginRes.status, 403);

    // Candidate diff preview should include newly added unscoped file
    const diffRes = await fetch(`${server.url}/api/candidates/${b1.dispatch.candidateId}/diff`, {
      headers: { "x-pa-token": token, origin: server.url },
    });
    assert.equal(diffRes.status, 200);
    const diffBody = (await diffRes.json()) as { files: Array<{ path: string; status: string }> };
    assert.ok(diffBody.files.some((f) => f.path === "existing.txt" && f.status === "modified"));
    assert.ok(diffBody.files.some((f) => f.path === "src/added.ts" && f.status === "added"));

    // Valid apply via HTTP
    const { workspaceBinding } = await (await fetch(server.url + "/api/state", { headers })).json();
    const snapshot = await (await fetch(server.url + "/api/reviews/direct/" + b1.dispatch.directBuildId +
      "?viewerRoleId=owner", { headers })).json();
    const applyRes = await fetch(`${server.url}/api/direct-builds/${b1.dispatch.directBuildId}/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workspaceBinding, viewerRoleId: "owner", confirmed: true, reviewDigest: snapshot.digest }),
    });
    assert.equal(applyRes.status, 200);
    const applied = (await applyRes.json()) as DirectBuildRecord;
    assert.equal(applied.state, "applied");
    const reviewHistory = async () => (await fetch(server.url + "/api/reviews/direct/" +
      b1.dispatch.directBuildId + "?viewerRoleId=owner", { headers })).json();
    const history = await reviewHistory();
    assert.deepEqual(history.files, snapshot.files, "historical diff must use the pre-apply bytes");
    assert.deepEqual(applied.files.find(f => f.path === "existing.txt"), {
      path: "existing.txt", status: "modified", additions: 1, deletions: 1,
    });

    // Neither subsequent project edits nor a changed candidate are historical evidence.
    writeFileSync(join(dir, "existing.txt"), "private newer bytes\n");
    assert.deepEqual((await reviewHistory()).files, snapshot.files);
    writeFileSync(join(dir, "existing.txt"), "new content\n");
    writeFileSync(join(cand1.sourcePath, "existing.txt"), "unreviewed new bytes\n");
    const changed = await reviewHistory();
    assert.deepEqual(changed.conflicts, ["existing.txt"]);
    assert.equal(changed.files[0].diff, "");
    assert.match(changed.files[0].unavailableReason, /候选文件与采纳时不同/);
    writeFileSync(join(cand1.sourcePath, "existing.txt"), "new content\n");

    // Verify files were written to project root
    assert.equal(readFileSync(join(dir, "existing.txt"), "utf8"), "new content\n");
    assert.equal(existsSync(join(dir, "src", "added.ts")), true);
    assert.equal(readFileSync(join(dir, "src", "added.ts"), "utf8"), "export const added = true;\n");

    const state = await (await fetch(server.url + "/api/state", { headers })).json();
    const receipt = state.directBuilds.find((b: DirectBuildRecord) => b.id === b1.dispatch.directBuildId).applyHistory;
    assert.equal(receipt.status, "available");
    const rollback = async (paths: string[]) => fetch(
      `${server.url}/api/development/direct-builds/${b1.dispatch.directBuildId}/rollback`,
      { method: "POST", headers, body: JSON.stringify({
        workspaceBinding: state.workspaceBinding, viewerRoleId: "owner", confirmed: true, paths,
      }) },
    );
    assert.equal((await rollback([])).status, 409);
    assert.equal((await rollback(receipt.paths)).status, 200);
    assert.equal(readFileSync(join(dir, "existing.txt"), "utf8"), "old content\n");
    assert.equal(existsSync(join(dir, "src", "added.ts")), false);

    assert.deepEqual((await reviewHistory()).files, snapshot.files);
    writeFileSync(join(dir, "existing.txt"), "after rollback\n");
    const afterRollback = await reviewHistory();
    assert.equal(afterRollback.files[0].diff, "");
    assert.match(afterRollback.files[0].unavailableReason, /快照缺失或校验失败/);
    writeFileSync(join(dir, "existing.txt"), "old content\n");

    // 2. Trigger a second build and discard it via HTTP (after checking origin guard)
    const res2 = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ author: "user", body: "再改一次", mode: "build" }),
    });
    assert.equal(res2.status, 201);
    const b2 = (await res2.json()) as { dispatch: { directBuildId: string } };
    await waitForActiveDirectBuilds();

    const badDiscardOrigin = await fetch(`${server.url}/api/direct-builds/${b2.dispatch.directBuildId}/discard`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": token, origin: "http://evil.example" },
      body: "{}",
    });
    assert.equal(badDiscardOrigin.status, 403);

    const discardRes = await fetch(`${server.url}/api/direct-builds/${b2.dispatch.directBuildId}/discard`, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(discardRes.status, 200);
    const discarded = (await discardRes.json()) as DirectBuildRecord;
    assert.equal(discarded.state, "discarded");

    // Applying a discarded build fails with conflict
    await assert.rejects(() => applyDirectBuild(store, b2.dispatch.directBuildId));
    await assert.rejects(() => discardDirectBuild(store, b2.dispatch.directBuildId));

    // 3. Stale running row recovery on open
    store.db
      .prepare(
        "INSERT INTO direct_builds (id, project_id, conversation_id, message_id, role_id, candidate_id, task_id, round_id, state, created_at, updated_at) " +
          "VALUES ('stale-build-1', ?, ?, 'm1', 'impl', 'c1', 't1', 'r1', 'running', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
      .run(store.projectId, DEFAULT_CONVERSATION_ID);
    recoverInterruptedDirectBuilds(store);
    const staleRow = store.db
      .prepare("SELECT state, error_message FROM direct_builds WHERE id = 'stale-build-1'")
      .get() as { state: string; error_message: string | null };
    assert.equal(staleRow.state, "failed");
    assert.ok(staleRow.error_message);
  } finally {
    await waitForActiveDirectBuilds();
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("persistTurnAssistantMessage preserves non-default conversationId (explicit and auto-resolved)", async () => {
  const dir = createTempTestDir("direct-build-conv-");
  const store = WorkspaceStore.initialize(dir, "ConvPreserve", [
    { id: "disc", name: "讨论成员", kind: "discussion", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
  ]);

  try {
    const conv2 = store.createConversation({ title: "第二个对话", mode: "plan" });
    const providerStore = new ProviderStore(store);

    // 1. Explicit conversationId
    const explicitMsg = providerStore.persistTurnAssistantMessage({
      roleId: "disc",
      author: "讨论成员",
      body: "显式指定会话的回复",
      conversationId: conv2.id,
      sessionId: "sess-explicit",
      turnId: "turn-1",
      itemId: "item-1",
      attempt: 1,
    });
    assert.equal(explicitMsg.conversationId, conv2.id);

    // 2. Auto-resolved from agent_requests.conversation_id via agent_attempts (when conversationId is omitted!)
    const scope = await ensureProjectDiscussionScope(store);
    const { request: agentReq } = await providerStore.createAgentRequest({
      requestId: "req-auto-conv",
      taskId: scope.taskId,
      roundId: scope.roundId,
      roleId: "disc",
      candidateId: scope.candidateId,
      sessionId: null,
      conversationId: conv2.id,
      prompt: "hello from conv2",
      backend: CODEX_BACKEND_ID,
      model: "gpt-5.3-codex",
      purpose: "planning",
      visibility: ["disc"],
    });
    const session = providerStore.createSession({
      roleId: "disc",
      taskId: scope.taskId,
      roundId: scope.roundId,
      candidateId: scope.candidateId,
      backend: CODEX_BACKEND_ID,
      backendVersion: "1",
      threadId: "thread-conv2",
      model: "gpt-5.3-codex",
      purpose: "planning",
      visibility: ["disc"],
      effectivePolicy: agentReq.effectivePolicy,
    });
    providerStore.recordAttemptStart({
      jobId: "job-conv2",
      runId: "run-conv2",
      attempt: 1,
      agentRequestId: agentReq.id,
      sessionId: session.id,
      threadId: session.threadId,
      mode: "start",
    });

    const autoMsg = providerStore.persistTurnAssistantMessage({
      roleId: "disc",
      author: "讨论成员",
      body: "自动解析会话的回复",
      sessionId: session.id,
      turnId: "turn-2",
      itemId: "item-2",
      attempt: 1,
    });
    assert.equal(autoMsg.conversationId, conv2.id);

    // Confirm neither reply leaked into DEFAULT_CONVERSATION_ID
    const defaultMsgs = store.listMessages(undefined, DEFAULT_CONVERSATION_ID);
    assert.equal(defaultMsgs.some((m) => m.id === explicitMsg.id || m.id === autoMsg.id), false);
    const conv2Msgs = store.listMessages(undefined, conv2.id);
    assert.equal(conv2Msgs.some((m) => m.id === explicitMsg.id), true);
    assert.equal(conv2Msgs.some((m) => m.id === autoMsg.id), true);
  } finally {
    store.close();
    cleanup(dir);
  }
});

test("POST /api/messages with autoDispatch: true auto-targets a configured role in Plan mode, while omitting autoDispatch preserves legacy behavior; Model API does not fail with MISSING_CANDIDATE", async () => {
  const dir = createTempTestDir("direct-build-autodispatch-");
  const store = WorkspaceStore.initialize(dir, "AutoDispatchPlan", [
    { id: "impl", name: "代码实施", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "rev", name: "代码评审", kind: "review", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "disc", name: "产品讨论", kind: "discussion", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "z-api-role", name: "OpenAI 助手", kind: "discussion", backend: OPENAI_API_BACKEND_ID, model: "gpt-5-mini-2025-08-07" },
  ]);
  new CollaborationStore(store).setConfig({
    requestId: "cfg-autodispatch",
    expectedRevision: 0,
    implementationRoleId: "impl",
    reviewRoleId: "rev",
    discussionRoleId: "disc",
  });
  const token = "tok-autodispatch";
  const host: WorkspaceHost = {
    store,
    codexConfig: codexCfg("ready"),
    autoDiscoverEnabled: false,
  };
  const server = await startServer(host, { token });
  const headers = {
    "content-type": "application/json",
    "x-pa-token": token,
    origin: server.url,
  };

  try {
    // 1. Legacy API call (no autoDispatch, no @mentions) -> no dispatch object
    const legacyRes = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ author: "user", body: "普通留存消息" }),
    });
    assert.equal(legacyRes.status, 201);
    const legacyBody = (await legacyRes.json()) as { id: string; dispatch?: unknown };
    assert.equal(legacyBody.dispatch, undefined);

    // 2. Plan mode with autoDispatch: true and no @mentions -> auto-targets first configured discussion role ('disc')
    const autoRes = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        author: "user",
        body: "帮我聊聊设计方案",
        mode: "plan",
        autoDispatch: true,
      }),
    });
    assert.equal(autoRes.status, 201);
    const autoBody = (await autoRes.json()) as {
      id: string;
      dispatch?: { status: string; targets?: Array<{ roleId: string }>; discussionId?: string };
    };
    assert.equal(autoBody.dispatch?.status, "dispatched", `unexpected dispatch: ${JSON.stringify(autoBody.dispatch)}`);
    assert.equal(autoBody.dispatch?.targets?.[0]?.roleId, "disc");
    assert.ok(autoBody.dispatch?.discussionId);

    // 3. Blocker B: @mentioning an OpenAI API role without any pre-existing development candidate
    //    must NOT fail with MISSING_CANDIDATE (it falls back to discussion scope; without API key it reports BACKEND_UNAVAILABLE instead)
    const apiRes = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        author: "user",
        body: "@z-api-role 你好",
        mentions: ["z-api-role"],
      }),
    });
    assert.equal(apiRes.status, 201);
    const apiBody = (await apiRes.json()) as { dispatch?: { status: string; code?: string } };
    assert.notEqual(apiBody.dispatch?.code, "MISSING_CANDIDATE");
    assert.equal(apiBody.dispatch?.code, "BACKEND_UNAVAILABLE");
  } finally {
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("long project turns keep the full current instruction, skip acknowledged echoes and restore bounded snapshots", async () => {
  const { createBackup } = await import("../../packages/memory/workspace-backup.ts");
  const { restoreBackup } = await import("../../packages/memory/workspace-restore.ts");
  const dir = createTempTestDir("chat-budget-");
  const root = join(dir, "source");
  const backups = join(dir, "backups");
  mkdirSync(root);
  mkdirSync(backups);
  writeFileSync(join(root, "x.ts"), "0");
  const store = WorkspaceStore.initialize(root, "Context", [
    { id: "impl", name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "rev", name: "Rev", kind: "review" },
  ]);
  const token = "context-budget-test";
  const host: WorkspaceHost = { store, codexConfig: codexCfg(), autoDiscoverEnabled: false };
  const server = await startServer(host, { token });
  const collab = new CollaborationStore(store);
  collab.setConfig({ requestId: "cfg-chat", expectedRevision: 0, implementationRoleId: "impl", reviewRoleId: "rev" });
  const send = async (body: string, mode = "plan", conversationId = "default", audience?: string[]) => {
    const response = await fetch(server.url + "/api/messages", {
      method: "POST", headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" },
      body: JSON.stringify({ body, author: "user", mentions: ["impl"], mode, conversationId, audience }),
    });
    assert.equal(response.status, 201);
    const { dispatch } = await response.json();
    if (dispatch.status === "blocked") {
      assert.equal(dispatch.code, "PROMPT_TOO_LONG");
      assert.match(dispatch.reason, /过长/);
      assert.doesNotMatch(dispatch.reason, /PRIVATE/);
      return null;
    }
    assert.equal(dispatch.status, "dispatched");
    if (mode === "build") {
      await waitForActiveDirectBuilds();
      return String(store.db.prepare("SELECT prompt FROM agent_requests WHERE purpose='execute' ORDER BY rowid DESC").get()?.prompt);
    }
    const disc = await waitFor(async () => collab.getDiscussion(dispatch.discussionId),
      d => ["completed", "failed", "blocked"].includes(d.state), 30_000);
    assert.equal(disc.state, "completed", disc.blockedReason ?? "project turn failed");
    const req = store.db.prepare("SELECT prompt FROM agent_requests WHERE id = ?").get(disc.steps![0].agentRequestId!);
    const prompt = String(req?.prompt);
    assert.ok(Buffer.byteLength(prompt) <= 65_536);
    assert.equal(prompt.split(body).length, 2);
    return prompt;
  };
  try {
    const put = (body: string, audience?: string[]) => store.sendMessage({ author: "owner", body, audience });
    put("OLD_UNRELATED" + "甲".repeat(8000));
    put("RECENT_CONSTRAINT");
    put("PRIVATE_NOTE", ["rev"]);
    const initial = await send("TARGET_EXACT" + "乙🙂".repeat(2800) + "FINAL_REQUIREMENT");
    assert.match(initial!, /RECENT_CONSTRAINT/);
    assert.doesNotMatch(initial!, /OLD_UNRELATED|PRIVATE_NOTE/);
    put("NEW_BACKGROUND");
    const next = await send("follow up 1");
    assert.match(next!, /NEW_BACKGROUND/);
    assert.doesNotMatch(next!, /TARGET_EXACT|OLD_UNRELATED|FINAL_REQUIREMENT|PRIVATE_NOTE/);
    const third = await send("follow up 2");
    assert.ok(Buffer.byteLength(third!) < 1024);
    assert.doesNotMatch(third!, /TARGET_EXACT|follow up 1|NEW_BACKGROUND|OLD_UNRELATED/);
    const huge = "EXTRA_LONG" + "中🙂".repeat(9300) + "KEEP_TAIL";
    await send(huge);
    const snapshot = store.db.prepare("SELECT bytes, truncated, text FROM context_snapshots ORDER BY rowid DESC LIMIT 1").get()!;
    assert.equal(snapshot.truncated, 1);
    assert.equal(snapshot.bytes, Buffer.byteLength(String(snapshot.text)));
    assert.ok(Number(snapshot.bytes) <= 49_152 && !String(snapshot.text).includes("�"));
    const delivery = store.db.prepare("SELECT mode, context_text, sources_json FROM context_deliveries ORDER BY rowid DESC LIMIT 1").get()!;
    assert.equal(delivery.mode, "delta");
    assert.equal(JSON.parse(String(delivery.sources_json))[0].complete, true);
    assert.ok(String(delivery.context_text).includes(huge));
    const buildId = store.createConversation({ title: "build" }).id;
    for (let i = 0; i < 12; i++) store.sendMessage({ author: "owner", conversationId: buildId,
      body: "outline-" + i + "甲".repeat(1189) + "🙂尾" });
    const request = "BEGIN_GOAL" + "中文🙂".repeat(3500) + "DO_NOT_CHANGE";
    const prompt = await send(request, "build", buildId);
    assert.ok(prompt!.includes(request));
    assert.match(prompt!, /outline-11/);
    assert.doesNotMatch(prompt!, /outline-0|�/);
    assert.match(prompt!, /改动要点。$/);
    assert.ok(Buffer.byteLength(prompt!) <= 65_536);
    const count = () => store.db.prepare("SELECT count(*) n FROM agent_requests").get()!.n;
    const previous = count();
    for (const part of ["x", "中🙂"]) {
      const exact = (limit: number) => {
        const base = "PRIVATE" + part.repeat(Math.floor((limit - 7) / Buffer.byteLength(part)));
        return base + "x".repeat(limit - Buffer.byteLength(base));
      };
      assert.equal(await send(exact(65_537)), null);
      assert.equal(await send(exact(directHistoryBudget("", false) + 1), "build", buildId), null);
    }
    assert.equal(count(), previous);
    const ready = store.db.prepare("SELECT id,ready_digest FROM direct_builds WHERE state='ready'").get();
    assert.match(String(ready?.ready_digest), /^[a-f0-9]{64}$/);
    const backup = await createBackup(store, {
      projectId: store.projectId, operationId: "chat-bk", destinationRoot: backups, includeProjectPaths: ["x.ts"],
    });
    const targetRoot = join(dir, "restored");
    restoreBackup({ operationId: "chat-restore", backupPath: backup.backupPath, expectedProjectId: store.projectId,
      expectedManifestHash: backup.manifestHash, targetRoot });
    const restored = WorkspaceStore.open(targetRoot);
    try {
      assert.equal(restored.workspaceMode, "restored-read-only");
      assert.deepEqual(restored.db.prepare("SELECT id,ready_digest FROM direct_builds WHERE state='ready'").get(), ready);
      assert.deepEqual(restored.db.prepare("SELECT bytes, truncated, text FROM context_snapshots ORDER BY rowid DESC LIMIT 1").get(), snapshot);
    } finally { restored.close(); }
  } finally {
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("project chat rebuilds after a transferred private title changes visibility", async () => {
  const { chatHistory } = await import("../../packages/graph/conversation-links.ts");
  const { buildOrReuseContextSnapshot, prepareContextDelivery } = await import("../../packages/memory/context.ts");
  const { sha256Hex } = await import("../../packages/collaboration/contracts.ts");
  const dir = createTempTestDir("chat-visibility-");
  const store = WorkspaceStore.initialize(dir, "Context", [
    { id: "impl", name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "rev", name: "Rev", kind: "review" },
  ]);
  const token = "context-visibility-test";
  const server = await startServer({ store, codexConfig: codexCfg(), autoDiscoverEnabled: false }, { token });
  const collab = new CollaborationStore(store);
  collab.setConfig({ requestId: "cfg-chat", expectedRevision: 0, implementationRoleId: "impl", reviewRoleId: "rev" });
  try {
    const source = store.createConversation({ title: "新对话" }).id;
    const hidden = store.sendMessage({ author: "owner", conversationId: source, body: "PRIVATE_TITLE", audience: ["impl"] });
    const visible = store.sendMessage({ author: "owner", conversationId: source, body: "PUBLIC_CONTENT" });
    const first = store.handoffConversation({ fromConversationId: source, content: visible.body, sourceMessageIds: [visible.id] });
    const nested = store.handoffConversation({ fromConversationId: first.targetConversation.id,
      content: first.message.body, sourceMessageIds: [first.message.id] });
    const conversationId = nested.targetConversation.id;
    const turn = async (body: string) => {
      const response = await fetch(server.url + "/api/messages", {
        method: "POST", headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" },
        body: JSON.stringify({ body, author: "user", mentions: ["impl"], conversationId }),
      });
      const { dispatch } = await response.json();
      const disc = await waitFor(async () => collab.getDiscussion(dispatch.discussionId),
        d => ["completed", "failed", "blocked"].includes(d.state), 30_000);
      assert.equal(disc.state, "completed");
      const step = disc.steps![0];
      const prompt = String(store.db.prepare("SELECT prompt FROM agent_requests WHERE id = ?").get(step.agentRequestId!)?.prompt);
      return { disc, step, prompt };
    };
    const before = await turn("first question");
    assert.match(before.prompt, /PRIVATE_TITLE/);
    const { taskId, roundId, candidateId } = before.disc;
    const input = { taskId, roundId, roleId: "impl", sourceIds: [nested.message.id], targetVisibility: ["impl", "rev"] };
    const mixed = buildOrReuseContextSnapshot(store, input);
    assert.doesNotMatch(mixed.text, /PRIVATE_TITLE/);
    assert.match(mixed.text, /PUBLIC_CONTENT/);
    const projected = store.listMessages("rev", conversationId)[0];
    assert.equal(mixed.sources[0].hash, sha256Hex(projected.body));
    const delivery = prepareContextDelivery(store, { ...input, purpose: "planning", candidateId,
      sessionId: null, requestId: "mixed-visibility" });
    assert.equal(delivery.sources[0].hash, mixed.sources[0].hash);
    assert.doesNotMatch(delivery.contextText, /PRIVATE_TITLE/);
    // A transfer stays public even if the original automatic title is withdrawn.
    store.db.prepare("UPDATE messages SET audience = 'rev' WHERE id = ?").run(hidden.id);
    const after = await turn("second question");
    assert.notEqual(before.step.sessionId, after.step.sessionId);
    assert.doesNotMatch(after.prompt, /PRIVATE_TITLE/);
    assert.match(after.prompt, /PUBLIC_CONTENT/);
    assert.match(after.prompt, /first question/);
    const trigger = store.sendMessage({ author: "owner", conversationId, body: "next" });
    const history = chatHistory(store, trigger, ["impl"]);
    assert.ok(!history.some(m => m.id === before.step.resultMessageId));
    assert.ok(history.some(m => m.id === after.step.resultMessageId));
    assert.doesNotMatch(JSON.stringify(history), /PRIVATE_TITLE/);
  } finally {
    await server.close();
    store.close();
    cleanup(dir);
  }
});

async function planFromQuestion(store: WorkspaceStore, collab: CollaborationStore, sourceMessageId: string,
  title: string, visibility: string[] = [], taskId = store.createDraftTask(title).id) {
  const { createCandidate } = await import("../../packages/workspace/candidates.ts");
  const { createHash } = await import("node:crypto");
  const round = store.createDraftRound(taskId, title);
  const candidate = await createCandidate(store, { taskId, roundId: round.id, projectId: store.projectId,
    inputs: ["x.ts"], exclusions: [], operationId: round.id });
  await collab.createPlan({ taskId, roundId: round.id, candidateId: candidate.candidateId,
    sourceMessageId, requestId: "plan-" + round.id, title, body: "NOT_A_CHAT_MESSAGE", visibility,
    paths: [{path: "x.ts", operation: "modify"}],
    inputs: [{path: "x.ts", hash: createHash("sha256").update("0").digest("hex")}],
    acceptance: [{id: "A1", assertion: "ok"}] });
  return taskId;
}

test("selected work task isolates build and discussion histories, replies and native sessions", async () => {
  const { buildProjection } = await import("../../packages/graph/projection.ts");
  const dir = createTempTestDir("chat-work-task-");
  writeFileSync(join(dir, "x.ts"), "0");
  const store = WorkspaceStore.initialize(dir, "Context", [
    { id: "impl", name: "Impl", kind: "implementation", backend: CODEX_BACKEND_ID, model: "gpt-5.3-codex" },
    { id: "rev", name: "Rev", kind: "review" },
  ]);
  const token = "task-test";
  const trace = join(dir, ".personal-agent", "rpc-trace.jsonl");
  const config = codexCfg("ready");
  config.appServerArgs.push(trace);
  const host: WorkspaceHost = { store, codexConfig: config, autoDiscoverEnabled: false };
  const server = await startServer(host, { token });
  const send = async (body: string, workTaskId?: string, mode = "plan", conversationId = "default") => {
    const res = await fetch(server.url + "/api/messages", {
      method: "POST", headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" },
      body: JSON.stringify({ body, author: "user", mentions: ["impl"], workTaskId, mode, conversationId }),
    });
    const result = await res.json() as {id: string; dispatch?: { status: string; discussionId?: string }};
    assert.equal(res.status, 201, JSON.stringify(result));
    assert.equal(result.dispatch?.status, "dispatched", JSON.stringify(result));
    if (mode === "build") {
      await waitForActiveDirectBuilds();
      return String(store.db.prepare("SELECT prompt FROM agent_requests WHERE purpose='execute'").get()?.prompt);
    }
    const discussion = await waitFor(async () => collab.getDiscussion(result.dispatch!.discussionId!),
      d => d.state === "completed" || d.state === "failed", 20_000);
    assert.equal(discussion.state, "completed", JSON.stringify(discussion));
    const step = discussion.steps![0];
    if (workTaskId) assert.equal(buildProjection(store).messageBindings[step.resultMessageId!]?.taskId, workTaskId);
    return String(store.db.prepare("SELECT prompt FROM agent_requests WHERE id = ?").get(step.agentRequestId!)?.prompt);
  };
  const collab = new CollaborationStore(store);
  collab.setConfig({requestId: "cfg-task", expectedRevision: 0, implementationRoleId: "impl", reviewRoleId: "rev"});
  const tasks: string[] = [];
  try {
    for (const name of ["ALPHA", "BRAVO", "PRIVATE"]) {
      const source = store.sendMessage({ author: "owner", body: name + "_SOURCE" });
      tasks.push(await planFromQuestion(store, collab, source.id, "Task " + name, name === "PRIVATE" ? ["rev"] : []));
    }
    const [alpha, bravo, restricted] = tasks;
    const other = store.createConversation({ title: "Other" });
    assert.throws(() => store.sendMessage({ author: "owner", body: "bad", conversationId: other.id,
      workTaskId: alpha }), {code: "invalid_input"});
    const privateMsg = store.sendMessage({ author: "owner", body: "private", workTaskId: restricted });
    assert.equal(store.isMessageVisible(privateMsg.id, "impl"), false);
    store.sendMessage({ author: "owner", body: "SECRET", workTaskId: alpha, audience: ["rev"] });
    store.sendMessage({ author: "owner", body: "GENERAL" });
    store.sendMessage({ author: "owner", body: "BRAVO_ONLY", workTaskId: bravo });
    // Filter hidden rows before applying the twelve-message limit.
    for (let i = 0; i < 15; i++) {
      store.sendMessage({ author: "owner", body: "SECRET " + i, workTaskId: alpha, audience: ["rev"] });
    }
    const a = await send("ALPHA_INIT", alpha);
    assert.match(a, /当前工作任务标题.*"Task ALPHA"/);
    assert.match(a, /ALPHA_SOURCE/);
    assert.doesNotMatch(a, /GENERAL|SECRET|BRAVO|PRIVATE/);
    const b = await send("BRAVO_NEXT", bravo);
    assert.match(b, /当前工作任务标题.*"Task BRAVO"/);
    assert.match(b, /BRAVO_ONLY/);
    assert.doesNotMatch(b, /GENERAL|SECRET|ALPHA|PRIVATE/);
    const plain = await send("ordinary");
    assert.match(plain, /GENERAL/);
    assert.doesNotMatch(plain, /ALPHA|BRAVO|PRIVATE|SECRET|当前工作任务标题/);
    const elsewhere = await send("elsewhere", undefined, "plan", other.id);
    assert.doesNotMatch(elsewhere, /GENERAL|ordinary|ALPHA|BRAVO/);
    assert.equal(store.db.prepare("SELECT COUNT(DISTINCT session_id) AS n FROM agent_attempts").get()?.n, 4);
    const back = await send("ALPHA_RETURN", alpha);
    assert.match(back, /当前工作任务标题.*"Task ALPHA"/);
    assert.doesNotMatch(back, /GENERAL|SECRET|BRAVO|ordinary|elsewhere|PRIVATE/);
    const sessions = store.db.prepare("SELECT session_id FROM agent_attempts ORDER BY rowid").all();
    assert.equal(sessions[4].session_id, sessions[0].session_id);
    const traceRows = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const names = traceRows.filter(x => x.method === "thread/name/set").map(x => x.params.name);
    assert.equal(names.length, 4);
    assert.ok(names[0].includes("ALPHA_INIT"));
    assert.equal(traceRows.filter(x => x.method === "thread/resume").length, 1);
    const build = await send("build", alpha, "build");
    assert.match(build, /当前工作任务标题.*"Task ALPHA"/);
    assert.match(build, /ALPHA_INIT/);
    assert.doesNotMatch(build, /GENERAL|SECRET|BRAVO|ordinary|PRIVATE/);
    // Converting an old ordinary question to a task attaches its official
    // response via the original step. Its ordinary native thread must retire.
    const pair = store.db.prepare(
      "SELECT m.id, s.result_message_id FROM messages m JOIN collaboration_discussions d ON d.trigger_message_id = m.id " +
      "JOIN collaboration_steps s ON s.discussion_id = d.id WHERE m.body = 'ordinary'",
    ).get()!;
    const taskId = await planFromQuestion(store, collab, String(pair.id), "From question");
    assert.equal(buildProjection(store).messageBindings[String(pair.result_message_id)]?.taskId, taskId);
    const { sameChatSession } = await import("../../packages/graph/conversation-links.ts");
    const next = store.sendMessage({ author: "owner", body: "next" });
    assert.equal(sameChatSession(store, String(sessions[2].session_id), next, ""), false);
  } finally {
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("API chat keeps a visible task title, but never borrows a shared answer or restricted plan", async () => {
  const { buildProjection, chatTaskHeading } = await import("../../packages/graph/projection.ts");
  const { chatHistory } = await import("../../packages/graph/conversation-links.ts");
  const dir = createTempTestDir("chat-task-api-");
  writeFileSync(join(dir, "x.ts"), "0");
  const store = WorkspaceStore.initialize(dir, "Context", [
    { id: "impl", name: "Impl", kind: "implementation" },
    { id: "rev", name: "Rev", kind: "review", backend: "deepseek-api", provider: "deepseek-official", model: "deepseek-flash" },
  ]);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false, deepSeekApiConfig: {
    apiKey: "synthetic", baseUrl: "http://127.0.0.1:1",
    fetchImpl: async () => Response.json({ choices: [{ message: { role: "assistant", content: "OLD_ANSWER" } }],
      usage: { prompt_tokens: 12, completion_tokens: 1 } }),
  } };
  const token = "chat-task-api";
  const server = await startServer(host, { token });
  const send = async (body: string, workTaskId?: string) => {
    const res = await fetch(server.url + "/api/messages", {
      method: "POST", headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" },
      body: JSON.stringify({ body, author: "user", mentions: ["rev"], workTaskId }),
    });
    const result = await res.json() as { id: string; dispatch: { jobIds: string[] } };
    assert.equal(res.status, 201, JSON.stringify(result));
    const job = result.dispatch.jobIds[0];
    await waitFor(async () => host.queue!.get(job)?.state, state => state === "succeeded");
    const row = store.db.prepare("SELECT r.prompt, a.result_message_id FROM agent_requests r JOIN agent_attempts a " +
      "ON a.agent_request_id = r.id WHERE a.job_id = ? AND a.state = 'succeeded'").get(job)!;
    return { id: result.id, prompt: String(row.prompt), answerId: String(row.result_message_id) };
  };
  try {
    const collab = new CollaborationStore(store);
    collab.setConfig({ requestId: "setup", expectedRevision: 0, implementationRoleId: "impl", reviewRoleId: "rev" });
    const first = await send("第18节 · 给阅读列表增加未读计数");
    const alpha = await planFromQuestion(store, collab, first.id, "未读计数");
    const history = (workTaskId?: string, role = "rev") => chatHistory(store,
      store.sendMessage({ author: "user", body: "next", workTaskId }), [role]).map(m => m.id);
    assert.ok(history(alpha).includes(first.answerId));
    assert.ok(!history().includes(first.answerId));
    assert.equal(buildProjection(store).messageBindings[first.answerId]?.taskId, alpha);
    const bravo = await planFromQuestion(store, collab, first.id, "Private task", ["impl"]);
    assert.deepEqual(buildProjection(store).ambiguousReplyIds, [first.answerId]);
    const limited = buildProjection(store, { viewerRoleId: "rev" });
    assert.equal(limited.messageBindings[first.answerId], undefined);
    assert.equal("ambiguousReplyIds" in limited, false);
    for (const ids of [history(), history(alpha), history(bravo, "impl")]) assert.ok(!ids.includes(first.answerId));
    const handoff = { fromConversationId: "default", content: "digest", sourceMessageIds: [first.answerId] };
    assert.throws(() => store.handoffConversation({ ...handoff, taskId: alpha }), { code: "invalid_input" });
    assert.throws(() => store.handoffConversation({ ...handoff, publicSelection: true }), { code: "forbidden" });
    for (let i = 0; i < 15; i++) store.sendMessage({ author: "user", body: "prior " + i, workTaskId: alpha });
    const turn = await send("which task?", alpha);
    assert.match(turn.prompt, /当前工作任务标题.*"未读计数"/);
    assert.doesNotMatch(turn.prompt, /第18节|OLD_ANSWER|Private task|NOT_A_CHAT_MESSAGE/);
    assert.equal(chatTaskHeading(store, turn.id, ["rev"], 8), "");
    const privateSource = store.sendMessage({ author: "user", body: "restricted", audience: ["impl"] });
    await planFromQuestion(store, collab, privateSource.id, "未读计数", ["impl"], alpha);
    assert.equal(chatTaskHeading(store, turn.id, ["rev"]), "");
    assert.equal(chatTaskHeading(store, turn.id, ["impl", "rev"]), "");
    assert.match(chatTaskHeading(store, turn.id, ["impl"]), /未读计数/);
    assert.doesNotMatch((await send("next task?", alpha)).prompt, /当前工作任务标题|restricted|NOT_A_CHAT_MESSAGE/);
  } finally {
    await server.close();
    store.close();
    cleanup(dir);
  }
});

test("DSH quick changes write validated files only to the candidate and reject a traversal batch", async () => {
  const dir = createTempTestDir("dsh-direct-");
  writeFileSync(join(dir, "input.txt"), "initial");
  const store = WorkspaceStore.initialize(dir, "DSH Direct", [
    { id: "impl", name: "开发", kind: "implementation", backend: "deepseek-harness",
      model: "deepseek-v4-flash", provider: "deepseek-official", effort: "low" },
  ]);
  writeFileSync(join(dir, "other.ts"), "UNRELATED_PRIVATE_SOURCE");
  const token = "tok-dsh-quick";
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false, dshConfig: {
    executable: process.execPath,
    dshArgs: [resolve("tests/product/fixtures/dsh-runtime.ts"), "direct-files", join(dir, ".personal-agent", "trace.jsonl")],
  }};
  const server = await startServer(host, { token });
  try {
    const headers = { "x-pa-token": token, "content-type": "application/json", origin: server.url };
    for (const safe of [true, false]) {
      const res = await fetch(`${server.url}/api/messages`, { method: "POST", headers,
        body: JSON.stringify({ author: "user", body: safe ? "edit input.txt" : "edit input.txt outside-probe", mode: "build" }) });
      const { dispatch } = await res.json() as { dispatch: { candidateId: string; directBuildId: string } };
      await waitForActiveDirectBuilds();
      const candidate = await getCandidate(store, dispatch.candidateId);
      const { sourcePath } = candidate;
      const build = store.db.prepare("SELECT state,error_message,ready_digest FROM direct_builds WHERE id = ?").get(dispatch.directBuildId);
      assert.equal(build?.state, safe ? "ready" : "failed", String(build?.error_message));
      assert.equal(candidate.operationId, directCandidateOperation(dispatch.directBuildId));
      if (safe) {
        assert.equal(build?.ready_digest, reviewDigest("direct", dispatch.directBuildId, candidate, scanCandidateDirectoryFiles(sourcePath)));
      } else assert.equal(build?.ready_digest, null);
      const req = store.db.prepare("SELECT prompt FROM agent_requests WHERE candidate_id = ?").get(dispatch.candidateId);
      assert.match(String(req?.prompt), /"content":"initial"/);
      assert.doesNotMatch(String(req?.prompt), /UNRELATED_PRIVATE_SOURCE/);
      assert.equal(readFileSync(join(sourcePath, "input.txt"), "utf8"), safe ? "changed" : "initial");
      if (safe) assert.equal(readFileSync(join(sourcePath, "new.txt"), "utf8"), "added");
      assert.equal(existsSync(resolve(sourcePath, "../outside.txt")), false);
      assert.equal(readFileSync(join(dir, "input.txt"), "utf8"), "initial");
      assert.equal(existsSync(join(dir, "new.txt")), false);
    }
  } finally {
    await waitForActiveDirectBuilds();
    await server.close();
    await host.dsh?.close();
    store.close();
    cleanup(dir);
  }
});
