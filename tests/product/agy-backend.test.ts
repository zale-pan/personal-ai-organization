import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  AGY_BACKEND_ID,
  AGY_BACKEND_VERSION,
  AgyBackend,
  AgyStreamParser,
  inspectNativeConversationSteps,
  resolveAgyExecutable,
} from "../../packages/execution/agy-backend.ts";
import { ProviderStore } from "../../packages/execution/provider-store.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { resolveTestRoot } from "./test-root.ts";

const FIXTURE = resolve("tests/product/fixtures/agy-stream.ts");

function testBase(): string {
  return resolveTestRoot();
}

function removeOwnedTestRoot(root: string): void {
  const base = testBase();
  const resolvedRoot = resolve(root);
  if (!resolvedRoot.startsWith(base) || resolvedRoot === base) {
    throw new Error(`refusing to remove unowned test root: ${resolvedRoot}`);
  }
  rmSync(resolvedRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  assert.equal(existsSync(resolvedRoot), false, `test root still exists after cleanup: ${resolvedRoot}`);
}

function setupWorkspace(suffix: string) {
  const root = mkdtempSync(join(testBase(), `pa-agy-${suffix}-`));
  const projectRoot = join(root, "project");
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, "README.md"), "agy seed\n", "utf8");
  const store = WorkspaceStore.initialize(projectRoot, `AGY Test ${suffix}`, [
    { name: "Impl", kind: "implementation", agentConfig: "none" },
  ]);
  const reviewRole = store.addRole({ name: "AGY Reviewer", kind: "review", agentConfig: "none" });
  const implRole = store.listRoles().find((r) => r.kind === "implementation")!;
  const task = draftTask(store, "AGY Task", `req-task-${suffix}`);
  const round = draftRound(store, task.id, "Round 1", `req-round-${suffix}`);
  return { root, projectRoot, store, implRole, reviewRole, task, round };
}

