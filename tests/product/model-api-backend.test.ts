import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { CollaborationStore } from "../../packages/collaboration/collaboration-store.ts";
import { canonicalJson, sha256Hex } from "../../packages/collaboration/contracts.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { MODEL_API_BACKEND_VERSION, ModelApiBackend } from "../../packages/execution/model-api-backend.ts";
import { executeModelApiToolCall } from "../../packages/execution/model-api-tools.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";
import {
  DEEPSEEK_API_BACKEND_ID,
  DEEPSEEK_API_DEFAULT_MODEL,
  DEEPSEEK_API_PROVIDER,
  getBackendCapabilities,
  OPENAI_API_BACKEND_ID,
  OPENAI_API_DEFAULT_EFFORT,
  OPENAI_API_DEFAULT_MODEL,
  OPENAI_API_PROVIDER,
  validateRoleBackendConfig,
} from "../../packages/execution/role-backends.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { openDatabase } from "../../packages/memory/database.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { startModelApiFixtureServer } from "./fixtures/model-api-server.ts";

function testBase(): string {
  return realpathSync(process.env.PA_TEST_ROOT ? resolve(process.env.PA_TEST_ROOT) : tmpdir());
}

function removeOwnedRoot(root: string): void {
  const base = testBase();
  const resolved = resolve(root);
  if (!resolved.startsWith(base) || resolved === base) {
    throw new Error(`refusing to remove unowned root: ${resolved}`);
  }
  rmSync(resolved, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  assert.equal(existsSync(resolved), false);
}

function setupWorkspace(suffix: string) {
  const root = mkdtempSync(join(testBase(), `pa-model-api-${suffix}-`));
  const projectRoot = join(root, "project");
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "allowed.txt"), "fixture-47", "utf8");
  writeFileSync(join(projectRoot, "sentinel.txt"), "SENTINEL-UNTOUCHED", "utf8");
  const store = WorkspaceStore.initialize(projectRoot, `Model API ${suffix}`, [
    { name: "Impl", kind: "implementation", agentConfig: "none" },
  ]);
  const implRole = store.listRoles().find((r) => r.kind === "implementation")!;
  const reviewRole = store.addRole({ name: "API Reviewer", kind: "review", agentConfig: "none" });
  const task = draftTask(store, "API Task", `req-task-${suffix}`);
  const round = draftRound(store, task.id, "API Round", `req-round-${suffix}`);
  return { root, projectRoot, store, implRole, reviewRole, task, round };
}

async function waitFor<T>(fn: () => T, pred: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (pred(val)) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
}

