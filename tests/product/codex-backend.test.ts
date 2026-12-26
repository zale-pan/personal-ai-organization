import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createCodexBackend } from "../../packages/execution/codex-backend.ts";
import {
  buildApprovalRpcResult,
  CODEX_BACKEND_ID,
  CODEX_BACKEND_VERSION,
  extractStructuredFileChangeItems,
  extractTurnActualEfforts,
  isTrustedOfficialThreadRecordPath,
  JsonRpcLineParser,
  parseCodexRolloutTurnEffort,
  validateThreadPolicyResponse,
} from "../../packages/execution/codex-protocol.ts";
import { MAX_AGENT_PROMPT_UTF8_BYTES, ProviderStore } from "../../packages/execution/provider-store.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { acquireWriteLease, readWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { resolveTestRoot } from "./test-root.ts";

const FIXTURE = resolve("tests/product/fixtures/codex-app-server.ts");

function testBase(): string {
  return resolveTestRoot();
}

function setupWorkspace(suffix: string) {
  const root = mkdtempSync(join(testBase(), `pa-codex-be-${suffix}-`));
  const projectRoot = join(root, "project");
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "README.md"), "seed workspace\n", "utf8");
  const store = WorkspaceStore.initialize(projectRoot, `Codex Backend Test ${suffix}`, [
    { name: "Implementation", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
  ]);
  const reviewRole = store.addRole({ name: "Reviewer", kind: "review", agentConfig: CODEX_BACKEND_ID });
  const implRole = store.listRoles().find((r) => r.kind === "implementation")!;
  const task = draftTask(store, "Codex Task", `req-task-${suffix}`);
  const round = draftRound(store, task.id, "Round 1", `req-round-${suffix}`);
  return { root, projectRoot, store, implRole, reviewRole, task, round };
}

async function setupCandidate(store: WorkspaceStore, taskId: string, roundId: string, suffix: string, inputs = ["README.md"]) {
  return createCandidate(store, {
    projectId: store.projectId,
    taskId,
    roundId,
    inputs,
    exclusions: [],
    operationId: `cand-${suffix}`,
  });
}