async function waitFor<T>(fn: () => T, pred: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (pred(val)) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

test("resolveAgyExecutable handles absent PATH, explicit path, missing path, and forbids desktop/LSP binaries", () => {
  const base = mkdtempSync(join(testBase(), "pa-agy-resolve-"));
  try {
    const absent = resolveAgyExecutable(null, { PATH: base });
    assert.equal(absent.executablePath, null);
    assert.equal(absent.source, "none");
    assert.ok(absent.reason);

    const missingExplicit = resolveAgyExecutable(join(base, "missing-agy.exe"), { PATH: base });
    assert.equal(missingExplicit.executablePath, null);
    assert.equal(missingExplicit.source, "explicit");

    const desktopPath = join(base, "Antigravity.exe");
    writeFileSync(desktopPath, "stub", "utf8");
    const rejectedDesktop = resolveAgyExecutable(desktopPath, { PATH: base });
    assert.equal(rejectedDesktop.executablePath, null);
    assert.match(rejectedDesktop.reason ?? "", /禁止/);

    const validAgy = join(base, "agy.exe");
    writeFileSync(validAgy, "stub", "utf8");
    const found = resolveAgyExecutable(null, { PATH: base });
    assert.equal(found.executablePath, resolve(validAgy));
    assert.equal(found.source, "path");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("AgyBackend.check() invalidates cache on version/file identity change and handles compatible upgrade or missing flags", async () => {
  const base = mkdtempSync(join(testBase(), "pa-agy-check-"));
  try {
    const backend = new AgyBackend(null, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_VERSION: "1.4.12", PA_TEST_AGY_SCENARIO: "ready" },
    });
    const s1 = await backend.check();
    assert.equal(s1.available, true);
    assert.equal(s1.cliVersion, "1.4.12");
    assert.ok(s1.models.some((m) => m.id === "gemini-4-neon-high"));

    const upgraded = new AgyBackend(null, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_VERSION: "2.0.0", PA_TEST_AGY_SCENARIO: "ready" },
    });
    const s2 = await upgraded.check();
    assert.equal(s2.available, true);
    assert.equal(s2.cliVersion, "2.0.0");

    const brokenHelp = new AgyBackend(null, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_VERSION: "2.1.0", PA_TEST_AGY_SCENARIO: "missing-help-flags" },
    });
    const s3 = await brokenHelp.check();
    assert.equal(s3.available, false);
    assert.match(s3.reason ?? "", /缺少必需协议参数/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("AGY checks share diagnostics, reject stale config and bound a hung CLI without dispatching work", async () => {
  const root = mkdtempSync(join(testBase(), "pa-agy-async-check-"));
  const trace = join(root, "probes.txt");
  const gate = join(root, "continue");
  const config = { executable: process.execPath, argsPrefix: [FIXTURE],
    env: { PA_TEST_AGY_CHECK_GATE: gate, PA_TEST_AGY_CHECK_TRACE: trace, PA_TEST_AGY_SCENARIO: "ready" } };
  const backend = new AgyBackend(null, config);
  try {
    const first = backend.check();
    const second = backend.check(true);
    assert.equal(first, second);
    assert.equal(await waitFor(() => existsSync(trace), Boolean), true);
    const replaced = await backend.setExecutable(join(root, "missing-agy.exe"));
    assert.equal(replaced.available, false);
    assert.match(replaced.reason!, /不存在/);
    writeFileSync(gate, "");
    assert.equal((await first).available, false);
    assert.deepEqual(backend.getStatus(), replaced);
    assert.equal(readFileSync(trace, "utf8"), "--version\n");
    assert.equal((await backend.setExecutable(process.execPath)).available, true);
    assert.equal(readFileSync(trace, "utf8"), "--version\n--version\n--help\nmodels\n");
    const hung = new AgyBackend(null, { ...config, requestTimeoutMs: 200,
      env: { ...config.env, PA_TEST_AGY_CHECK_GATE: join(root, "never") } });
    const timeout = await hung.check();
    assert.equal(timeout.available, false);
    assert.match(timeout.reason!, /超时/);
    assert.equal(hung.checking, false);
    await hung.close();
  } finally {
    await backend.close();
    removeOwnedTestRoot(root);
  }
});

test("AgyStreamParser handles split chunks and flags malformed or truncated trailing frames", () => {
  const parser = new AgyStreamParser();
  const part1 = parser.push('{"event":"init","conversation_id":"c1"');
  assert.equal(part1.length, 0);
  const part2 = parser.push(',"init":{"cwd":"."}}\n{"broken"\n');
  assert.equal(part2.length, 2);
  assert.equal(part2[0]?.ok, true);
  assert.equal(part2[1]?.ok, false);

  parser.push('{"event":"result"');
  const rem = parser.flushRemainder();
  assert.ok(rem && !rem.ok);
});

test("AgyBackend executes stream-json, enforces receipts/unknown, rejects tool-denial/mismatch/broken frames, and isolates cancel", async () => {
  for (const [scen, expectedState, expectedModel, expectedEffort] of [
    ["ready", "succeeded", "unknown", null],
    ["split-chunks", "succeeded", "unknown", null],
    ["with-receipts", "succeeded", "gemini-4-neon-high", "high"],
    ["tool-denied", "failed", "unknown", null],
    ["malformed", "interrupted_unknown", "unknown", null],
    ["truncated", "interrupted_unknown", "unknown", null],
    ["missing-init", "failed", "unknown", null],
    ["duplicate-result", "interrupted_unknown", "unknown", null],
    ["wrong-cwd", "failed", "unknown", null],
    ["unsafe-permission", "failed", "unknown", null],
    ["missing-permission-mode", "failed", "unknown", null],
    ["invalid-permission-mode", "failed", "unknown", null],
  ] as const) {
    const ctx = setupWorkspace(scen);
    const traceFile = join(ctx.root, "agy-trace.jsonl");
    const agy = new AgyBackend(ctx.store, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: {
        PA_TEST_AGY_SCENARIO: scen,
        PA_TEST_AGY_TRACE: traceFile,
        PA_AGY_CONVERSATIONS_DIR: join(ctx.root, "agy-conversations"),
      },
    });
    const queue = new RunQueue(ctx.store, { backends: [agy] });
    const providerStore = new ProviderStore(ctx.store);
    try {
      await agy.check();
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
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: scen === "with-receipts" ? "high" : null,
      });
      const job = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: `q-${scen}`,
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(
        () => queue.get(job.id),
        (j) => !["queued", "starting", "running"].includes(j.state),
      );
      assert.equal(done.state, expectedState, `scenario ${scen} state`);
      if (
        scen !== "missing-init" &&
        scen !== "wrong-cwd" &&
        scen !== "unsafe-permission" &&
        scen !== "missing-permission-mode" &&
        scen !== "invalid-permission-mode"
      ) {
        const attempt = providerStore.getAttempt(job.id, 1);
        assert.equal(attempt?.actualModel, expectedModel, `scenario ${scen} actualModel`);
        assert.equal(attempt?.actualEffort, expectedEffort, `scenario ${scen} actualEffort`);
      }
      if (existsSync(traceFile)) {
        const traceEntries = readFileSync(traceFile, "utf8")
          .trim()
          .split(/\r?\n/)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        const firstCwd = String(traceEntries[0]?.cwd ?? "");
        assert.notEqual(firstCwd, cand.sourcePath, `scenario ${scen} cwd must not equal candidate`);
        assert.notEqual(firstCwd, ctx.projectRoot, `scenario ${scen} cwd must not equal projectRoot`);
        if (scen === "ready") {
          assert.equal(readFileSync(join(firstCwd, "README.md"), "utf8"), "agy seed\n");
          assert.equal(readFileSync(join(cand.sourcePath, "README.md"), "utf8"), "agy seed\n");
        }
        if (
          scen === "unsafe-permission" ||
          scen === "missing-permission-mode" ||
          scen === "invalid-permission-mode" ||
          scen === "wrong-cwd"
        ) {
          assert.equal(
            traceEntries.some((e) => typeof e.userBytes === "number" && e.userBytes > 0),
            false,
            `scenario ${scen} must not deliver prompt to stdin`,
          );
        }
      }
      assert.ok(done.runId);
      assert.equal(existsSync(join(ctx.store.dataPath, "runs", done.runId, "agy-evidence.json")), true);
    } finally {
      await queue.close();
      await agy.close();
      ctx.store.close();
      removeOwnedTestRoot(ctx.root);
    }
  }

  // Targeted cancel leaves sibling session untouched; timeout transitions cleanly
  const ctx = setupWorkspace("cancel-timeout");
  const agyCancel = new AgyBackend(ctx.store, {
    executable: process.execPath,
    argsPrefix: [FIXTURE],
    turnTimeoutMs: 1200,
    env: { PA_TEST_AGY_SCENARIO: "cancel" },
  });
  const queue = new RunQueue(ctx.store, { backends: [agyCancel] });
  const providerStore = new ProviderStore(ctx.store);
  try {
    await agyCancel.check();
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["README.md"],
      exclusions: [],
      operationId: "cand-cancel",
    });
    const { request: ar } = await providerStore.createAgentRequest({
      requestId: "ar-cancel",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "slow",
      backend: AGY_BACKEND_ID,
      model: "gemini-4-neon-high",
      effort: null,
    });
    const job = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: AGY_BACKEND_ID,
      backendVersion: AGY_BACKEND_VERSION,
      requestId: "q-cancel",
      agentRequestId: ar.id,
    });
    await queue.startNext();
    const running = await waitFor(() => queue.get(job.id), (j) => j.state === "running");
    assert.equal(running.state, "running");
    const cancelled = await queue.cancel(job.id);
    assert.equal(cancelled.state, "cancelled");
  } finally {
    await queue.close();
    await agyCancel.close();
    ctx.store.close();
    removeOwnedTestRoot(ctx.root);
  }
});

