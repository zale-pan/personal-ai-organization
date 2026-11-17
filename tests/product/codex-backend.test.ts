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
  JsonRpcLineParser,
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

const FIXTURE = resolve("tests/product/fixtures/codex-app-server.ts");

function testBase(): string {
  return realpathSync(process.env.PA_TEST_ROOT ? resolve(process.env.PA_TEST_ROOT) : tmpdir());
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
    rmSync(ctx.root, { recursive: true, force: true });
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
    rmSync(ctx.root, { recursive: true, force: true });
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
    rmSync(ctx.root, { recursive: true, force: true });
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
      rmSync(ctx.root, { recursive: true, force: true });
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
      rmSync(ctx.root, { recursive: true, force: true });
    }
  }

  // 2) Cancel: clean interrupt confirms cancelled; ack-only interrupt enters interrupted_unknown
  for (const scenario of ["interrupt-clean", "interrupt-ack-only"] as const) {
    const ctx = setupWorkspace(scenario);
    const codex = makeBackend(ctx.store, scenario, undefined, { requestTimeoutMs: 600 });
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
      rmSync(ctx.root, { recursive: true, force: true });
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
      rmSync(ctx.root, { recursive: true, force: true });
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
    rmSync(eqCtx.root, { recursive: true, force: true });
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
        .map((l) => JSON.parse(l) as { method?: string });
      assert.equal(events.filter((e) => e.method === "turn/start").length, 1);
      const interrupts = events.filter((e) => e.method === "turn/interrupt").length;
      assert.ok(interrupts >= 1 && interrupts <= 2, `expected 1..2 bounded turn/interrupt, got ${interrupts}`);
      assert.equal(await readWriteLease(ctx.store), null);
    } finally {
      await queue.close();
      await codex.close();
      ctx.store.close();
      rmSync(ctx.root, { recursive: true, force: true });
    }
  }
});