function makeBackend(store: WorkspaceStore, scenario: string, traceFile?: string, extra?: Partial<{ requestTimeoutMs: number; turnTimeoutMs: number }>) {
  const args = [FIXTURE, scenario, ...(traceFile ? [traceFile] : [])];
  return createCodexBackend(store, {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model: "gpt-5.3-codex",
    appServerArgs: args,
    versionArgs: [FIXTURE, "--version", scenario],
    requestTimeoutMs: extra?.requestTimeoutMs ?? 5_000,
    turnTimeoutMs: extra?.turnTimeoutMs ?? 15_000,
  });
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (val: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const val = await fn();
    if (predicate(val)) return val;
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out; last value: ${JSON.stringify(val)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("JsonRpcLineParser splits chunks cleanly, handles CRLF/empty lines, and reports malformed JSON cleanly", () => {
  const parser = new JsonRpcLineParser();
  const part1 = parser.push('{"id":1,"result":');
  assert.equal(part1.length, 0);
  const part2 = parser.push('{"ok":true}}\r\n\n{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"tu1","status":"completed"}}}\n');
  assert.equal(part2.length, 2);
  assert.equal(part2[0].ok, true);
  if (part2[0].ok && part2[0].frame.kind === "response") {
    assert.equal(part2[0].frame.id, 1);
  } else {
    assert.fail("expected parsed RPC response frame");
  }

  const bad = parser.push("{not-json\n");
  assert.equal(bad.length, 1);
  assert.equal(bad[0].ok, false);
  if (!bad[0].ok) {
    assert.match(bad[0].reason, /malformed JSON/);
  }

  const implPolicy = {
    roleKind: "implementation" as const,
    sandbox: "workspace-write" as const,
    sandboxPolicyType: "workspaceWrite" as const,
    writableRoot: "D:\\work",
    approvalPolicy: "on-request" as const,
    approvalsReviewer: "user" as const,
    networkAccess: false as const,
  };
  assert.throws(
    () =>
      validateThreadPolicyResponse(
        {
          thread: { id: "t1", cwd: "D:\\work" },
          cwd: "D:\\work",
          model: "gpt-5.3-codex",
          approvalsReviewer: "user",
          approvalPolicy: "never",
          sandbox: { type: "workspaceWrite", networkAccess: false },
        },
        {
          cwd: "D:\\work",
          model: "gpt-5.3-codex",
          policy: implPolicy,
        },
      ),
    /unsafe approvalPolicy/,
  );
  assert.throws(
    () =>
      validateThreadPolicyResponse(
        {
          thread: { id: "t1", cwd: "D:\\work" },
          cwd: "D:\\work",
          model: "gpt-5.3-codex",
          approvalsReviewer: "user",
          approvalPolicy: "on-request",
          sandbox: { type: "dangerFullAccess" },
        },
        {
          cwd: "D:\\work",
          model: "gpt-5.3-codex",
          policy: implPolicy,
        },
      ),
    /unsafe sandbox/,
  );
  assert.throws(
    () =>
      validateThreadPolicyResponse(
        {
          thread: { id: "t1", cwd: "D:\\work" },
          cwd: "D:\\work",
          model: "other-model",
          approvalsReviewer: "user",
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite", networkAccess: false },
        },
        {
          cwd: "D:\\work",
          model: "gpt-5.3-codex",
          policy: implPolicy,
        },
      ),
    /model/,
  );
  assert.throws(
    () =>
      validateThreadPolicyResponse(
        {
          thread: { id: "t1", cwd: "D:\\other" },
          cwd: "D:\\work",
          model: "gpt-5.3-codex",
          approvalsReviewer: "user",
          approvalPolicy: "on-request",
          sandbox: { type: "workspaceWrite", networkAccess: false },
        },
        {
          cwd: "D:\\work",
          model: "gpt-5.3-codex",
          policy: implPolicy,
        },
      ),
    /thread\.cwd|disagrees/,
  );
  // Case & slash equivalent Windows path is accepted when same directory
  const validEquiv = validateThreadPolicyResponse(
    {
      thread: { id: "t1", cwd: "d:/Work/" },
      cwd: "d:/Work/",
      model: "gpt-5.3-codex",
      approvalsReviewer: "user",
      approvalPolicy: "on-request",
      sandbox: { type: "workspaceWrite", writableRoots: ["d:/Work"], networkAccess: false },
    },
    {
      cwd: "D:\\work",
      model: "gpt-5.3-codex",
      policy: implPolicy,
    },
  );
  assert.equal(validEquiv.model, "gpt-5.3-codex");
  assert.deepEqual(buildApprovalRpcResult("permissions", "decline"), { permissions: {}, scope: "turn" });
  assert.throws(() => buildApprovalRpcResult("permissions", "accept"), /never be accepted/);
});

test("check() handles version mismatch, auth_required, and ready without creating threads or turns", async () => {
  const ctx = setupWorkspace("check");
  try {
    const mismatch = makeBackend(ctx.store, "version-mismatch");
    const mStatus = await mismatch.check();
    assert.equal(mStatus.status, "error");
    assert.match(mStatus.reason ?? "", /does not match|mismatch/i);

    const authReq = makeBackend(ctx.store, "auth-required");
    const aStatus = await authReq.check();
    assert.equal(aStatus.status, "auth_required");

    const traceFile = join(ctx.root, "trace-ready.jsonl");
    const ready = makeBackend(ctx.store, "ready", traceFile);
    const rStatus = await ready.check();
    assert.equal(rStatus.status, "ready");
    assert.equal(rStatus.cliVersion, "0.169.0-alpha.11.1");

    const events = readFileSync(traceFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string });
    const methods = events.map((e) => e.method);
    assert.ok(methods.includes("initialize"));
    assert.ok(methods.includes("account/read"));
    assert.ok(!methods.includes("thread/start"));
    assert.ok(!methods.includes("turn/start"));
  } finally {
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function startupFixture(scenario: string, requestTimeoutMs?: number) {
  const ctx = setupWorkspace(scenario);
  const trace = join(ctx.root, "startup.jsonl");
  const codex = createCodexBackend(ctx.store, {
    executable: process.execPath,
    appServerArgs: [FIXTURE, scenario, trace],
    versionArgs: [FIXTURE, "--version", scenario],
    requestTimeoutMs,
  });
  const methods = (): string[] => existsSync(trace) ? readFileSync(trace, "utf8").trim().split(/\r?\n/)
    .filter(Boolean).map(line => JSON.parse(line).method).filter(Boolean) : [];
  const close = async () => {
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return { ...ctx, codex, methods, close };
}

test("Codex account check recovers once from workspace routing timeout only, within caller timeouts", async () => {
  for (const [scenario, timeout, reads, expected] of [
    ["account-routing-retry", undefined, 2, "ready"],
    ["account-routing-auth", undefined, 2, "auth_required"],
    ["account-routing-down", undefined, 2, "error"],
    ["account-routing-retry", 5_000, 1, "error"],
    ["account-other-error", undefined, 1, "error"],
    ["account-unauthorized", undefined, 1, "error"],
    ["account-hang", 1_000, 1, "error"],
    ["auth-required", undefined, 1, "auth_required"],
  ] as const) {
    const ctx = startupFixture(scenario, timeout);
    try {
      const status = await ctx.codex.check();
      assert.equal(status.status, expected, scenario);
      assert.deepEqual(ctx.methods(), ["initialize", "initialized", ...Array(reads).fill("account/read"),
        ...(expected === "ready" ? ["model/list"] : [])], scenario);
      if (scenario === "account-hang") assert.match(status.reason ?? "", /1000ms/);
      if (scenario === "account-routing-down") assert.match(status.reason ?? "", /工作区/);
    } finally {
      await ctx.close();
    }
  }
});

test("Codex startup never repeats a turn and stops if cancelled while checking the account", async () => {
  for (const scenario of ["account-routing-retry", "account-hang", "auth-required"]) {
    const ctx = startupFixture(scenario);
    const queue = new RunQueue(ctx.store, { backends: [ctx.codex] });
    try {
      const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, scenario);
      const { request } = await new ProviderStore(ctx.store).createAgentRequest({
        requestId: "ar-startup", taskId: ctx.task.id, roundId: ctx.round.id,
        roleId: ctx.implRole.id, candidateId: candidate.candidateId, sessionId: null,
        prompt: "startup test", model: "gpt-5.3-codex",
      });
      const job = queue.submit({
        taskId: ctx.task.id, roundId: ctx.round.id, backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION, requestId: "q-startup", agentRequestId: request.id,
      });
      const start = queue.startNext();
      if (scenario === "account-hang") {
        await waitFor(ctx.methods, methods => methods.includes("account/read"));
        await queue.cancel(job.id);
        const cancelled = await Promise.race([start, new Promise<null>(resolve => setTimeout(resolve, 6_000, null).unref())]);
        assert.equal(cancelled?.state, "interrupted_unknown");
      } else {
        await start;
        const done = await waitFor(() => queue.get(job.id), row => ["failed", "succeeded"].includes(row.state));
        assert.equal(done.state, scenario === "auth-required" ? "failed" : "succeeded");
      }
      const methods = ctx.methods();
      assert.equal(methods.filter(m => m === "account/read").length, scenario === "account-routing-retry" ? 2 : 1);
      for (const method of ["thread/start", "turn/start"]) {
        assert.equal(methods.filter(m => m === method).length, scenario === "account-routing-retry" ? 1 : 0);
      }
      assert.equal(await readWriteLease(ctx.store), null);
    } finally {
      await queue.close();
      await ctx.close();
    }
  }
});

test("implementation vs review roles isolate threads, write lease applies only to implementation, and thread/resume works", async () => {
  const ctx = setupWorkspace("roles-resume");
  const traceFile = join(ctx.root, "trace-roles.jsonl");
  const codex = makeBackend(ctx.store, "write-candidate", traceFile);
  const queue = new RunQueue(ctx.store, { backends: [codex] });
  const provider = new ProviderStore(ctx.store);
  try {
    const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, "roles");
    const { request: implReq } = await provider.createAgentRequest({
      requestId: "ar-impl-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "First line\nSecond line for impl",
      model: "gpt-5.3-codex",
    });
    const implJob = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "q-impl-1",
      agentRequestId: implReq.id,
    });
    await queue.startNext();
    const doneImpl = await waitFor(() => queue.get(implJob.id), (j) => j.state === "succeeded");
    assert.equal(doneImpl.state, "succeeded");
    assert.ok(existsSync(join(candidate.sourcePath, "codex-output.txt")));
    assert.equal(existsSync(join(ctx.projectRoot, "codex-output.txt")), false);
    assert.equal(await readWriteLease(ctx.store), null);

    const sessionsAfterImpl = provider.listSessions(ctx.implRole.id);
    assert.equal(sessionsAfterImpl.length, 1);
    const implSession = sessionsAfterImpl[0];
    assert.equal(implSession.status, "active");

    // Review role gets distinct thread & readOnly sandbox; does NOT acquire write lease (even if held by user elsewhere)
    const externalLease = await acquireWriteLease(ctx.store, {
      candidateId: candidate.candidateId,
      ownerId: "manual-reviewer",
      operationId: "op-manual-reviewer",
    });
    const { request: revReq } = await provider.createAgentRequest({
      requestId: "ar-rev-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "Review candidate output",
      model: "gpt-5.3-codex",
    });
    assert.equal(revReq.effectivePolicy.sandbox, "read-only");
    const revJob = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "q-rev-1",
      agentRequestId: revReq.id,
    });
    await queue.startNext();
    const doneRev = await waitFor(() => queue.get(revJob.id), (j) => j.state === "succeeded");
    assert.equal(doneRev.state, "succeeded");
    await releaseWriteLease(ctx.store, externalLease);

    const revSessions = provider.listSessions(ctx.reviewRole.id);
    assert.equal(revSessions.length, 1);
    assert.notEqual(revSessions[0].threadId, implSession.threadId);

    // Resume implementation session in round continuation
    const { request: resumeReq } = await provider.createAgentRequest({
      requestId: "ar-impl-2",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: candidate.candidateId,
      sessionId: implSession.id,
      prompt: "Follow up on same thread",
      model: "gpt-5.3-codex",
    });
    const resumeJob = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "q-impl-2",
      agentRequestId: resumeReq.id,
    });
    await queue.startNext();
    const doneResume = await waitFor(() => queue.get(resumeJob.id), (j) => j.state === "succeeded");
    assert.equal(doneResume.state, "succeeded");

    const runs = new RunStore(ctx.store).list();
    const resumedRun = runs.find((r) => r.id === doneResume.runId);
    assert.equal(resumedRun?.agent?.mode, "resume");
    assert.equal(resumedRun?.agent?.threadId, implSession.threadId);

    const traceEvents = readFileSync(traceFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    assert.ok(traceEvents.some((e) => e.method === "thread/resume" && e.params?.threadId === implSession.threadId));

    // Close session marks it closed & unavailable for future resume
    const closed = provider.closeSession(implSession.id);
    assert.equal(closed.status, "closed");
    await assert.rejects(
      () =>
        provider.createAgentRequest({
          requestId: "ar-impl-closed",
          taskId: ctx.task.id,
          roundId: ctx.round.id,
          roleId: ctx.implRole.id,
          candidateId: candidate.candidateId,
          sessionId: implSession.id,
          prompt: "Should fail on closed session",
          model: "gpt-5.3-codex",
        }),
      /closed/,
    );
  } finally {
    await queue.close();
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Codex 0.180 keeps progress visible and binds only a completed terminal answer", async () => {
  const ctx = setupWorkspace("message-phases");
  const codex = makeBackend(ctx.store, "message-phases");
  const queue = new RunQueue(ctx.store, { backends: [codex] });
  const provider = new ProviderStore(ctx.store);
  try {
    const { id: taskId } = ctx.task;
    const { id: roundId } = ctx.round;
    const candidate = await setupCandidate(ctx.store, taskId, roundId, "phase");
    for (const prompt of ["terminal", "progress-only"]) {
      const { request } = await provider.createAgentRequest({
        requestId: "message-" + prompt, taskId, roundId, roleId: ctx.reviewRole.id, candidateId: candidate.candidateId,
        sessionId: null, prompt, purpose: "planning", model: "gpt-5.3-codex",
      });
      const job = queue.submit({ taskId, roundId, backend: CODEX_BACKEND_ID, backendVersion: CODEX_BACKEND_VERSION,
        requestId: "job-" + prompt, agentRequestId: request.id });
      await queue.startNext();
      const done = await waitFor(() => queue.get(job.id), j => j.state === "succeeded" || j.state === "failed", 20_000);
      const attempt = ctx.store.db.prepare("SELECT result_message_id, last_item_id FROM agent_attempts WHERE job_id=?").get(job.id)!;
      assert.equal(done.state, prompt === "terminal" ? "succeeded" : "failed");
      if (prompt === "terminal") {
        assert.equal(attempt.last_item_id, "result");
        assert.equal(ctx.store.getMessage(String(attempt.result_message_id)).body, "最终结论");
      } else assert.equal(attempt.result_message_id, null);
    }
    assert.deepEqual(ctx.store.listMessages().map(m => m.body).sort(),
      ["进度", "中途建议", "最终结论", "进度", "中途建议"].sort());
    const followup = ctx.store.sendMessage({ author: "user", body: "下一步" });
    const history = ctx.store.priorChatMessages(followup, [ctx.reviewRole.id], { ids: [], exclude: true });
    assert.deepEqual(history.map(m => m.body), ["最终结论"]);
  } finally {
    await queue.close();
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("split frames, duplicate item/completed replay, and foreign thread events remain isolated and idempotent", async () => {
  const ctx = setupWorkspace("split");
  const codex = makeBackend(ctx.store, "split-and-replay");
  const queue = new RunQueue(ctx.store, { backends: [codex] });
  const provider = new ProviderStore(ctx.store);
  try {
    const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, "split");
    const { request: ar } = await provider.createAgentRequest({
      requestId: "ar-split",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "Check dedup & isolation",
      model: "gpt-5.3-codex",
    });
    const job = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "q-split",
      agentRequestId: ar.id,
    });
    await queue.startNext();
    const done = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
    assert.equal(done.state, "succeeded");

    const msgs = ctx.store.listMessages();
    assert.equal(msgs.length, 1);
    assert.doesNotMatch(msgs[0].body, /FOREIGN_LEAK|WRONG_TURN_LEAK/);
    assert.match(msgs[0].body, /Check dedup & isolation/);

    // Verify UTF-8 prompt boundary works at 65536 and rejects at 65537
    await provider.createAgentRequest({
      requestId: "ar-max-ok",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "a".repeat(MAX_AGENT_PROMPT_UTF8_BYTES),
      model: "gpt-5.3-codex",
    });
    await assert.rejects(
      () =>
        provider.createAgentRequest({
          requestId: "ar-max-over",
          taskId: ctx.task.id,
          roundId: ctx.round.id,
          roleId: ctx.implRole.id,
          candidateId: candidate.candidateId,
          sessionId: null,
          prompt: "a".repeat(MAX_AGENT_PROMPT_UTF8_BYTES + 1),
          model: "gpt-5.3-codex",
        }),
      /65536/,
    );
  } finally {
    await queue.close();
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("unsafe-policy, malformed, and lost-receipt preserve fail-closed states and interrupted_unknown recovery rules", async () => {
  for (const scenario of ["unsafe-policy", "malformed", "lost-receipt"] as const) {
    const ctx = setupWorkspace(scenario);
    const codex = makeBackend(ctx.store, scenario);
    const queue = new RunQueue(ctx.store, { backends: [codex] });
    const provider = new ProviderStore(ctx.store);
    try {
      const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, scenario);
      const { request: ar } = await provider.createAgentRequest({
        requestId: `ar-${scenario}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.implRole.id,
        candidateId: candidate.candidateId,
        sessionId: null,
        prompt: `Run ${scenario}`,
        model: "gpt-5.3-codex",
      });
      const job = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: `q-${scenario}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const expected = scenario === "unsafe-policy" ? "failed" : "interrupted_unknown";
      const terminal = await waitFor(() => queue.get(job.id), (j) => j.state === expected);
      assert.equal(terminal.state, expected);

      const attempt = provider.getAttempt(job.id, 1);
      if (scenario === "unsafe-policy") {
        assert.equal(attempt, null);
      } else {
        assert.equal(attempt?.state, expected);
      }

      if (scenario === "lost-receipt") {
        // Turn consumer retention blocks immediate candidate release until acknowledge/recover if still held;
        // once OS child exited, recover on interrupted_unknown stays terminal and releases consumer if needed.
        const acked = queue.acknowledgeUnknown(job.id, {
          requestId: "ack-lost-1",
          allowNewExecution: true,
        });
        assert.equal(acked.state, "interrupted_unknown");
      }
      assert.equal(await readWriteLease(ctx.store), null);
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("T02-F02: extractStructuredFileChangeItems rejects missing/directory/escape/invalid ops and accepts exact normalized changes", () => {
  const candRoot = join(testBase(), "cand-scope-check");
  assert.equal(extractStructuredFileChangeItems({}, candRoot).ok, false);
  assert.equal(extractStructuredFileChangeItems({ changes: [] }, candRoot).ok, false);
  assert.equal(extractStructuredFileChangeItems({ changes: [{ path: "input.txt" }] }, candRoot).ok, false);
  assert.equal(
    extractStructuredFileChangeItems({ changes: [{ path: "../outside.txt", operation: "modify" }] }, candRoot).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems({ changes: [{ path: "dir/", operation: "add" }] }, candRoot).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems({ changes: [{ path: "input.txt", operation: "delete" }] }, candRoot).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems(
      { changes: [{ path: "input.txt", operation: "modify", kind: { type: "add" } }] },
      candRoot,
    ).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems(
      {
        changes: [{ path: "input.txt", operation: "modify" }],
        itemChanges: [{ path: "other.txt", operation: "modify" }],
      },
      candRoot,
    ).ok,
    false,
  );

  const okRel = extractStructuredFileChangeItems(
    {
      changes: [
        { path: "input.txt", operation: "modify" },
        { path: join(candRoot, "extra.txt"), kind: { type: "add" } },
      ],
    },
    candRoot,
  );
  assert.equal(okRel.ok, true);
  if (okRel.ok) {
    assert.deepEqual(okRel.items, [
      { path: "input.txt", operation: "modify" },
      { path: "extra.txt", operation: "add" },
    ]);
  }
});

test("CodexBackend forwards member effort in turn/start when configured and preserves default compatibility", async () => {
  const ctx = setupWorkspace("codex-effort");
  const traceFile = join(ctx.root, "trace-effort.jsonl");
  const codex = makeBackend(ctx.store, "ready", traceFile);
  const queue = new RunQueue(ctx.store, { backends: [codex] });
  const provider = new ProviderStore(ctx.store);
  try {
    const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, "codex-effort");
    const { request: ar } = await provider.createAgentRequest({
      requestId: "ar-codex-effort",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "Effort test",
      model: "gpt-5.3-codex",
      effort: "high",
    });
    const job = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "q-codex-effort",
      agentRequestId: ar.id,
    });
    await queue.startNext();
    const done = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
    assert.equal(done.state, "succeeded");
    const trace = readFileSync(traceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const turnStart = trace.find((t) => t.method === "turn/start");
    assert.equal((turnStart?.params as Record<string, unknown> | undefined)?.effort, "high");
  } finally {
    await queue.close();
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("DSH-F03 round-003: check() discovers models and per-model efforts via model/list without hardcoding 4 efforts", async () => {
  const ctx = setupWorkspace("disc");
  const traceFile = join(ctx.root, "trace.jsonl");
  const prevCustom = process.env.PA_CODEX_FIXTURE_MODELS;
  process.env.PA_CODEX_FIXTURE_MODELS = JSON.stringify([
    { id: "codex-mini", efforts: ["low", "medium"], defaultEffort: "low" },
  ]);
  const codex = createCodexBackend(ctx.store, {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model: "codex-mini",
    versionArgs: [FIXTURE, "--version", "ready", traceFile],
    appServerArgs: [FIXTURE, "ready", traceFile],
  });
  try {
    const status = await codex.check();
    assert.equal(status.status, "ready");
    assert.deepEqual(status.discoveredModels, [
      { id: "codex-mini", efforts: ["low", "medium"], defaultEffort: "low" },
    ]);
  } finally {
    if (prevCustom === undefined) delete process.env.PA_CODEX_FIXTURE_MODELS;
    else process.env.PA_CODEX_FIXTURE_MODELS = prevCustom;
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("DSH-LIVE-01: CodexBackend records per-turn actualEffort on receipt, records mismatch, ignores foreign turn, and preserves unknown when omitted", async () => {
  for (const [scen, reqEffort, expectedActual] of [
    ["turn-effort-receipt", "high", "high"],
    ["turn-effort-mismatch", "low", "high"],
    ["ready", "medium", "unknown"],
    ["foreign-turn-effort", "low", "unknown"],
    ["idless-turn-started-effort", "low", "unknown"],
    ["idless-turn-started-plus-valid", "low", "low"],
  ] as const) {
    const ctx = setupWorkspace(`live01-${scen}`);
    const traceFile = join(ctx.root, "trace.jsonl");
    const codex = createCodexBackend(ctx.store, {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE, "--version", "ready", traceFile],
      appServerArgs: [FIXTURE, scen, traceFile],
    });
    const queue = new RunQueue(ctx.store, { backends: [codex] });
    const providerStore = new ProviderStore(ctx.store);
    try {
      await codex.check();
      const cand = await createCandidate(ctx.store, {
        projectId: ctx.store.projectId,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        inputs: ["README.md"],
        exclusions: [],
        operationId: `cand-${scen}`,
      });
      const { request: ar } = await providerStore.createAgentRequest({
        requestId: `ar-${scen}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: "inspect",
        model: "gpt-5.3-codex",
        effort: reqEffort,
      });
      const job = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: `q-${scen}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
      assert.equal(done.state, "succeeded");
      const attempt = providerStore.getAttempt(job.id, 1);
      assert.equal(attempt?.actualEffort, expectedActual);
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("approvals work for command/file and forbid accept for permissions; cancel requires turn/completed and exit", async () => {
  // 1) Command approval accept & decline & permissions deny
  for (const scenario of ["approval-command", "approval-file", "approval-permissions"] as const) {
    const ctx = setupWorkspace(scenario);
    const codex = makeBackend(ctx.store, scenario);
    const queue = new RunQueue(ctx.store, { backends: [codex] });
    const provider = new ProviderStore(ctx.store);
    try {
      const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, scenario);
      const { request: ar } = await provider.createAgentRequest({
        requestId: `ar-${scenario}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.implRole.id,
        candidateId: candidate.candidateId,
        sessionId: null,
        prompt: `Test ${scenario}`,
        model: "gpt-5.3-codex",
      });
      const job = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: `q-${scenario}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();

      const pending = await waitFor(
        () => provider.listApprovals("pending"),
        (list) => list.length === 1,
      );
      const approval = pending[0];

      if (scenario === "approval-permissions") {
        assert.throws(
          () =>
            provider.recordApprovalDecision(approval.id, {
              requestId: "dec-bad",
              threadId: approval.threadId,
              turnId: approval.turnId,
              attempt: approval.attempt,
              decision: "accept",
            }),
          /cannot be accepted/i,
        );
      }

      const decision = scenario === "approval-permissions" ? "decline" : "accept";
      const recorded = provider.recordApprovalDecision(approval.id, {
        requestId: `dec-${scenario}`,
        threadId: approval.threadId,
        turnId: approval.turnId,
        attempt: approval.attempt,
        decision,
      });
      assert.equal(recorded.replay, false);
      await codex.submitApprovalDecision(recorded.approval);

      const done = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
      assert.equal(done.state, "succeeded");
      if (scenario === "approval-file") {
        assert.ok(existsSync(join(candidate.sourcePath, "approved-change.txt")));
        assert.equal(existsSync(join(ctx.projectRoot, "approved-change.txt")), false);
      }
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }

  // 2) Cancel: clean interrupt confirms cancelled; ack-only interrupt enters interrupted_unknown
  for (const scenario of ["interrupt-clean", "interrupt-ack-only"] as const) {
    const ctx = setupWorkspace(scenario);
    const codex = makeBackend(ctx.store, scenario);
    const queue = new RunQueue(ctx.store, { backends: [codex] });
    const provider = new ProviderStore(ctx.store);
    try {
      const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, scenario);
      const { request: ar } = await provider.createAgentRequest({
        requestId: `ar-${scenario}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.implRole.id,
        candidateId: candidate.candidateId,
        sessionId: null,
        prompt: `Cancel test ${scenario}`,
        model: "gpt-5.3-codex",
      });
      const job = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: `q-${scenario}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      await waitFor(() => provider.getAttempt(job.id, 1), (a) => Boolean(a?.turnId));
      const cancelled = await queue.cancel(job.id);
      assert.equal(cancelled.state, scenario === "interrupt-clean" ? "cancelled" : "interrupted_unknown");

      // Candidate turn consumer retention released only when not actively held
      const resources = new ResourceStore(ctx.store).list();
      const candRes = resources.find((r) => r.producerId === candidate.candidateId);
      assert.ok(candRes);
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("F01 rejects mismatched response model or thread.cwd before turn/start on start and resume while accepting equivalent Windows paths", async () => {
  for (const scenario of ["wrong-model-start", "wrong-cwd-start", "wrong-model-resume", "wrong-cwd-resume"] as const) {
    const ctx = setupWorkspace(`f01-${scenario}`);
    const traceFile = join(ctx.root, `trace-${scenario}.jsonl`);
    const codex = makeBackend(ctx.store, scenario, traceFile);
    const queue = new RunQueue(ctx.store, { backends: [codex] });
    const provider = new ProviderStore(ctx.store);
    try {
      const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, `f01-${scenario}`);
      let sessionId: string | null = null;
      let expectedTurns = 0;
      if (scenario.endsWith("-resume")) {
        const { request: seedAr } = await provider.createAgentRequest({
          requestId: `ar-seed-${scenario}`,
          taskId: ctx.task.id,
          roundId: ctx.round.id,
          roleId: ctx.implRole.id,
          candidateId: candidate.candidateId,
          sessionId: null,
          prompt: "Seed thread before negative resume",
          model: "gpt-5.3-codex",
        });
        const seedJob = queue.submit({
          taskId: ctx.task.id,
          roundId: ctx.round.id,
          backend: CODEX_BACKEND_ID,
          backendVersion: CODEX_BACKEND_VERSION,
          requestId: `q-seed-${scenario}`,
          agentRequestId: seedAr.id,
        });
        await queue.startNext();
        const seedDone = await waitFor(() => queue.get(seedJob.id), (j) => j.state === "succeeded");
        assert.equal(seedDone.state, "succeeded");
        sessionId = provider.listSessions(ctx.implRole.id)[0].id;
        expectedTurns = 1;
      }

      const { request: negAr } = await provider.createAgentRequest({
        requestId: `ar-neg-${scenario}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.implRole.id,
        candidateId: candidate.candidateId,
        sessionId,
        prompt: `Negative ${scenario}`,
        model: "gpt-5.3-codex",
      });
      const negJob = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: `q-neg-${scenario}`,
        agentRequestId: negAr.id,
      });
      await queue.startNext();
      const failedJob = await waitFor(() => queue.get(negJob.id), (j) => j.state === "failed");
      assert.equal(failedJob.state, "failed");

      const events = readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method?: string });
      assert.equal(events.filter((e) => e.method === "turn/start").length, expectedTurns);
      if (scenario.endsWith("-resume")) {
        assert.equal(provider.listSessions(ctx.implRole.id).length, 1);
      } else {
        assert.equal(provider.listSessions(ctx.implRole.id).length, 0);
      }
      assert.equal(await readWriteLease(ctx.store), null);
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }

  // Case/slash equivalent Windows path passes start and resume
  const eqCtx = setupWorkspace("f01-equiv-cwd");
  const eqCodex = makeBackend(eqCtx.store, "equiv-cwd");
  const eqQueue = new RunQueue(eqCtx.store, { backends: [eqCodex] });
  const eqProvider = new ProviderStore(eqCtx.store);
  try {
    const candidate = await setupCandidate(eqCtx.store, eqCtx.task.id, eqCtx.round.id, "f01-equiv");
    const { request: ar } = await eqProvider.createAgentRequest({
      requestId: "ar-equiv-1",
      taskId: eqCtx.task.id,
      roundId: eqCtx.round.id,
      roleId: eqCtx.implRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "Equivalent path check",
      model: "gpt-5.3-codex",
    });
    const job = eqQueue.submit({
      taskId: eqCtx.task.id,
      roundId: eqCtx.round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "q-equiv-1",
      agentRequestId: ar.id,
    });
    await eqQueue.startNext();
    const done = await waitFor(() => eqQueue.get(job.id), (j) => j.state === "succeeded");
    assert.equal(done.state, "succeeded");
  } finally {
    await eqQueue.close();
    await eqCodex.close();
    eqCtx.store.close();
    rmSync(eqCtx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("F03 startup-race, active-cancel, and never-started preserve cancellation intent with bounded interrupts and zero inference retries", async () => {
  for (const scenario of ["startup-race", "active-cancel", "never-started"] as const) {
    const ctx = setupWorkspace(`f03-${scenario}`);
    const traceFile = join(ctx.root, `trace-${scenario}.jsonl`);
    const codex = makeBackend(ctx.store, scenario, traceFile, { requestTimeoutMs: 1_500, turnTimeoutMs: 6_000 });
    const queue = new RunQueue(ctx.store, { backends: [codex] });
    const provider = new ProviderStore(ctx.store);
    try {
      const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, `f03-${scenario}`);
      const { request: ar } = await provider.createAgentRequest({
        requestId: `ar-f03-${scenario}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.implRole.id,
        candidateId: candidate.candidateId,
        sessionId: null,
        prompt: `Test ${scenario}`,
        model: "gpt-5.3-codex",
      });
      const job = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: `q-f03-${scenario}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      await waitFor(() => provider.getAttempt(job.id, 1), (a) => Boolean(a?.turnId));

      if (scenario === "active-cancel") {
        await waitFor(
          () => {
            if (!existsSync(traceFile)) return false;
            return readFileSync(traceFile, "utf8").includes("fixture_turn_started");
          },
          (ok) => ok,
        );
      } else if (scenario === "startup-race") {
        assert.equal(readFileSync(traceFile, "utf8").includes("fixture_turn_started"), false);
      }

      const cancelResult = await queue.cancel(job.id);
      if (scenario === "never-started") {
        assert.ok(["interrupted_unknown", "timed_out"].includes(cancelResult.state));
      } else {
        assert.equal(cancelResult.state, "cancelled");
      }

      const events = readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { method?: string; event?: string });
      assert.equal(events.filter((e) => e.method === "turn/start").length, 1);
      const sequence = events.map(e => e.method ?? e.event).filter(name =>
        name === "turn/start" || name === "turn/interrupt" || name === "fixture_no_active_turn" || name === "fixture_turn_started");
      assert.deepEqual(sequence, scenario === "startup-race"
        ? ["turn/start", "turn/interrupt", "fixture_no_active_turn", "fixture_turn_started", "turn/interrupt"]
        : scenario === "active-cancel"
          ? ["turn/start", "fixture_turn_started", "turn/interrupt"]
          : ["turn/start", "turn/interrupt", "fixture_no_active_turn"]);
      assert.equal(await readWriteLease(ctx.store), null);
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("T02-F02: extractStructuredFileChangeItems rejects missing/directory/escape/invalid ops and accepts exact normalized changes", () => {
  const candRoot = join(testBase(), "cand-scope-check");
  assert.equal(extractStructuredFileChangeItems({}, candRoot).ok, false);
  assert.equal(extractStructuredFileChangeItems({ changes: [] }, candRoot).ok, false);
  assert.equal(extractStructuredFileChangeItems({ changes: [{ path: "input.txt" }] }, candRoot).ok, false);
  assert.equal(
    extractStructuredFileChangeItems({ changes: [{ path: "../outside.txt", operation: "modify" }] }, candRoot).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems({ changes: [{ path: "dir/", operation: "add" }] }, candRoot).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems({ changes: [{ path: "input.txt", operation: "delete" }] }, candRoot).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems(
      { changes: [{ path: "input.txt", operation: "modify", kind: { type: "add" } }] },
      candRoot,
    ).ok,
    false,
  );
  assert.equal(
    extractStructuredFileChangeItems(
      {
        changes: [{ path: "input.txt", operation: "modify" }],
        itemChanges: [{ path: "other.txt", operation: "modify" }],
      },
      candRoot,
    ).ok,
    false,
  );

  const okRel = extractStructuredFileChangeItems(
    {
      changes: [
        { path: "input.txt", operation: "modify" },
        { path: join(candRoot, "extra.txt"), kind: { type: "add" } },
      ],
    },
    candRoot,
  );
  assert.equal(okRel.ok, true);
  if (okRel.ok) {
    assert.deepEqual(okRel.items, [
      { path: "input.txt", operation: "modify" },
      { path: "extra.txt", operation: "add" },
    ]);
  }
});

test("CodexBackend forwards member effort in turn/start when configured and preserves default compatibility", async () => {
  const ctx = setupWorkspace("codex-effort");
  const traceFile = join(ctx.root, "trace-effort.jsonl");
  const codex = makeBackend(ctx.store, "ready", traceFile);
  const queue = new RunQueue(ctx.store, { backends: [codex] });
  const provider = new ProviderStore(ctx.store);
  try {
    const candidate = await setupCandidate(ctx.store, ctx.task.id, ctx.round.id, "codex-effort");
    const { request: ar } = await provider.createAgentRequest({
      requestId: "ar-codex-effort",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.implRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "Effort test",
      model: "gpt-5.3-codex",
      effort: "high",
    });
    const job = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: CODEX_BACKEND_ID,
      backendVersion: CODEX_BACKEND_VERSION,
      requestId: "q-codex-effort",
      agentRequestId: ar.id,
    });
    await queue.startNext();
    const done = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
    assert.equal(done.state, "succeeded");
    const trace = readFileSync(traceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const turnStart = trace.find((t) => t.method === "turn/start");
    assert.equal((turnStart?.params as Record<string, unknown> | undefined)?.effort, "high");
  } finally {
    await queue.close();
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("DSH-F03 round-003: check() discovers models and per-model efforts via model/list without hardcoding 4 efforts", async () => {
  const ctx = setupWorkspace("disc");
  const traceFile = join(ctx.root, "trace.jsonl");
  const prevCustom = process.env.PA_CODEX_FIXTURE_MODELS;
  process.env.PA_CODEX_FIXTURE_MODELS = JSON.stringify([
    { id: "codex-mini", efforts: ["low", "medium"], defaultEffort: "low" },
  ]);
  const codex = createCodexBackend(ctx.store, {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model: "codex-mini",
    versionArgs: [FIXTURE, "--version", "ready", traceFile],
    appServerArgs: [FIXTURE, "ready", traceFile],
  });
  try {
    const status = await codex.check();
    assert.equal(status.status, "ready");
    assert.deepEqual(status.discoveredModels, [
      { id: "codex-mini", efforts: ["low", "medium"], defaultEffort: "low" },
    ]);
  } finally {
    if (prevCustom === undefined) delete process.env.PA_CODEX_FIXTURE_MODELS;
    else process.env.PA_CODEX_FIXTURE_MODELS = prevCustom;
    await codex.close();
    ctx.store.close();
    rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("DSH-LIVE-01: CodexBackend records per-turn actualEffort on receipt, records mismatch, ignores foreign turn, and preserves unknown when omitted", async () => {
  for (const [scen, reqEffort, expectedActual] of [
    ["turn-effort-receipt", "high", "high"],
    ["turn-effort-mismatch", "low", "high"],
    ["ready", "medium", "unknown"],
    ["foreign-turn-effort", "low", "unknown"],
    ["idless-turn-started-effort", "low", "unknown"],
    ["idless-turn-started-plus-valid", "low", "low"],
  ] as const) {
    const ctx = setupWorkspace(`live01-${scen}`);
    const traceFile = join(ctx.root, "trace.jsonl");
    const codex = createCodexBackend(ctx.store, {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE, "--version", "ready", traceFile],
      appServerArgs: [FIXTURE, scen, traceFile],
    });
    const queue = new RunQueue(ctx.store, { backends: [codex] });
    const providerStore = new ProviderStore(ctx.store);
    try {
      await codex.check();
      const cand = await createCandidate(ctx.store, {
        projectId: ctx.store.projectId,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        inputs: ["README.md"],
        exclusions: [],
        operationId: `cand-${scen}`,
      });
      const { request: ar } = await providerStore.createAgentRequest({
        requestId: `ar-${scen}`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: "inspect",
        model: "gpt-5.3-codex",
        effort: reqEffort,
      });
      const job = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: `q-${scen}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
      assert.equal(done.state, "succeeded");
      const attempt = providerStore.getAttempt(job.id, 1);
      assert.equal(attempt?.actualEffort, expectedActual);
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

test("round-009: parseCodexRolloutTurnEffort and isTrustedOfficialThreadRecordPath enforce thread/turn/model/cwd and path trust", () => {
  const codexHome = resolve(testBase(), "fake-codex-home");
  assert.equal(
    isTrustedOfficialThreadRecordPath(join(codexHome, "sessions", "2026", "11", "23", "rollout-1.jsonl"), codexHome),
    true,
  );
  assert.equal(isTrustedOfficialThreadRecordPath(join(testBase(), "outside", "rollout-1.jsonl"), codexHome), false);
  assert.equal(isTrustedOfficialThreadRecordPath(join(codexHome, "sessions", "not-jsonl.txt"), codexHome), false);

  const validContent = [
    JSON.stringify({ type: "session_meta", payload: { id: "thr-1", cwd: "D:/repo" } }),
    JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-0", cwd: "D:/repo", model: "gpt-5.3-codex", effort: "low" } }),
    JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-1", cwd: "D:/repo", model: "gpt-5.3-codex", effort: "high" } }),
  ].join("\n");

  const matched = parseCodexRolloutTurnEffort(validContent, {
    threadId: "thr-1",
    turnId: "turn-1",
    model: "gpt-5.3-codex",
    cwd: "d:\\repo",
  });
  assert.equal(matched.status, "matched");
  assert.equal(matched.effort, "high");

  const wrongModel = parseCodexRolloutTurnEffort(validContent, {
    threadId: "thr-1",
    turnId: "turn-1",
    model: "other-model",
    cwd: "D:/repo",
  });
  assert.equal(wrongModel.status, "invalid");

  const wrongCwd = parseCodexRolloutTurnEffort(validContent, {
    threadId: "thr-1",
    turnId: "turn-1",
    model: "gpt-5.3-codex",
    cwd: "D:/other",
  });
  assert.equal(wrongCwd.status, "invalid");
});

test("round-009: CodexBackend verifies actualEffort from official rollout record and rejects old-turn/other-thread/missing/conflict/untrusted", async () => {
  const prevCodexHome = process.env.CODEX_HOME;
  try {
    for (const [scen, reqEffort, expectedActual, expectedSource] of [
      ["rollout-mismatch", "low", "high", "codex_local_runtime_rollout"],
      ["rollout-via-thread-read", "low", "medium", "codex_local_runtime_rollout"],
      ["rollout-old-turn-only", "low", "unknown", "codex_local_runtime_rollout"],
      ["rollout-other-thread", "low", "unknown", "codex_local_runtime_rollout"],
      ["rollout-missing-file", "low", "unknown", "codex_local_runtime_rollout"],
      ["rollout-conflict", "low", "unknown", "codex_local_runtime_rollout"],
      ["rollout-untrusted-path", "low", "unknown", "codex_local_runtime_rollout"],
      ["rollout-no-effort-configured", null, null, "none"],
      ["rollout-unspecified", "low", "unknown", "codex_local_runtime_rollout"],
      ["rpc-conflict-fields", "low", "unknown", "rpc_turn_receipt"],
      ["rollout-null-requested-with-high", null, null, "none"],
    ] as const) {
      const ctx = setupWorkspace(`r009-${scen}`);
      const fakeCodexHome = join(ctx.root, "codex-home");
      mkdirSync(fakeCodexHome, { recursive: true });
      process.env.CODEX_HOME = fakeCodexHome;
      const traceFile = join(ctx.root, "trace.jsonl");
      const codex = createCodexBackend(ctx.store, {
        executable: process.execPath,
        expectedVersion: "0.169.0-alpha.11.1",
        model: "gpt-5.3-codex",
        versionArgs: [FIXTURE, "--version", "ready", traceFile],
        appServerArgs: [FIXTURE, scen, traceFile],
      });
      const queue = new RunQueue(ctx.store, { backends: [codex] });
      const providerStore = new ProviderStore(ctx.store);
      try {
        await codex.check();
        const cand = await createCandidate(ctx.store, {
          projectId: ctx.store.projectId,
          taskId: ctx.task.id,
          roundId: ctx.round.id,
          inputs: ["README.md"],
          exclusions: [],
          operationId: `cand-${scen}`,
        });
        const { request: ar } = await providerStore.createAgentRequest({
          requestId: `ar-${scen}`,
          taskId: ctx.task.id,
          roundId: ctx.round.id,
          roleId: ctx.reviewRole.id,
          candidateId: cand.candidateId,
          sessionId: null,
          prompt: "inspect",
          model: "gpt-5.3-codex",
          effort: reqEffort,
        });
        const job = queue.submit({
          taskId: ctx.task.id,
          roundId: ctx.round.id,
          backend: CODEX_BACKEND_ID,
          backendVersion: CODEX_BACKEND_VERSION,
          requestId: `q-${scen}`,
          agentRequestId: ar.id,
        });
        await queue.startNext();
        const done = await waitFor(() => queue.get(job.id), (j) => j.state === "succeeded");
        assert.equal(done.state, "succeeded");
        const attempt = providerStore.getAttempt(job.id, 1);
        assert.equal(attempt?.actualEffort, expectedActual, `scenario ${scen} actualEffort`);
        assert.ok(done.runId);
        const evidencePath = join(ctx.store.dataPath, "runs", done.runId, "effort-evidence.json");
        assert.equal(existsSync(evidencePath), true, `scenario ${scen} effort-evidence.json`);
        const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as Record<string, unknown>;
        assert.equal(evidence.source, expectedSource);
        assert.equal(evidence.actualEffort, expectedActual);
        if (scen === "rollout-mismatch" || scen === "rollout-via-thread-read") {
          assert.equal(evidence.evidenceLevel, "local_runtime_effective");
        }
      } finally {
        await queue.close();
        await codex.close();
        ctx.store.close();
        rmSync(ctx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  } finally {
    if (prevCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = prevCodexHome;
    }
  }
});

test("round-010: extractTurnActualEfforts detects same-message field conflict and rejects unspecified", () => {
  const conflict = extractTurnActualEfforts({
    turn: { id: "t-1", effort: "high", reasoningEffort: "low" },
  });
  assert.equal(conflict.conflict, true);
  assert.deepEqual(conflict.efforts.sort(), ["high", "low"]);

  const unspecified = extractTurnActualEfforts({
    turn: { id: "t-1", effort: "unspecified" },
  });
  assert.equal(unspecified.invalid, true);
  assert.deepEqual(unspecified.efforts, []);

  const rolloutUnspecified = parseCodexRolloutTurnEffort(
    [
      JSON.stringify({ type: "session_meta", payload: { id: "thr-1" } }),
      JSON.stringify({ type: "turn_context", payload: { turn_id: "t-1", effort: "unspecified" } }),
    ].join("\n"),
    { threadId: "thr-1", turnId: "t-1" },
  );
  assert.equal(rolloutUnspecified.status, "invalid");
  assert.equal(rolloutUnspecified.effort, null);
});