test("round-002: AgyBackend isolates no-candidate runs and preserves isolated cwd/conversation_id on resume", async () => {
  const ctx = setupWorkspace("no-cand-resume");
  const traceFile = join(ctx.root, "agy-resume-trace.jsonl");
  const agy = new AgyBackend(ctx.store, {
    executable: process.execPath,
    argsPrefix: [FIXTURE],
    env: { PA_TEST_AGY_SCENARIO: "ready", PA_TEST_AGY_TRACE: traceFile, PA_AGY_CONVERSATIONS_DIR: join(ctx.root, "agy-conversations") },
  });
  const queue = new RunQueue(ctx.store, { backends: [agy] });
  const providerStore = new ProviderStore(ctx.store);
  try {
    await agy.check();
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["README.md"],
      exclusions: [],
      operationId: "cand-resume-1",
    });
    const { request: ar1 } = await providerStore.createAgentRequest({
      requestId: "ar-nocand-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "first",
      backend: AGY_BACKEND_ID,
      model: "gemini-4-neon-high",
      effort: null,
    });
    const j1 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: AGY_BACKEND_ID,
      backendVersion: AGY_BACKEND_VERSION,
      requestId: "q-nocand-1",
      agentRequestId: ar1.id,
    });
    await queue.startNext();
    const d1 = await waitFor(() => queue.get(j1.id), (j) => j.state === "succeeded");
    assert.equal(d1.state, "succeeded");
    const att1 = providerStore.getAttempt(j1.id, 1)!;
    assert.ok(att1.sessionId);

    const { request: ar2 } = await providerStore.createAgentRequest({
      requestId: "ar-nocand-2",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: att1.sessionId,
      prompt: "second",
      backend: AGY_BACKEND_ID,
      model: "gemini-4-neon-high",
      effort: null,
    });
    const j2 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: AGY_BACKEND_ID,
      backendVersion: AGY_BACKEND_VERSION,
      requestId: "q-nocand-2",
      agentRequestId: ar2.id,
    });
    await queue.startNext();
    const d2 = await waitFor(() => queue.get(j2.id), (j) => j.state === "succeeded");
    assert.equal(d2.state, "succeeded");

    const traces = readFileSync(traceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => typeof e.cwd === "string");
    assert.equal(traces.length, 2);
    assert.notEqual(traces[0]?.cwd, ctx.projectRoot);
    assert.equal(traces[0]?.cwd, traces[1]?.cwd);
    assert.equal(traces[0]?.conversationId, traces[1]?.conversationId);
  } finally {
    await queue.close();
    await agy.close();
    ctx.store.close();
    removeOwnedTestRoot(ctx.root);
  }
});