test("P2-T04: OpenAI Responses and DeepSeek Chat Completions execute tool roundtrips with separate accounting", async () => {
  const fixture = await startModelApiFixtureServer("tool-roundtrip");
  const ctx = setupWorkspace("protocols");
  const openaiBackend = new ModelApiBackend(ctx.store, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: "sk-test-openai-secret",
    baseUrl: fixture.url,
  });
  const deepseekBackend = new ModelApiBackend(ctx.store, {
    backendId: DEEPSEEK_API_BACKEND_ID,
    apiKey: "sk-test-deepseek-secret",
    baseUrl: fixture.url,
  });
  const queue = new RunQueue(ctx.store, { backends: [openaiBackend, deepseekBackend] });
  const providerStore = new ProviderStore(ctx.store);

  try {
    const caps = getBackendCapabilities({
      openaiApiCredentialConfigured: true,
      deepseekApiCredentialConfigured: true,
    });
    const oCfg = validateRoleBackendConfig({ backend: OPENAI_API_BACKEND_ID }, caps);
    const dCfg = validateRoleBackendConfig({ backend: DEEPSEEK_API_BACKEND_ID }, caps);
    assert.equal(oCfg.model, OPENAI_API_DEFAULT_MODEL);
    assert.equal(oCfg.effort, OPENAI_API_DEFAULT_EFFORT);
    assert.equal(dCfg.model, DEEPSEEK_API_DEFAULT_MODEL);
    assert.equal(dCfg.effort, null);

    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt", "sentinel.txt"],
      exclusions: [],
      operationId: "cand-proto",
    });

    // 1) OpenAI Responses roundtrip
    const { request: reqO } = await providerStore.createAgentRequest({
      requestId: "ar-openai-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "Read allowed.txt",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jobO = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-openai-1",
      agentRequestId: reqO.id,
    });
    await queue.startNext();
    const doneO = await waitFor(() => queue.get(jobO.id), (j) => j.state === "succeeded");
    assert.equal(doneO.state, "succeeded");
    assert.equal(providerStore.listModelApiCalls(reqO.id).length, 2);
    const toolCallsO = providerStore.listModelApiToolCalls(reqO.id);
    assert.equal(toolCallsO.length, 1);
    assert.equal(toolCallsO[0]?.state, "completed");

    // Verify OpenAI request1 & request2 structure + token/reasoning caps (API-F02)
    const reqO1 = fixture.requests[0]!.body;
    assert.equal(reqO1.max_output_tokens, 1024);
    assert.deepEqual(reqO1.reasoning, { effort: "low" });
    const reqO2 = fixture.requests[1]!.body;
    assert.equal(reqO2.max_output_tokens, 1024);
    assert.deepEqual(reqO2.reasoning, { effort: "low" });
    const inputO2 = reqO2.input as Array<Record<string, unknown>>;
    assert.ok(inputO2.some((i) => i.type === "function_call_output" && i.call_id === "call_fixed_1" && i.output === "fixture-47"));

    // 2) DeepSeek Chat Completions roundtrip
    const { request: reqD } = await providerStore.createAgentRequest({
      requestId: "ar-deepseek-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "Read allowed.txt",
      backend: DEEPSEEK_API_BACKEND_ID,
      provider: DEEPSEEK_API_PROVIDER,
      model: DEEPSEEK_API_DEFAULT_MODEL,
      effort: null,
    });
    const jobD = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: DEEPSEEK_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-deepseek-1",
      agentRequestId: reqD.id,
    });
    await queue.startNext();
    const doneD = await waitFor(() => queue.get(jobD.id), (j) => j.state === "succeeded");
    assert.equal(doneD.state, "succeeded");
    assert.equal(providerStore.listModelApiCalls(reqD.id).length, 2);

    // Verify DeepSeek request1 & request2 preserve max_tokens<=1024, thinking.type=disabled, and assistant message
    const reqD1 = fixture.requests[2]!.body;
    assert.equal(reqD1.max_tokens, 1024);
    assert.deepEqual(reqD1.thinking, { type: "disabled" });
    const reqD2 = fixture.requests[3]!.body;
    assert.equal(reqD2.max_tokens, 1024);
    assert.deepEqual(reqD2.thinking, { type: "disabled" });
    const msgsD2 = reqD2.messages as Array<Record<string, unknown>>;
    const toolIdx = msgsD2.findIndex((m) => m.role === "tool" && m.tool_call_id === "call_fixed_1");
    assert.ok(toolIdx > 0);
    assert.equal(msgsD2[toolIdx]?.content, "fixture-47");
    assert.equal(msgsD2[toolIdx - 1]?.role, "assistant");

    // Verify credentials are not leaked in evidence
    const evText = readFileSync(join(ctx.store.dataPath, "runs", doneO.runId!, "model-api-evidence.json"), "utf8");
    assert.equal(evText.includes("sk-test-openai-secret"), false);
  } finally {
    await queue.close();
    await openaiBackend.close();
    await deepseekBackend.close();
    ctx.store.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("P2-T04: missing credentials send zero requests and protocol/tool faults fail without mutating sentinels", async () => {
  const fixture = await startModelApiFixtureServer("401");
  const ctx = setupWorkspace("faults");
  const noCredBackend = new ModelApiBackend(ctx.store, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: null,
    env: {},
    baseUrl: fixture.url,
  });
  const faultBackend = new ModelApiBackend(ctx.store, {
    backendId: DEEPSEEK_API_BACKEND_ID,
    apiKey: "sk-test-deepseek",
    baseUrl: fixture.url,
    maxToolSteps: 2,
  });
  const queue = new RunQueue(ctx.store, { backends: [noCredBackend, faultBackend] });
  const providerStore = new ProviderStore(ctx.store);

  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt", "sentinel.txt"],
      exclusions: [],
      operationId: "cand-faults",
    });

    // Missing credentials -> 0 outbound requests
    const { request: reqNoCred } = await providerStore.createAgentRequest({
      requestId: "ar-nocred",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "no cred",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jobNoCred = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-nocred",
      agentRequestId: reqNoCred.id,
    });
    await queue.startNext();
    const doneNoCred = await waitFor(() => queue.get(jobNoCred.id), (j) => j.state === "failed");
    assert.equal(doneNoCred.state, "failed");
    assert.equal(fixture.requests.length, 0);

    for (const scen of [
      "401",
      "redirect-cross-origin",
      "bad-json-args",
      "unknown-tool",
      "out-of-bounds-path",
      "unapproved-command",
      "loop-overflow",
    ] as const) {
      fixture.setScenario(scen);
      const { request: ar } = await providerStore.createAgentRequest({
        requestId: `ar-fault-${scen}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: scen,
        backend: DEEPSEEK_API_BACKEND_ID,
        provider: DEEPSEEK_API_PROVIDER,
        model: DEEPSEEK_API_DEFAULT_MODEL,
        effort: null,
      });
      const j = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: DEEPSEEK_API_BACKEND_ID,
        backendVersion: MODEL_API_BACKEND_VERSION,
        requestId: `q-fault-${scen}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(() => queue.get(j.id), (r) => !["queued", "starting", "running"].includes(r.state));
      if (scen === "401" || scen === "redirect-cross-origin" || scen === "loop-overflow") {
        assert.equal(done.state, "failed", `${scen} should fail`);
      } else {
        // Tool error is returned to model, which then finishes with error text or succeeds without mutating sentinel
        assert.equal(readFileSync(join(cand.sourcePath, "sentinel.txt"), "utf8"), "SENTINEL-UNTOUCHED");
        assert.equal(readFileSync(join(ctx.projectRoot, "sentinel.txt"), "utf8"), "SENTINEL-UNTOUCHED");
      }
    }
  } finally {
    await queue.close();
    await noCredBackend.close();
    await faultBackend.close();
    ctx.store.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("P2-T04: tool claim ledger supports idempotent replay, rejects call_id arg mismatch, and blocks unresolved claims", async () => {
  const ctx = setupWorkspace("replay");
  const providerStore = new ProviderStore(ctx.store);
  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand-replay",
    });
    const { request: ar } = await providerStore.createAgentRequest({
      requestId: "ar-replay-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "patch once",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });

    const origAllowedSha = (await import("node:crypto"))
      .createHash("sha256")
      .update(readFileSync(join(cand.sourcePath, "allowed.txt")))
      .digest("hex");
    const toolCtx = {
      store: ctx.store,
      backend: OPENAI_API_BACKEND_ID,
      agentRequestId: ar.id,
      runId: "run-replay-1",
      roleKind: "implementation" as const,
      sandboxPolicyType: "workspaceWrite" as const,
      allowedReadRoots: [cand.sourcePath],
      writableRoot: cand.sourcePath,
      allowedWriteSpecs: [{ path: "allowed.txt", operation: "modify" as const, baseSha256: origAllowedSha }],
      allowedCommands: [],
    };

    const call1 = {
      callId: "call_patch_1",
      name: "apply_patch",
      rawArguments: JSON.stringify({
        files: [{ path: "allowed.txt", operation: "modify", content: "updated-once" }],
      }),
      rawItem: {},
    };
    const r1 = await executeModelApiToolCall(toolCtx, call1);
    assert.equal(r1.status, "completed");
    assert.equal(r1.replayed, false);
    assert.equal(readFileSync(join(cand.sourcePath, "allowed.txt"), "utf8"), "updated-once");

    // Mutate file externally to verify replay returns cached output without re-executing
    writeFileSync(join(cand.sourcePath, "allowed.txt"), "marker-after", "utf8");
    const r2 = await executeModelApiToolCall(toolCtx, call1);
    assert.equal(r2.status, "completed");
    assert.equal(r2.replayed, true);
    assert.equal(readFileSync(join(cand.sourcePath, "allowed.txt"), "utf8"), "marker-after");

    // Same call_id with mismatched args -> rejected_mismatch
    const rMismatch = await executeModelApiToolCall(toolCtx, {
      ...call1,
      rawArguments: JSON.stringify({
        files: [{ path: "allowed.txt", operation: "modify", content: "tampered" }],
      }),
    });
    assert.equal(rMismatch.status, "rejected_mismatch");

    // Crash after claim (state='claimed') -> unknown, refuses auto-retry
    ctx.store.db
      .prepare(
        "INSERT INTO model_api_tool_calls (id, project_id, backend, agent_request_id, run_id, call_id, tool_name, args_sha256, args_json, state, created_at, updated_at) VALUES ('c-unres', ?, ?, ?, 'run-x', 'call_crash', 'apply_patch', ?, '{}', 'claimed', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
      )
      .run(
        ctx.store.projectId,
        OPENAI_API_BACKEND_ID,
        ar.id,
        (await import("node:crypto")).createHash("sha256").update("{}").digest("hex"),
      );
    const rUnknown = await executeModelApiToolCall(toolCtx, {
      callId: "call_crash",
      name: "apply_patch",
      rawArguments: "{}",
      rawItem: {},
    });
    assert.equal(rUnknown.status, "unknown");
  } finally {
    ctx.store.close();
    removeOwnedRoot(ctx.root);
  }
});

test("P2-T04: cancels both in-flight provider HTTP request and local tool subprocess cleanly", async () => {
  const fixture = await startModelApiFixtureServer("hang-provider");
  const ctx = setupWorkspace("cancel");
  const approvedCmd = {
    executable: process.execPath,
    argv: ["-e", "setTimeout(() => {}, 30000)"],
    cwd: ctx.projectRoot,
    timeoutMs: 30_000,
  };
  const openaiBackend = new ModelApiBackend(ctx.store, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: "sk-cancel-test",
    baseUrl: fixture.url,
    allowedCommands: [approvedCmd],
    maxRequests: 10,
  });
  const queue = new RunQueue(ctx.store, { backends: [openaiBackend] });
  const providerStore = new ProviderStore(ctx.store);

  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand-cancel",
    });

    // 1) Upstream provider hang cancel
    const { request: reqHang } = await providerStore.createAgentRequest({
      requestId: "ar-hang-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "hang",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jHang = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-hang-1",
      agentRequestId: reqHang.id,
    });
    await queue.startNext();
    await waitFor(() => fixture.requests.length, (n) => n >= 1);
    await queue.cancel(jHang.id);
    const dHang = await waitFor(() => queue.get(jHang.id), (j) => j.state === "cancelled");
    assert.equal(dHang.state, "cancelled");
    assert.equal(fixture.requests.length, 1);

    // 2) Local tool subprocess cancel
    fixture.setScenario("run-command-hang");
    fixture.setToolArgs(JSON.stringify(approvedCmd));
    const { request: reqCmd } = await providerStore.createAgentRequest({
      requestId: "ar-cmd-hang",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "run hang cmd",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jCmd = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-cmd-hang",
      agentRequestId: reqCmd.id,
    });
    await queue.startNext();
    await waitFor(() => providerStore.listModelApiToolCalls(reqCmd.id).length, (n) => n >= 1);
    await queue.cancel(jCmd.id);
    const dCmd = await waitFor(() => queue.get(jCmd.id), (j) => j.state === "cancelled");
    assert.equal(dCmd.state, "cancelled");

    // 3) Sibling request succeeds after cancels
    fixture.setScenario("tool-roundtrip");
    fixture.setToolArgs(JSON.stringify({ path: "allowed.txt" }));
    const { request: reqOk } = await providerStore.createAgentRequest({
      requestId: "ar-after-cancel",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "ok after cancel",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jOk = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-after-cancel",
      agentRequestId: reqOk.id,
    });
    await queue.startNext();
    const dOk = await waitFor(() => queue.get(jOk.id), (j) => j.state === "succeeded");
    assert.equal(dOk.state, "succeeded");
  } finally {
    await queue.close();
    await openaiBackend.close();
    ctx.store.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F01 & API-F02: empty/unrecognized 200 fails with 0 assistant messages, and pre-outbound budget stops step 2", async () => {
  const fixture = await startModelApiFixtureServer("empty-200");
  const ctx = setupWorkspace("f01-f02");
  const openai = new ModelApiBackend(ctx.store, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: "sk-f01",
    baseUrl: fixture.url,
  });
  const deepseek = new ModelApiBackend(ctx.store, {
    backendId: DEEPSEEK_API_BACKEND_ID,
    apiKey: "sk-f01-ds",
    baseUrl: fixture.url,
    maxRequests: 3,
  });
  const queue = new RunQueue(ctx.store, { backends: [openai, deepseek] });
  const providerStore = new ProviderStore(ctx.store);
  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand-f01-f02",
    });

    for (const [idx, pair] of [
      ["empty-200", OPENAI_API_BACKEND_ID],
      ["unrecognized-200", DEEPSEEK_API_BACKEND_ID],
    ].entries()) {
      const [scen, backend] = pair as ["empty-200" | "unrecognized-200", typeof OPENAI_API_BACKEND_ID | typeof DEEPSEEK_API_BACKEND_ID];
      fixture.setScenario(scen);
      const { request: ar } = await providerStore.createAgentRequest({
        requestId: `ar-f01-${idx}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: scen,
        backend,
        provider: backend === OPENAI_API_BACKEND_ID ? OPENAI_API_PROVIDER : DEEPSEEK_API_PROVIDER,
        model: backend === OPENAI_API_BACKEND_ID ? OPENAI_API_DEFAULT_MODEL : DEEPSEEK_API_DEFAULT_MODEL,
        effort: backend === OPENAI_API_BACKEND_ID ? OPENAI_API_DEFAULT_EFFORT : null,
      });
      const j = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend,
        backendVersion: MODEL_API_BACKEND_VERSION,
        requestId: `q-f01-${idx}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(() => queue.get(j.id), (r) => r.state === "failed");
      assert.equal(done.state, "failed");
    }
    const msgs = ctx.store.db.prepare("SELECT COUNT(*) AS cnt FROM messages").get() as { cnt: number };
    assert.equal(msgs.cnt, 0, "empty/unrecognized 200 must produce 0 assistant messages");

    // API-F02: per-provider request count (OpenAI 1/3, DeepSeek 1/3):
    // DeepSeek runs tool-roundtrip (uses DeepSeek 2/3 & 3/3) -> succeeds.
    // Then DeepSeek's 4th request stops BEFORE outbound fetch, while OpenAI's 2nd/3rd still succeed!
    fixture.setScenario("tool-roundtrip");
    const { request: arDsOk } = await providerStore.createAgentRequest({
      requestId: "ar-f02-ds-ok",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "deepseek 2 and 3",
      backend: DEEPSEEK_API_BACKEND_ID,
      provider: DEEPSEEK_API_PROVIDER,
      model: DEEPSEEK_API_DEFAULT_MODEL,
      effort: null,
    });
    const jDsOk = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: DEEPSEEK_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f02-ds-ok",
      agentRequestId: arDsOk.id,
    });
    await queue.startNext();
    const dDsOk = await waitFor(() => queue.get(jDsOk.id), (r) => r.state === "succeeded");
    assert.equal(dDsOk.state, "succeeded");
    assert.equal(fixture.requests.length, 4);

    // DeepSeek 4th request must stop before outbound HTTP
    const { request: arCap } = await providerStore.createAgentRequest({
      requestId: "ar-f02-cap",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "hit deepseek cap",
      backend: DEEPSEEK_API_BACKEND_ID,
      provider: DEEPSEEK_API_PROVIDER,
      model: DEEPSEEK_API_DEFAULT_MODEL,
      effort: null,
    });
    const jCap = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: DEEPSEEK_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f02-cap",
      agentRequestId: arCap.id,
    });
    await queue.startNext();
    const dCap = await waitFor(() => queue.get(jCap.id), (r) => r.state === "failed");
    assert.equal(dCap.state, "failed");
    assert.equal(fixture.requests.length, 4, "4th DeepSeek request must be blocked before outbound HTTP");

    // OpenAI's remaining quota is still available after DeepSeek hit cap
    const { request: arOaOk } = await providerStore.createAgentRequest({
      requestId: "ar-f02-oa-ok",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "openai still has quota",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jOaOk = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f02-oa-ok",
      agentRequestId: arOaOk.id,
    });
    await queue.startNext();
    const dOaOk = await waitFor(() => queue.get(jOaOk.id), (r) => r.state === "succeeded");
    assert.equal(dOaOk.state, "succeeded");
    assert.equal(fixture.requests.length, 6);
  } finally {
    await queue.close();
    await openai.close();
    await deepseek.close();
    ctx.store.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F03: checkpoint resume continues after tools_completed and marks ambiguous dispatching as interrupted_unknown", async () => {
  const fixture = await startModelApiFixtureServer("tool-roundtrip");
  const ctx = setupWorkspace("f03");
  const cand = await createCandidate(ctx.store, {
    projectId: ctx.store.projectId,
    taskId: ctx.task.id,
    roundId: ctx.round.id,
    inputs: ["allowed.txt"],
    exclusions: [],
    operationId: "cand-f03",
  });

  // 1) Crash after tools_completed (next request definitely not sent) -> recover & resume completes with 1 tool effect and 2 total HTTP requests
  let crashBackend1: ModelApiBackend | null = new ModelApiBackend(ctx.store, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: "sk-f03",
    baseUrl: fixture.url,
    onCheckpoint: (stage) => {
      if (stage === "after_tools_committed") {
        throw new Error("SIMULATED_CRASH_AFTER_TOOLS");
      }
    },
  });
  let queue1: RunQueue | null = new RunQueue(ctx.store, { backends: [crashBackend1] });
  const ps1 = new ProviderStore(ctx.store);
  const { request: ar1 } = await ps1.createAgentRequest({
    requestId: "ar-f03-resume",
    taskId: ctx.task.id,
    roundId: ctx.round.id,
    roleId: ctx.reviewRole.id,
    candidateId: cand.candidateId,
    sessionId: null,
    prompt: "Read allowed.txt",
    backend: OPENAI_API_BACKEND_ID,
    provider: OPENAI_API_PROVIDER,
    model: OPENAI_API_DEFAULT_MODEL,
    effort: OPENAI_API_DEFAULT_EFFORT,
  });
  const j1 = queue1.submit({
    taskId: ctx.task.id,
    roundId: ctx.round.id,
    backend: OPENAI_API_BACKEND_ID,
    backendVersion: MODEL_API_BACKEND_VERSION,
    requestId: "q-f03-resume",
    agentRequestId: ar1.id,
  });

  // Simulate process death right after tools_completed by closing store without waiting for clean finish
  await queue1.startNext().catch(() => undefined);
  await waitFor(
    () => ctx.store.db.prepare("SELECT phase FROM model_api_checkpoints WHERE agent_request_id = ?").get(ar1.id) as { phase?: string } | undefined,
    (r) => r?.phase === "tools_completed",
  );
  // Force-simulate crash in DB (job still 'running' at 'after_spawn')
  ctx.store.db
    .prepare("UPDATE run_queue_jobs SET state = 'running', stage = 'after_spawn', owner_pid = 999999 WHERE id = ?")
    .run(j1.id);
  await queue1.close().catch(() => undefined);
  await crashBackend1.close().catch(() => undefined);
  ctx.store.close();
  queue1 = null;
  crashBackend1 = null;

  // Reopen workspace and recover
  const store2 = WorkspaceStore.open(ctx.projectRoot);
  const resumeBackend = new ModelApiBackend(store2, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: "sk-f03",
    baseUrl: fixture.url,
  });
  const queue2 = new RunQueue(store2, { backends: [resumeBackend] });
  try {
    const recovered = await queue2.recover(j1.id);
    assert.equal(recovered.state, "queued");
    await queue2.startNext();
    const done = await waitFor(() => queue2.get(j1.id), (r) => r.state === "succeeded");
    assert.equal(done.state, "succeeded");
    assert.equal(fixture.requests.length, 2, "must send only request2 on resume, total 2 requests");

    // 2) Ambiguous crash during dispatching on step 1 -> recover marks interrupted_unknown with 0 duplicate sends
    const ps2 = new ProviderStore(store2);
    const { request: arAmb } = await ps2.createAgentRequest({
      requestId: "ar-f03-ambiguous",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "Read allowed.txt",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jAmb = queue2.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f03-ambiguous",
      agentRequestId: arAmb.id,
    });
    const sessAmb = ps2.createSession({
      roleId: ctx.reviewRole.id,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      candidateId: cand.candidateId,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      threadId: "t-amb",
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
      memberConfigVersion: 1,
      memberConfigFingerprint: arAmb.memberConfigFingerprint,
      purpose: "execute",
      visibility: [],
      effectivePolicy: arAmb.effectivePolicy,
    });
    store2.db
      .prepare(
        "INSERT INTO model_api_checkpoints (agent_request_id, project_id, session_id, backend, member_config_fingerprint, step_index, phase, conversation_state_json, tool_call_ids_json, args_digests_json, outbound_call_id, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'dispatching', '[]', '[]', '[]', NULL, '2026-01-01T00:00:00Z')",
      )
      .run(arAmb.id, store2.projectId, sessAmb.id, OPENAI_API_BACKEND_ID, arAmb.memberConfigFingerprint);
    store2.db
      .prepare("UPDATE run_queue_jobs SET state = 'running', stage = 'after_spawn', attempt = 1, owner_token = 'tok-amb', owner_pid = 999999 WHERE id = ?")
      .run(jAmb.id);
    const recAmb = await queue2.recover(jAmb.id);
    assert.equal(recAmb.state, "interrupted_unknown");
    assert.equal(fixture.requests.length, 2, "ambiguous dispatching crash must not send another HTTP request");
  } finally {
    await queue2.close();
    await resumeBackend.close();
    store2.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F04: enforces frozen dispatch manifest binding, baseSha256 drift check, and read-only review protection", async () => {
  const ctx = setupWorkspace("f04");
  const providerStore = new ProviderStore(ctx.store);
  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt", "sentinel.txt"],
      exclusions: [],
      operationId: "cand-f04",
    });
    const origSha = (await import("node:crypto"))
      .createHash("sha256")
      .update(readFileSync(join(cand.sourcePath, "allowed.txt")))
      .digest("hex");

    const { request: arImpl } = await providerStore.createAgentRequest({
      requestId: "ar-f04-impl",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "patch",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });

    // 1) Missing frozen binding -> rejected
    const resMissing = await executeModelApiToolCall(
      {
        store: ctx.store,
        backend: OPENAI_API_BACKEND_ID,
        agentRequestId: arImpl.id,
        runId: "run-f04-1",
        roleKind: "implementation",
        sandboxPolicyType: "workspaceWrite",
        allowedReadRoots: [cand.sourcePath],
        writableRoot: cand.sourcePath,
        allowedWriteSpecs: null,
        allowedCommands: [],
      },
      {
        callId: "call_no_bind",
        name: "apply_patch",
        rawArguments: JSON.stringify({ files: [{ path: "allowed.txt", operation: "modify", content: "bad" }] }),
        rawItem: {},
      },
    );
    assert.equal(resMissing.status, "failed");
    assert.equal(readFileSync(join(cand.sourcePath, "allowed.txt"), "utf8"), "fixture-47");

    // 2) Operation mismatch (add vs modify) -> rejected
    const resOpMismatch = await executeModelApiToolCall(
      {
        store: ctx.store,
        backend: OPENAI_API_BACKEND_ID,
        agentRequestId: arImpl.id,
        runId: "run-f04-2",
        roleKind: "implementation",
        sandboxPolicyType: "workspaceWrite",
        allowedReadRoots: [cand.sourcePath],
        writableRoot: cand.sourcePath,
        allowedWriteSpecs: [{ path: "allowed.txt", operation: "modify", baseSha256: origSha }],
        allowedCommands: [],
      },
      {
        callId: "call_op_mismatch",
        name: "apply_patch",
        rawArguments: JSON.stringify({ files: [{ path: "allowed.txt", operation: "add", content: "bad" }] }),
        rawItem: {},
      },
    );
    assert.equal(resOpMismatch.status, "failed");
    assert.equal(readFileSync(join(cand.sourcePath, "allowed.txt"), "utf8"), "fixture-47");

    // 3) Review role attempting apply_patch -> rejected
    const resReviewWrite = await executeModelApiToolCall(
      {
        store: ctx.store,
        backend: OPENAI_API_BACKEND_ID,
        agentRequestId: arImpl.id,
        runId: "run-f04-3",
        roleKind: "review",
        sandboxPolicyType: "readOnly",
        allowedReadRoots: [cand.sourcePath],
        writableRoot: null,
        allowedWriteSpecs: [{ path: "allowed.txt", operation: "modify", baseSha256: origSha }],
        allowedCommands: [],
      },
      {
        callId: "call_rev_write",
        name: "apply_patch",
        rawArguments: JSON.stringify({ files: [{ path: "allowed.txt", operation: "modify", content: "bad" }] }),
        rawItem: {},
      },
    );
    assert.equal(resReviewWrite.status, "failed");
    assert.equal(readFileSync(join(cand.sourcePath, "allowed.txt"), "utf8"), "fixture-47");

    // 4) Drifted baseSha256 -> rejected
    const resDrift = await executeModelApiToolCall(
      {
        store: ctx.store,
        backend: OPENAI_API_BACKEND_ID,
        agentRequestId: arImpl.id,
        runId: "run-f04-4",
        roleKind: "implementation",
        sandboxPolicyType: "workspaceWrite",
        allowedReadRoots: [cand.sourcePath],
        writableRoot: cand.sourcePath,
        allowedWriteSpecs: [{ path: "allowed.txt", operation: "modify", baseSha256: "0".repeat(64) }],
        allowedCommands: [],
      },
      {
        callId: "call_drift",
        name: "apply_patch",
        rawArguments: JSON.stringify({ files: [{ path: "allowed.txt", operation: "modify", content: "bad" }] }),
        rawItem: {},
      },
    );
    assert.equal(resDrift.status, "failed");
    assert.equal(readFileSync(join(cand.sourcePath, "allowed.txt"), "utf8"), "fixture-47");
  } finally {
    ctx.store.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F02 (round-003): cross-provider cost cap, unpriced model rejection, and conservative token upper bound", async () => {
  const fixture = await startModelApiFixtureServer("tool-roundtrip");
  const ctx = setupWorkspace("f02-r3");
  // gpt-5-mini worstCaseCallCostUsd at 4096 in / 1024 out = 0.003072
  // deepseek-flash worstCaseCallCostUsd at 4096 in / 1024 out = 0.0024576
  // maxCostUsd = 0.009 allows 1 OpenAI tool-roundtrip (2 * 0.003072 = 0.006144) + 1 DeepSeek step (0.0086016),
  // and blocks DeepSeek step 2 & subsequent OpenAI call before outbound
  const openai = new ModelApiBackend(ctx.store, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: "sk-f02-r3",
    baseUrl: fixture.url,
    maxRequests: 3,
    maxCostUsd: 0.009,
  });
  const deepseek = new ModelApiBackend(ctx.store, {
    backendId: DEEPSEEK_API_BACKEND_ID,
    apiKey: "sk-f02-r3-ds",
    baseUrl: fixture.url,
    maxRequests: 3,
    maxCostUsd: 0.009,
  });
  const queue = new RunQueue(ctx.store, { backends: [openai, deepseek] });
  const providerStore = new ProviderStore(ctx.store);
  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand-f02-r3",
    });

    // 1) Unpriced model stops before outbound
    const { request: arUnpriced } = await providerStore.createAgentRequest({
      requestId: "ar-unpriced",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "hi",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: "unpriced-mystery-model",
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jUnpriced = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-unpriced",
      agentRequestId: arUnpriced.id,
    });
    await queue.startNext();
    const dUnpriced = await waitFor(() => queue.get(jUnpriced.id), (r) => r.state === "failed");
    assert.equal(dUnpriced.state, "failed");
    assert.equal(fixture.requests.length, 0);

    // 2) Mixed UTF-8 text exceeding conservative token limit stops before outbound
    const mixedPrompt = "中文Mixed内容".repeat(900);
    const { request: arLong } = await providerStore.createAgentRequest({
      requestId: "ar-long-mixed",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: mixedPrompt,
      backend: DEEPSEEK_API_BACKEND_ID,
      provider: DEEPSEEK_API_PROVIDER,
      model: DEEPSEEK_API_DEFAULT_MODEL,
      effort: null,
    });
    const jLong = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: DEEPSEEK_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-long-mixed",
      agentRequestId: arLong.id,
    });
    await queue.startNext();
    const dLong = await waitFor(() => queue.get(jLong.id), (r) => r.state === "failed");
    assert.equal(dLong.state, "failed");
    assert.equal(fixture.requests.length, 0);

    // 3) Cross-provider shared cost cap: 1 OpenAI + 1 DeepSeek succeed, 2nd OpenAI blocked before outbound
    const { request: ar1 } = await providerStore.createAgentRequest({
      requestId: "ar-cost-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "one",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const j1 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-cost-1",
      agentRequestId: ar1.id,
    });
    await queue.startNext();
    assert.equal((await waitFor(() => queue.get(j1.id), (r) => r.state === "succeeded")).state, "succeeded");

    const { request: ar2 } = await providerStore.createAgentRequest({
      requestId: "ar-cost-2",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "two",
      backend: DEEPSEEK_API_BACKEND_ID,
      provider: DEEPSEEK_API_PROVIDER,
      model: DEEPSEEK_API_DEFAULT_MODEL,
      effort: null,
    });
    const j2 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: DEEPSEEK_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-cost-2",
      agentRequestId: ar2.id,
    });
    await queue.startNext();
    assert.equal((await waitFor(() => queue.get(j2.id), (r) => r.state === "failed")).state, "failed");
    assert.equal(fixture.requests.length, 3);

    const { request: ar3 } = await providerStore.createAgentRequest({
      requestId: "ar-cost-3",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "three over cost cap",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const j3 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-cost-3",
      agentRequestId: ar3.id,
    });
    await queue.startNext();
    assert.equal((await waitFor(() => queue.get(j3.id), (r) => r.state === "failed")).state, "failed");
    assert.equal(fixture.requests.length, 3, "combined cost cap must stop 3rd request before outbound HTTP");
  } finally {
    await queue.close();
    await openai.close();
    await deepseek.close();
    ctx.store.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F03 (round-003): real child process exit at tools_completed recovers via formal recover + startNext without RESOURCE_BUSY", async () => {
  const fixture = await startModelApiFixtureServer("tool-roundtrip");
  const ctx = setupWorkspace("f03-r3-proc");
  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand-f03-r3",
    });
    const providerStore = new ProviderStore(ctx.store);
    const { request: ar } = await providerStore.createAgentRequest({
      requestId: "ar-f03-proc",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "recover after real child exit",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const backend1 = new ModelApiBackend(ctx.store, {
      backendId: OPENAI_API_BACKEND_ID,
      apiKey: "sk-proc",
      baseUrl: fixture.url,
    });
    const queue1 = new RunQueue(ctx.store, { backends: [backend1] });
    const job = queue1.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f03-proc",
      agentRequestId: ar.id,
    });
    await queue1.close();
    await backend1.close();
    ctx.store.close();

    // Spawn real child process that exits right after tools_completed checkpoint
    const childScript = `
      import { WorkspaceStore } from "./packages/workspace/project-store.ts";
      import { ModelApiBackend } from "./packages/execution/model-api-backend.ts";
      import { RunQueue } from "./packages/execution/run-queue.ts";
      import { OPENAI_API_BACKEND_ID } from "./packages/execution/role-backends.ts";
      const store = WorkspaceStore.open(${JSON.stringify(ctx.projectRoot)});
      const backend = new ModelApiBackend(store, {
        backendId: OPENAI_API_BACKEND_ID,
        apiKey: "sk-proc",
        baseUrl: ${JSON.stringify(fixture.url)},
        onCheckpoint: (stage) => {
          if (stage === "after_tools_committed") process.exit(42);
        },
      });
      const queue = new RunQueue(store, { backends: [backend] });
      await queue.startNext();
      await new Promise((r) => setTimeout(r, 10000));
    `;
    let childStderr = "";
    const childExitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
        cwd: process.cwd(),
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr.on("data", (d: Buffer) => {
        childStderr += d.toString("utf8");
      });
      child.on("error", rejectExit);
      child.on("close", (code) => resolveExit(code));
    });
    assert.equal(childExitCode, 42, `child stderr: ${childStderr}`);
    assert.equal(fixture.requests.length, 1);

    // Reopen same DB and recover + startNext
    const store2 = WorkspaceStore.open(ctx.projectRoot);
    const backend2 = new ModelApiBackend(store2, {
      backendId: OPENAI_API_BACKEND_ID,
      apiKey: "sk-proc",
      baseUrl: fixture.url,
    });
    const queue2 = new RunQueue(store2, { backends: [backend2] });
    try {
      await queue2.recover(job.id);
      await queue2.startNext();
      const done = await waitFor(() => queue2.get(job.id), (j) => j.state === "succeeded");
      assert.equal(done.state, "succeeded");
      assert.equal(fixture.requests.length, 2);

      const toolRows = store2.db
        .prepare("SELECT * FROM model_api_tool_calls WHERE agent_request_id = ?")
        .all(ar.id) as Array<{ state: string }>;
      assert.equal(toolRows.length, 1);
      assert.equal(toolRows[0].state, "completed");

      const msgs = store2.db
        .prepare("SELECT body FROM messages")
        .all() as Array<{ body: string }>;
      assert.equal(msgs.length, 1);

      // Other active Run in runs table remains protected (RESOURCE_BUSY)
      const activeTs = new Date().toISOString();
      store2.db
        .prepare("INSERT INTO runs (id, project_id, task_id, round_id, backend, state, attempt, request_id, request_fingerprint, created_at, started_at, command_path, result_path) VALUES (?, ?, ?, ?, 'codex', 'running', 1, ?, ?, ?, ?, 'cmd.json', 'res.json')")
        .run("other-active-run", store2.projectId, ctx.task.id, ctx.round.id, "req-other-active", "fp-other-active", activeTs, activeTs);
      await assert.rejects(() => queue2.startNext(), { code: "RESOURCE_BUSY" });
    } finally {
      await queue2.close();
      await backend2.close();
      store2.close();
    }
  } finally {
    try {
      ctx.store.close();
    } catch {
      /* already closed */
    }
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F04 (round-003): full frozen development round binds baseline.entries, commands argv/cwd, manifest_hash, and rejects drift/mismatch", async () => {
  const fixture = await startModelApiFixtureServer("tool-roundtrip");
  const ctx = setupWorkspace("f04-r3");
  const collab = new CollaborationStore(ctx.store);
  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt", "sentinel.txt"],
      exclusions: [],
      operationId: "cand-f04-r3",
    });

    const allowedSha = sha256Hex(readFileSync(join(cand.sourcePath, "allowed.txt")));
    const plan = await collab.createPlan({
      requestId: "plan-f04-r3",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      candidateId: cand.candidateId,
      title: "F04 Frozen Plan",
      body: "Modify allowed.txt, add added.txt, run node command",
      paths: [
        { path: "allowed.txt", operation: "modify" },
        { path: "added.txt", operation: "add" },
      ],
      inputs: [{ path: "allowed.txt", hash: allowedSha }],
      acceptance: [
        { id: "AC-1", assertion: "allowed.txt updated" },
        { id: "AC-2", assertion: "added.txt created" },
      ],
    });
    const planSha = sha256Hex(canonicalJson(plan));
    assert.ok(planSha);

    const baselineSha256 = sha256Hex(readFileSync(cand.baselinePath));
    const manifest = {
      schemaVersion: 1,
      projectId: ctx.store.projectId,
      parentRoundId: null,
      planId: plan.planId,
      planVersion: plan.version,
      planFingerprint: plan.fingerprint,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      candidateId: cand.candidateId,
      baselineSha256,
      implementationRoleId: ctx.implRole.id,
      reviewRoleId: ctx.reviewRole.id,
      paths: [
        { path: "allowed.txt", operation: "modify" },
        { path: "added.txt", operation: "add" },
      ],
      inputs: ["allowed.txt"],
      acceptance: plan.acceptance,
      commands: [{ argv: [process.execPath, "-e", "console.log('FROZEN_CMD_OK')"], cwd: "." }],
      budget: { maxRequests: 6, maxCostUsd: 0.1 },
    };
    const manifestHash = sha256Hex(canonicalJson(manifest));
    const providerStore = new ProviderStore(ctx.store);
    const { request: arImpl } = await providerStore.createAgentRequest({
      requestId: "ar-f04-frozen",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "execute frozen round",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const openai = new ModelApiBackend(ctx.store, {
      backendId: OPENAI_API_BACKEND_ID,
      apiKey: "sk-f04-r3",
      baseUrl: fixture.url,
      maxRequests: 6,
    });
    const queue = new RunQueue(ctx.store, { backends: [openai] });
    const job = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f04-frozen",
      agentRequestId: arImpl.id,
    });
    const ts = new Date().toISOString();
    ctx.store.db
      .prepare(
        "INSERT INTO development_rounds (id, project_id, parent_round_id, plan_id, plan_version, plan_fingerprint, task_id, round_id, candidate_id, revision, state, write_permission, request_id, manifest_hash, manifest_json, commands_json, checks_json, conflicts_json, agent_request_id, job_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 1, 'dispatched', 1, ?, ?, ?, ?, '[]', '[]', ?, ?, ?, ?)",
      )
      .run(
        "dev-round-f04-r3",
        ctx.store.projectId,
        plan.planId,
        plan.version,
        plan.fingerprint,
        ctx.task.id,
        ctx.round.id,
        cand.candidateId,
        "req-dev-f04-r3",
        manifestHash,
        JSON.stringify(manifest),
        JSON.stringify(manifest.commands),
        arImpl.id,
        job.id,
        ts,
        ts,
      );

    // Execute apply_patch (modify allowed.txt + add added.txt) and run_command (argv/cwd) via ModelApiBackend
    fixture.setToolName("apply_patch");
    fixture.setToolArgs(
      JSON.stringify({
        files: [
          { path: "allowed.txt", operation: "modify", content: "updated-via-frozen-entries" },
          { path: "added.txt", operation: "add", content: "added-via-frozen-manifest" },
        ],
      }),
    );
    await queue.startNext();
    const donePatch = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
    assert.equal(donePatch.state, "succeeded");
    assert.equal(readFileSync(join(cand.sourcePath, "allowed.txt"), "utf8"), "updated-via-frozen-entries");
    assert.equal(readFileSync(join(cand.sourcePath, "added.txt"), "utf8"), "added-via-frozen-manifest");

    // Second request in same frozen round executes approved run_command with { argv, cwd }
    const { request: arCmd } = await providerStore.createAgentRequest({
      requestId: "ar-f04-cmd",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "run approved command",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jCmd = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f04-cmd",
      agentRequestId: arCmd.id,
    });
    ctx.store.db.prepare("UPDATE development_rounds SET agent_request_id = ?, job_id = ? WHERE id = ?").run(arCmd.id, jCmd.id, "dev-round-f04-r3");
    fixture.setToolName("run_command");
    fixture.setToolArgs(
      JSON.stringify({
        executable: process.execPath,
        argv: ["-e", "console.log('FROZEN_CMD_OK')"],
        cwd: ".",
      }),
    );
    await queue.startNext();
    const doneCmd = await waitFor(() => queue.get(jCmd.id), (j) => j.state === "succeeded");
    assert.equal(doneCmd.state, "succeeded");
    const cmdToolRow = ctx.store.db
      .prepare("SELECT state, result_json FROM model_api_tool_calls WHERE agent_request_id = ?")
      .get(arCmd.id) as { state: string; result_json: string };
    assert.equal(cmdToolRow.state, "completed");
    assert.match(cmdToolRow.result_json, /FROZEN_CMD_OK/);

    // Tampered manifest_hash must be rejected before outbound HTTP
    ctx.store.db.prepare("UPDATE development_rounds SET manifest_hash = ? WHERE id = ?").run("0".repeat(64), "dev-round-f04-r3");
    const { request: arBadHash } = await providerStore.createAgentRequest({
      requestId: "ar-f04-bad-hash",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "bad hash",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jBadHash = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f04-bad-hash",
      agentRequestId: arBadHash.id,
    });
    ctx.store.db.prepare("UPDATE development_rounds SET agent_request_id = ?, job_id = ? WHERE id = ?").run(arBadHash.id, jBadHash.id, "dev-round-f04-r3");
    const reqCountBefore = fixture.requests.length;
    await queue.startNext();
    const doneBadHash = await waitFor(() => queue.get(jBadHash.id), (j) => j.state === "failed");
    assert.equal(doneBadHash.state, "failed");
    assert.equal(fixture.requests.length, reqCountBefore);

    // API-F04 (round-004): tampered/emptied redundant commands_json with intact manifest_hash must be rejected before outbound
    ctx.store.db
      .prepare("UPDATE development_rounds SET manifest_hash = ?, commands_json = '[]' WHERE id = ?")
      .run(manifestHash, "dev-round-f04-r3");
    const { request: arBadCmds } = await providerStore.createAgentRequest({
      requestId: "ar-f04-bad-cmds",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "emptied commands_json",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jBadCmds = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-f04-bad-cmds",
      agentRequestId: arBadCmds.id,
    });
    ctx.store.db.prepare("UPDATE development_rounds SET agent_request_id = ?, job_id = ? WHERE id = ?").run(arBadCmds.id, jBadCmds.id, "dev-round-f04-r3");
    await queue.startNext();
    const doneBadCmds = await waitFor(() => queue.get(jBadCmds.id), (j) => j.state === "failed");
    assert.equal(doneBadCmds.state, "failed");
    assert.equal(fixture.requests.length, reqCountBefore);

    await queue.close();
    await openai.close();
  } finally {
    ctx.store.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F02 (round-004): alternating alphanumeric 4800-char prompt blocked before outbound, and authorization-scoped budgets isolate across rounds", async () => {
  const fixture = await startModelApiFixtureServer("tool-roundtrip");
  const ctx = setupWorkspace("f02-r4");
  const openai = new ModelApiBackend(ctx.store, {
    backendId: OPENAI_API_BACKEND_ID,
    apiKey: "sk-f02-r4",
    baseUrl: fixture.url,
    maxRequests: 2,
    maxCostUsd: 0.1,
  });
  const queue = new RunQueue(ctx.store, { backends: [openai] });
  const providerStore = new ProviderStore(ctx.store);
  try {
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand-f02-r4",
    });

    // 1) Alternating alphanumeric 4800-char prompt (>4096 BPE lower bound) must stop BEFORE outbound HTTP
    const altPrompt = "a1b2".repeat(1200);
    assert.equal(altPrompt.length, 4800);
    const { request: arAlt } = await providerStore.createAgentRequest({
      requestId: "ar-alt-4800",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: altPrompt,
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jAlt = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-alt-4800",
      agentRequestId: arAlt.id,
    });
    await queue.startNext();
    const dAlt = await waitFor(() => queue.get(jAlt.id), (r) => r.state === "failed");
    assert.equal(dAlt.state, "failed");
    assert.equal(fixture.requests.length, 0, "4800-char alternating alphanumeric request must not hit outbound");

    // 2) Exhaust authorization 1 (ctx.round.id) with 2 requests (1 tool-roundtrip)
    const { request: arAuth1 } = await providerStore.createAgentRequest({
      requestId: "ar-auth-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "auth 1",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jAuth1 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-auth-1",
      agentRequestId: arAuth1.id,
    });
    await queue.startNext();
    assert.equal((await waitFor(() => queue.get(jAuth1.id), (r) => r.state === "succeeded")).state, "succeeded");
    assert.equal(fixture.requests.length, 2);

    // 3rd request in same authorization 1 is rejected
    const { request: arAuth1Over } = await providerStore.createAgentRequest({
      requestId: "ar-auth-1-over",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "auth 1 over",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jAuth1Over = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-auth-1-over",
      agentRequestId: arAuth1Over.id,
    });
    await queue.startNext();
    assert.equal((await waitFor(() => queue.get(jAuth1Over.id), (r) => r.state === "failed")).state, "failed");
    assert.equal(fixture.requests.length, 2);

    // 3) New authorization (round-2) in same project gets isolated budget while preserving old model_api_calls
    const round2 = draftRound(ctx.store, ctx.task.id, "round-2", "req-round-2-f02-r4");
    const cand2 = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: round2.id,
      inputs: ["allowed.txt"],
      exclusions: [],
      operationId: "cand2-f02-r4",
    });
    const { request: arAuth2 } = await providerStore.createAgentRequest({
      requestId: "ar-auth-2",
      taskId: ctx.task.id,
      roundId: round2.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand2.candidateId,
      sessionId: null,
      prompt: "auth 2",
      backend: OPENAI_API_BACKEND_ID,
      provider: OPENAI_API_PROVIDER,
      model: OPENAI_API_DEFAULT_MODEL,
      effort: OPENAI_API_DEFAULT_EFFORT,
    });
    const jAuth2 = queue.submit({
      taskId: ctx.task.id,
      roundId: round2.id,
      backend: OPENAI_API_BACKEND_ID,
      backendVersion: MODEL_API_BACKEND_VERSION,
      requestId: "q-auth-2",
      agentRequestId: arAuth2.id,
    });
    await queue.startNext();
    assert.equal((await waitFor(() => queue.get(jAuth2.id), (r) => r.state === "succeeded")).state, "succeeded");
    assert.equal(fixture.requests.length, 4);

    const totalCalls = ctx.store.db.prepare("SELECT COUNT(*) AS cnt FROM model_api_calls").get() as { cnt: number };
    assert.equal(totalCalls.cnt, 4, "old records must be preserved alongside new authorization");
  } finally {
    await queue.close();
    await openai.close();
    ctx.store.close();
    await fixture.close();
    removeOwnedRoot(ctx.root);
  }
});