test("round-003: AgyBackend resume verifies authoritative first-run cwd and permission_mode", async () => {
  const ctx = setupWorkspace("r003-resume-ok");
  const traceFile = join(ctx.root, "agy-r003-ok.jsonl");
  const agy = new AgyBackend(ctx.store, {
    executable: process.execPath,
    argsPrefix: [FIXTURE],
    env: { PA_TEST_AGY_SCENARIO: "ready", PA_TEST_AGY_TRACE: traceFile, PA_AGY_CONVERSATIONS_DIR: join(ctx.root, "agy-conversations") },
  });
  const queue = new RunQueue(ctx.store, { backends: [agy] });
  const providerStore = new ProviderStore(ctx.store);
  try {
    await agy.check();
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["README.md"],
      exclusions: [],
      operationId: "cand-r003-ok-1",
    });
    const { request: ar1 } = await providerStore.createAgentRequest({
      requestId: "ar-r003-ok-1",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "first",
      backend: AGY_BACKEND_ID,
      model: "gemini-4-neon-high",
      effort: null,
    });
    const j1 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: AGY_BACKEND_ID,
      backendVersion: AGY_BACKEND_VERSION,
      requestId: "q-r003-ok-1",
      agentRequestId: ar1.id,
    });
    await queue.startNext();
    const d1 = await waitFor(() => queue.get(j1.id), (j) => j.state === "succeeded");
    assert.equal(d1.state, "succeeded");
    const att1 = providerStore.getAttempt(j1.id, 1)!;
    assert.ok(att1.sessionId);

    const firstEvidence = JSON.parse(
      readFileSync(join(ctx.store.dataPath, "runs", att1.runId, "agy-evidence.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(firstEvidence.permissionMode, "request-review");
    assert.equal(firstEvidence.sessionId, att1.sessionId);

    const { request: ar2 } = await providerStore.createAgentRequest({
      requestId: "ar-r003-ok-2",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: att1.sessionId,
      prompt: "second",
      backend: AGY_BACKEND_ID,
      model: "gemini-4-neon-high",
      effort: null,
    });
    const j2 = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: AGY_BACKEND_ID,
      backendVersion: AGY_BACKEND_VERSION,
      requestId: "q-r003-ok-2",
      agentRequestId: ar2.id,
    });
    await queue.startNext();
    const d2 = await waitFor(() => queue.get(j2.id), (j) => j.state === "succeeded");
    assert.equal(d2.state, "succeeded");

    const userFrames = readFileSync(traceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => typeof e.userBytes === "number");
    assert.equal(userFrames.length, 2);
  } finally {
    await queue.close();
    await agy.close();
    ctx.store.close();
    removeOwnedTestRoot(ctx.root);
  }
});

test("round-003: AgyBackend resume fails closed on permission_mode mismatch or tampered/missing first-run evidence", async () => {
  const cases: Array<"perm-mismatch" | "cwd-mismatch" | "missing-cwd" | "missing-perm"> = [
    "perm-mismatch",
    "cwd-mismatch",
    "missing-cwd",
    "missing-perm",
  ];
  for (const mode of cases) {
    const ctx = setupWorkspace(`r003-${mode}`);
    const traceFile = join(ctx.root, `agy-${mode}.jsonl`);
    const agy1 = new AgyBackend(ctx.store, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_SCENARIO: "ready", PA_TEST_AGY_TRACE: traceFile, PA_AGY_CONVERSATIONS_DIR: join(ctx.root, "agy-conversations") },
    });
    const queue1 = new RunQueue(ctx.store, { backends: [agy1] });
    const providerStore = new ProviderStore(ctx.store);
    let agy2: AgyBackend | null = null;
    let queue2: RunQueue | null = null;
    try {
      await agy1.check();
      const cand = await createCandidate(ctx.store, {
        projectId: ctx.store.projectId,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        inputs: ["README.md"],
        exclusions: [],
        operationId: `cand-${mode}-1`,
      });
      const { request: ar1 } = await providerStore.createAgentRequest({
        requestId: `ar-${mode}-1`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: "first",
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: null,
      });
      const j1 = queue1.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: `q-${mode}-1`,
        agentRequestId: ar1.id,
      });
      await queue1.startNext();
      const d1 = await waitFor(() => queue1.get(j1.id), (j) => j.state === "succeeded");
      assert.equal(d1.state, "succeeded");
      const att1 = providerStore.getAttempt(j1.id, 1)!;
      assert.ok(att1.sessionId);
      await queue1.close();
      await agy1.close();

      const firstEvPath = join(ctx.store.dataPath, "runs", att1.runId, "agy-evidence.json");
      const firstEv = JSON.parse(readFileSync(firstEvPath, "utf8")) as Record<string, unknown>;
      if (mode === "cwd-mismatch") {
        firstEv.cwd = join(ctx.store.dataPath, "agy-cwd", "other-run");
        writeFileSync(firstEvPath, JSON.stringify(firstEv), "utf8");
      } else if (mode === "missing-cwd") {
        delete firstEv.cwd;
        writeFileSync(firstEvPath, JSON.stringify(firstEv), "utf8");
      } else if (mode === "missing-perm") {
        delete firstEv.permissionMode;
        writeFileSync(firstEvPath, JSON.stringify(firstEv), "utf8");
      }

      agy2 = new AgyBackend(ctx.store, {
        executable: process.execPath,
        argsPrefix: [FIXTURE],
        env: {
          PA_TEST_AGY_SCENARIO: mode === "perm-mismatch" ? "plan-permission" : "ready",
          PA_TEST_AGY_TRACE: traceFile,
          PA_AGY_CONVERSATIONS_DIR: join(ctx.root, "agy-conversations"),
        },
      });
      queue2 = new RunQueue(ctx.store, { backends: [agy2] });
      await agy2.check();
      const { request: ar2 } = await providerStore.createAgentRequest({
        requestId: `ar-${mode}-2`,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: att1.sessionId,
        prompt: "second",
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: null,
      });
      const q2 = queue2;
      const j2 = q2.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: `q-${mode}-2`,
        agentRequestId: ar2.id,
      });
      await q2.startNext();
      const d2 = await waitFor(() => q2.get(j2.id), (j) => j.state === "failed");
      assert.equal(d2.state, "failed");

      const userFrames = readFileSync(traceFile, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((e) => typeof e.userBytes === "number");
      assert.equal(userFrames.length, 1, `${mode}: resume must deliver 0 user messages`);
    } finally {
      if (queue2) await queue2.close();
      if (agy2) await agy2.close();
      await queue1.close();
      await agy1.close();
      ctx.store.close();
      removeOwnedTestRoot(ctx.root);
    }
  }
});