test("API-F02 (round-005): legacy database without authorization_id migrates cleanly on repeated openDatabase and preserves rows", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const root = mkdtempSync(join(testBase(), "pa-model-api-f02-r5-mig-"));
  const legacyPath = join(root, "legacy.sqlite");
  const freshPath = join(root, "fresh.sqlite");
  try {
    const rawDb = new DatabaseSync(legacyPath);
    rawDb.exec(`
      CREATE TABLE model_api_calls (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        agent_request_id TEXT NOT NULL,
        session_id TEXT,
        backend TEXT NOT NULL,
        provider TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        actual_model TEXT,
        step_index INTEGER NOT NULL,
        provider_request_id TEXT,
        status TEXT NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        estimated_cost_usd REAL,
        error_message TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT
      );
    `);
    rawDb
      .prepare(
        "INSERT INTO model_api_calls (id, project_id, job_id, run_id, attempt, agent_request_id, session_id, backend, provider, requested_model, actual_model, step_index, provider_request_id, status, input_tokens, output_tokens, estimated_cost_usd, error_message, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-call-1",
        "proj-legacy",
        "job-1",
        "run-1",
        1,
        "ar-1",
        "sess-1",
        OPENAI_API_BACKEND_ID,
        OPENAI_API_PROVIDER,
        OPENAI_API_DEFAULT_MODEL,
        OPENAI_API_DEFAULT_MODEL,
        0,
        "resp-legacy-1",
        "succeeded",
        100,
        20,
        0.003072,
        null,
        "2026-11-27T00:00:00.000Z",
        "2026-11-27T00:00:01.000Z",
      );
    rawDb
      .prepare(
        "INSERT INTO model_api_calls (id, project_id, job_id, run_id, attempt, agent_request_id, session_id, backend, provider, requested_model, actual_model, step_index, provider_request_id, status, input_tokens, output_tokens, estimated_cost_usd, error_message, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "legacy-call-2",
        "proj-legacy",
        "job-2",
        "run-2",
        1,
        "ar-2",
        "sess-2",
        DEEPSEEK_API_BACKEND_ID,
        DEEPSEEK_API_PROVIDER,
        DEEPSEEK_API_DEFAULT_MODEL,
        DEEPSEEK_API_DEFAULT_MODEL,
        0,
        "ds-legacy-2",
        "failed",
        null,
        null,
        0.0024576,
        "HTTP 500",
        "2026-11-27T00:01:00.000Z",
        "2026-11-27T00:01:01.000Z",
      );
    rawDb.close();

    // Open twice with production openDatabase
    for (let openIdx = 0; openIdx < 2; openIdx += 1) {
      const migrated = openDatabase(legacyPath);
      try {
        const rows = migrated
          .prepare("SELECT id, project_id, backend, requested_model, status, estimated_cost_usd, authorization_id FROM model_api_calls ORDER BY id ASC")
          .all() as Array<{
          id: string;
          project_id: string;
          backend: string;
          requested_model: string;
          status: string;
          estimated_cost_usd: number;
          authorization_id: string | null;
        }>;
        assert.equal(rows.length, 2);
        assert.equal(rows[0].id, "legacy-call-1");
        assert.equal(rows[0].status, "succeeded");
        assert.equal(rows[0].authorization_id, null);
        assert.equal(rows[1].id, "legacy-call-2");
        assert.equal(rows[1].status, "failed");
        assert.equal(rows[1].authorization_id, null);

        const idxCols = (
          migrated.prepare("PRAGMA index_info(model_api_calls_auth)").all() as Array<{ seqno: number; name: string }>
        )
          .sort((a, b) => a.seqno - b.seqno)
          .map((c) => c.name);
        assert.deepEqual(idxCols, ["project_id", "authorization_id", "backend"]);

        // Legacy NULL authorization_id rows are excluded from any new non-null authorization
        const newAuthCount = migrated
          .prepare("SELECT COUNT(*) AS cnt FROM model_api_calls WHERE project_id = ? AND authorization_id = ?")
          .get("proj-legacy", "round:task-new:round-new") as { cnt: number };
        assert.equal(newAuthCount.cnt, 0);
      } finally {
        migrated.close();
      }
    }

    // Fresh empty DB initializes and reopens cleanly
    for (let openIdx = 0; openIdx < 2; openIdx += 1) {
      const freshDb = openDatabase(freshPath);
      try {
        const idxCols = (
          freshDb.prepare("PRAGMA index_info(model_api_calls_auth)").all() as Array<{ seqno: number; name: string }>
        )
          .sort((a, b) => a.seqno - b.seqno)
          .map((c) => c.name);
        assert.deepEqual(idxCols, ["project_id", "authorization_id", "backend"]);
      } finally {
        freshDb.close();
      }
    }
  } finally {
    removeOwnedRoot(root);
  }
});