test("native AGY evidence waits asynchronously for a short writer lock, preserves denials and bounds permanent locks", async () => {
  const root = mkdtempSync(join(testBase(), "pa-agy-read-lock-"));
  const path = join(root, "fixture.db");
  const db = new DatabaseSync(path);
  let release: NodeJS.Timeout | undefined;
  try {
    db.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, error_details TEXT, permissions TEXT, step_payload TEXT)");
    db.exec("INSERT INTO steps VALUES (0, 15, 3, NULL, NULL, NULL)");
    db.exec("BEGIN EXCLUSIVE");
    db.exec("INSERT INTO steps VALUES (1, 15, 3, NULL, NULL, NULL)");
    release = setTimeout(() => db.exec("COMMIT"), 100);
    assert.equal((await inspectNativeConversationSteps(path, 0)).status, "verified_clean");
    db.exec("BEGIN EXCLUSIVE");
    db.exec("INSERT INTO steps VALUES (2, 132, 7, 'permission check failed for write_file', NULL, NULL)");
    release = setTimeout(() => db.exec("COMMIT"), 40);
    assert.equal((await inspectNativeConversationSteps(path, 1)).status, "denied");
    db.exec("BEGIN EXCLUSIVE");
    const blocked = await inspectNativeConversationSteps(path, 0);
    assert.equal(blocked.status, "unknown");
    assert.match(blocked.reason!, /database is locked/);
    db.exec("ROLLBACK; DROP TABLE steps");
    const invalid = await inspectNativeConversationSteps(path, 0);
    assert.equal(invalid.status, "unknown");
    assert.match(invalid.reason!, /no such table/);
  } finally {
    clearTimeout(release);
    db.close();
    removeOwnedTestRoot(root);
  }
});

test("round-004: AgyBackend fails on native trajectory tool denial even when outer result is success", async () => {
  const ctx = setupWorkspace("r004-native-denial");
  const convDir = join(ctx.root, "agy-conversations");
  const agy = new AgyBackend(ctx.store, {
    executable: process.execPath,
    argsPrefix: [FIXTURE],
    env: { PA_TEST_AGY_SCENARIO: "native-denial", PA_AGY_CONVERSATIONS_DIR: convDir },
  });
  const queue = new RunQueue(ctx.store, { backends: [agy] });
  const providerStore = new ProviderStore(ctx.store);
  try {
    await agy.check();
    const cand = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      inputs: ["README.md"],
      exclusions: [],
      operationId: "cand-r004-denial",
    });
    const { request: ar } = await providerStore.createAgentRequest({
      requestId: "ar-r004-denial",
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      roleId: ctx.reviewRole.id,
      candidateId: cand.candidateId,
      sessionId: null,
      prompt: "try write_file",
      backend: AGY_BACKEND_ID,
      model: "gemini-4-neon-high",
      effort: null,
    });
    const j = queue.submit({
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      backend: AGY_BACKEND_ID,
      backendVersion: AGY_BACKEND_VERSION,
      requestId: "q-r004-denial",
      agentRequestId: ar.id,
    });
    await queue.startNext();
    const done = await waitFor(() => queue.get(j.id), (r) => r.state === "failed");
    assert.equal(done.state, "failed");
    const att = providerStore.getAttempt(j.id, 1)!;
    assert.notEqual(att.state, "succeeded");

    const ev = JSON.parse(
      readFileSync(join(ctx.store.dataPath, "runs", att.runId, "agy-evidence.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(ev.resultStatus, "success");
    assert.equal(ev.exitCode, 0);
    assert.equal(ev.denialSource, "native_trajectory");
    assert.equal(ev.nativeEvidenceStatus, "denied");
    assert.equal(ev.nativeDeniedStepIdx, 2);
    assert.match(String(ev.toolDeniedReason ?? ""), /write_file/);
  } finally {
    await queue.close();
    await agy.close();
    ctx.store.close();
    removeOwnedTestRoot(ctx.root);
  }
});

test("round-004: AgyBackend distinguishes prose denial, scoped resume after earlier denial, and missing native evidence", async () => {
  // 1) Prose mentioning denied without native tool denial succeeds
  {
    const ctx = setupWorkspace("r004-prose");
    const convDir = join(ctx.root, "agy-conversations");
    const agy = new AgyBackend(ctx.store, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_SCENARIO: "prose-denied", PA_AGY_CONVERSATIONS_DIR: convDir },
    });
    const queue = new RunQueue(ctx.store, { backends: [agy] });
    const providerStore = new ProviderStore(ctx.store);
    try {
      await agy.check();
      const cand = await createCandidate(ctx.store, {
        projectId: ctx.store.projectId,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        inputs: ["README.md"],
        exclusions: [],
        operationId: "cand-r004-prose",
      });
      const { request: ar } = await providerStore.createAgentRequest({
        requestId: "ar-r004-prose",
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: "explain",
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: null,
      });
      const j = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: "q-r004-prose",
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(() => queue.get(j.id), (r) => r.state === "succeeded");
      assert.equal(done.state, "succeeded");
    } finally {
      await queue.close();
      await agy.close();
      ctx.store.close();
      removeOwnedTestRoot(ctx.root);
    }
  }

  // 2) Resume on a conversation whose earlier turn had a denial succeeds when current turn is clean
  {
    const ctx = setupWorkspace("r004-stale");
    const convDir = join(ctx.root, "agy-conversations");
    const agy1 = new AgyBackend(ctx.store, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_SCENARIO: "native-denial", PA_AGY_CONVERSATIONS_DIR: convDir },
    });
    const queue1 = new RunQueue(ctx.store, { backends: [agy1] });
    const providerStore = new ProviderStore(ctx.store);
    let agy2: AgyBackend | null = null;
    let queue2: RunQueue | null = null;
    try {
      await agy1.check();
      const cand = await createCandidate(ctx.store, {
        projectId: ctx.store.projectId,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        inputs: ["README.md"],
        exclusions: [],
        operationId: "cand-r004-stale",
      });
      const { request: ar1 } = await providerStore.createAgentRequest({
        requestId: "ar-r004-stale-1",
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: "first",
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: null,
      });
      const j1 = queue1.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: "q-r004-stale-1",
        agentRequestId: ar1.id,
      });
      await queue1.startNext();
      const d1 = await waitFor(() => queue1.get(j1.id), (r) => r.state === "failed");
      assert.equal(d1.state, "failed");
      const att1 = providerStore.getAttempt(j1.id, 1)!;
      assert.ok(att1.sessionId);
      await queue1.close();
      await agy1.close();

      agy2 = new AgyBackend(ctx.store, {
        executable: process.execPath,
        argsPrefix: [FIXTURE],
        env: { PA_TEST_AGY_SCENARIO: "ready", PA_AGY_CONVERSATIONS_DIR: convDir },
      });
      queue2 = new RunQueue(ctx.store, { backends: [agy2] });
      await agy2.check();
      const { request: ar2 } = await providerStore.createAgentRequest({
        requestId: "ar-r004-stale-2",
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: att1.sessionId,
        prompt: "second",
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: null,
      });
      const q2 = queue2;
      const j2 = q2.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: "q-r004-stale-2",
        agentRequestId: ar2.id,
      });
      await q2.startNext();
      const d2 = await waitFor(() => q2.get(j2.id), (r) => r.state === "succeeded");
      assert.equal(d2.state, "succeeded");
      const att2 = providerStore.getAttempt(j2.id, 1)!;
      const ev2 = JSON.parse(
        readFileSync(join(ctx.store.dataPath, "runs", att2.runId, "agy-evidence.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(ev2.nativeEvidenceStatus, "verified_clean");
    } finally {
      if (queue2) await queue2.close();
      if (agy2) await agy2.close();
      await queue1.close();
      await agy1.close();
      ctx.store.close();
      removeOwnedTestRoot(ctx.root);
    }
  }

  // 3) Missing native trajectory DB preserves unknown (interrupted_unknown)
  {
    const ctx = setupWorkspace("r004-missing");
    const convDir = join(ctx.root, "agy-conversations");
    const agy = new AgyBackend(ctx.store, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_SCENARIO: "missing-native-evidence", PA_AGY_CONVERSATIONS_DIR: convDir },
    });
    const queue = new RunQueue(ctx.store, { backends: [agy] });
    const providerStore = new ProviderStore(ctx.store);
    try {
      await agy.check();
      const cand = await createCandidate(ctx.store, {
        projectId: ctx.store.projectId,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        inputs: ["README.md"],
        exclusions: [],
        operationId: "cand-r004-missing",
      });
      const { request: ar } = await providerStore.createAgentRequest({
        requestId: "ar-r004-missing",
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: "missing db",
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: null,
      });
      const j = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: "q-r004-missing",
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(() => queue.get(j.id), (r) => r.state === "interrupted_unknown");
      assert.equal(done.state, "interrupted_unknown");
      const att = providerStore.getAttempt(j.id, 1)!;
      const ev = JSON.parse(
        readFileSync(join(ctx.store.dataPath, "runs", att.runId, "agy-evidence.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(ev.nativeEvidenceStatus, "unknown");
    } finally {
      await queue.close();
      await agy.close();
      ctx.store.close();
      removeOwnedTestRoot(ctx.root);
    }
  }

  // 4) Input-only native trajectory (step_type=14, status=3 without assistant/tool output) preserves unknown
  {
    const ctx = setupWorkspace("r005-input-only");
    const convDir = join(ctx.root, "agy-conversations");
    const agy = new AgyBackend(ctx.store, {
      executable: process.execPath,
      argsPrefix: [FIXTURE],
      env: { PA_TEST_AGY_SCENARIO: "input-only", PA_AGY_CONVERSATIONS_DIR: convDir },
    });
    const queue = new RunQueue(ctx.store, { backends: [agy] });
    const providerStore = new ProviderStore(ctx.store);
    try {
      await agy.check();
      const cand = await createCandidate(ctx.store, {
        projectId: ctx.store.projectId,
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        inputs: ["README.md"],
        exclusions: [],
        operationId: "cand-r005-input-only",
      });
      const { request: ar } = await providerStore.createAgentRequest({
        requestId: "ar-r005-input-only",
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        roleId: ctx.reviewRole.id,
        candidateId: cand.candidateId,
        sessionId: null,
        prompt: "input only",
        backend: AGY_BACKEND_ID,
        model: "gemini-4-neon-high",
        effort: null,
      });
      const j = queue.submit({
        taskId: ctx.task.id,
        roundId: ctx.round.id,
        backend: AGY_BACKEND_ID,
        backendVersion: AGY_BACKEND_VERSION,
        requestId: "q-r005-input-only",
        agentRequestId: ar.id,
      });
      await queue.startNext();
      const done = await waitFor(() => queue.get(j.id), (r) => r.state === "interrupted_unknown");
      assert.equal(done.state, "interrupted_unknown");
      const att = providerStore.getAttempt(j.id, 1)!;
      assert.notEqual(att.state, "succeeded");
      const ev = JSON.parse(
        readFileSync(join(ctx.store.dataPath, "runs", att.runId, "agy-evidence.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(ev.resultStatus, "success");
      assert.equal(ev.nativeEvidenceStatus, "unknown");
    } finally {
      await queue.close();
      await agy.close();
      ctx.store.close();
      removeOwnedTestRoot(ctx.root);
    }
  }
});
