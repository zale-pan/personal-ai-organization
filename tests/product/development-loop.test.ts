import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import type {
  DevelopmentApplyHookContext,
  DevelopmentApplyStage,
} from "../../packages/collaboration/contracts.ts";
import { buildIndependentReviewPrompt, parseReviewVerdict } from "../../packages/collaboration/development-loop.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { readWriteLease } from "../../packages/workspace/write-lease.ts";
import { resolveTestRoot } from "./test-root.ts";

const FIXTURE_SCRIPT = resolve("tests/product/fixtures/codex-app-server.ts");
const DSH_FIXTURE_SCRIPT = resolve("tests/product/fixtures/dsh-runtime.ts");
const AGY_FIXTURE_SCRIPT = resolve("tests/product/fixtures/agy-stream.ts");

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function createDevHarness(options: {
  initialFiles?: Record<string, string>;
  checkScriptBody?: string;
  codexScenario?: string;
  dshScenario?: string;
  agyScenario?: string;
  agyProposalFile?: string;
  implBackend?: "codex-app-server" | "deepseek-harness" | "agy";
  reviewBackend?: "codex-app-server" | "agy";
  customReviewReply?: string;
  onDevelopmentApplyStage?: (
    stage: DevelopmentApplyStage,
    context: DevelopmentApplyHookContext,
  ) => void | Promise<void>;
  onDevelopmentClosureStage?: (
    stage: "permission_closed" | "summary_committed" | "references_released",
    context: { roundId: string; operationId: string; taskId: string; candidateId: string },
  ) => void | Promise<void>;
} = {}) {
  const testRoot = resolveTestRoot();
  const baseDir = mkdtempSync(join(testRoot, "pa-dev-loop-test-"));
  const root = join(baseDir, "workspace");
  const tracePath = join(baseDir, "codex-trace.jsonl");
  mkdirSync(root, { recursive: true });

  const initialFiles = options.initialFiles ?? { "input.txt": "alpha\n" };
  for (const [rel, content] of Object.entries(initialFiles)) {
    writeFileSync(join(root, rel), content, "utf8");
  }

  const checkScript = join(baseDir, "check.mjs");
  writeFileSync(
    checkScript,
    options.checkScriptBody ??
      `import fs from "node:fs";
const v = fs.readFileSync("input.txt", "utf8").trim();
if (v !== "alpha-verified") {
  console.error("expected alpha-verified, got " + v);
  process.exit(1);
}
console.log("check-ok");
`,
    "utf8",
  );

  const scenario = options.codexScenario ?? "ready";
  let appServerArgs = [FIXTURE_SCRIPT, scenario, tracePath];
  if (options.customReviewReply !== undefined) {
    const customAppServer = join(baseDir, "custom-app-server.mjs");
    writeFileSync(
      customAppServer,
      `import { spawn } from "node:child_process";
import readline from "node:readline";
const REVIEW_REPLY = ${JSON.stringify(options.customReviewReply)};
const child = spawn(process.execPath, [${JSON.stringify(FIXTURE_SCRIPT)}, "ready", ${JSON.stringify(tracePath)}], {
  stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.pipe(process.stderr);
child.on("exit", (code) => process.exit(code ?? 0));
let replaceVerifyReply = false;
const inRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
inRl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if (msg.method === "turn/start") {
      const prompt = String((msg.params?.input?.[0]?.text) || "");
      replaceVerifyReply = prompt.startsWith("[Independent Read-Only Verification Review]");
    }
  } catch {}
  child.stdin.write(line + "\\n");
});
const outRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
outRl.on("line", (line) => {
  if (!line.trim()) return;
  if (replaceVerifyReply) {
    try {
      const obj = JSON.parse(line);
      if (obj.method === "item/agentMessage/delta" && obj.params) {
        obj.params.delta = REVIEW_REPLY;
        process.stdout.write(JSON.stringify(obj) + "\\n");
        return;
      }
      if (obj.method === "item/completed" && obj.params?.item?.type === "agentMessage") {
        obj.params.item.text = REVIEW_REPLY;
        process.stdout.write(JSON.stringify(obj) + "\\n");
        return;
      }
    } catch {}
  }
  process.stdout.write(line + "\\n");
});
`,
      "utf8",
    );
    appServerArgs = [customAppServer];
  }
  const dshTracePath = join(baseDir, "dsh-trace.jsonl");
  const dshScenario = options.dshScenario ?? "proposal-json";
  const agyScenario = options.agyScenario ?? "ready";
  const host: WorkspaceHost = {
    store: null,
    codexConfig: {
      executable: process.execPath,
      appServerArgs,
      versionArgs: [FIXTURE_SCRIPT, "--version", scenario],
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
    },
    dshConfig: {
      executable: process.execPath,
      dshArgs: [DSH_FIXTURE_SCRIPT, dshScenario, dshTracePath],
    },
    agyConfig: {
      executable: process.execPath,
      argsPrefix: [AGY_FIXTURE_SCRIPT],
      env: {
        PA_TEST_AGY_SCENARIO: agyScenario,
        PA_TEST_AGY_VERSION: "1.4.12",
        PA_AGY_CONVERSATIONS_DIR: join(baseDir, "agy-conversations"),
        ...(options.agyProposalFile ? { PA_TEST_AGY_PROPOSAL_FILE: options.agyProposalFile } : {}),
      },
    },
    collaborationOptions: {
      onDevelopmentApplyStage: options.onDevelopmentApplyStage,
      onDevelopmentClosureStage: options.onDevelopmentClosureStage,
    },
  };
  const token = "dev-loop-test-token";
  const server = await startServer(host, { token });

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        "x-pa-token": token,
        "origin": server.url,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  };

  const implBackend = options.implBackend ?? "codex-app-server";
  await api("POST", "/api/workspace", { path: root, name: "Dev Loop Project" });
  const rImpl = await api("POST", "/api/roles", {
    name: "ImplBot",
    kind: "implementation",
    agentConfig: implBackend,
    backend: implBackend,
  });
  const reviewBackend = options.reviewBackend ?? "codex-app-server";
  const rRev = await api("POST", "/api/roles", {
    name: "ReviewBot",
    kind: "review",
    agentConfig: reviewBackend,
    backend: reviewBackend,
    ...(reviewBackend === "agy" ? { model: "gemini-4-neon-high", effort: null } : {}),
  });
  const state0 = (await api("GET", "/api/state")).json;
  const workspaceBinding = state0.workspaceBinding as Record<string, unknown>;

  await api("POST", "/api/providers/codex/check", { workspaceBinding });
  if (implBackend === "agy" || reviewBackend === "agy") {
    await api("POST", "/api/providers/agy/check", {});
  }
  await api("POST", "/api/collaboration/config", {
    workspaceBinding,
    expectedRevision: 0,
    requestId: "cfg-init",
    implementationRoleId: rImpl.json.id,
    reviewRoleId: rRev.json.id,
    discussionRoleId: null,
  });

  const defaultCommands = [{ id: "verify-input", argv: [process.execPath, checkScript], cwd: "." }];

  const draftPlan = async (
    paths: Array<{ path: string; operation: "add" | "modify" | "delete" }> = [
      { path: "input.txt", operation: "modify" },
    ],
    acceptance: Array<{ id: string; assertion: string }> = [
      { id: "AC1", assertion: JSON.stringify(defaultCommands[0]) },
    ],
  ) => {
    const t = (await api("POST", "/api/tasks", { title: "Task", requestId: `task-${Date.now()}-${Math.random()}` })).json;
    const rd = (
      await api("POST", "/api/rounds", {
        taskId: t.id,
        title: "Round",
        requestId: `round-${Date.now()}-${Math.random()}`,
      })
    ).json;
    const inputList = Object.keys(initialFiles);
    const cand = await createCandidate(host.store!, {
      projectId: host.store!.projectId,
      taskId: t.id as string,
      roundId: rd.id as string,
      inputs: inputList,
      exclusions: [],
      operationId: `cand-${Date.now()}-${Math.random()}`,
    });
    const inputs = inputList.map((rel) => ({
      path: rel,
      hash: sha256Text(readFileSync(join(root, rel), "utf8")),
    }));
    const planRes = await api("POST", "/api/collaboration/plans", {
      workspaceBinding,
      requestId: `plan-${Date.now()}-${Math.random()}`,
      taskId: t.id,
      roundId: rd.id,
      candidateId: cand.candidateId,
      title: "Approved Plan",
      body: "Implement verified loop",
      paths,
      inputs,
      acceptance,
      visibility: [],
    });
    const plan = planRes.json;
    const review = await api("POST", `/api/collaboration/plans/${plan.planId}/review`, {
      workspaceBinding,
      requestId: `rev-${Date.now()}-${Math.random()}`,
      version: plan.version,
      fingerprint: plan.fingerprint,
      maxTurns: 1,
    });
    return { plan, review, t, rd, cand };
  };
  const createApprovedPlan = async (...input: Parameters<typeof draftPlan>) => {
    const { plan, review, t, rd, cand } = await draftPlan(...input);
    assert.ok(review.status < 300, JSON.stringify(review.json));
    let reviewedPlan = plan;
    for (let i = 0; i < 600; i += 1) {
      const cur = (await api("GET", `/api/collaboration/plans/${plan.planId}`)).json;
      if (cur.state === "awaiting_user") {
        reviewedPlan = cur;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(reviewedPlan.state, "awaiting_user");
    const approvedRes = await api("POST", `/api/collaboration/plans/${plan.planId}/decision`, {
      workspaceBinding,
      requestId: `dec-${Date.now()}-${Math.random()}`,
      version: plan.version,
      fingerprint: plan.fingerprint,
      expectedRevision: reviewedPlan.revision,
      decision: "approve",
    });
    assert.equal(approvedRes.status, 200);
    return {
      task: t,
      round: rd,
      candidate: cand,
      plan: approvedRes.json,
    };
  };

  const waitQueueJob = async (jobId: string) => {
    for (let i = 0; i < 600; i += 1) {
      const q = (await api("GET", "/api/queue")).json as unknown as Array<{
        id: string;
        state: string;
        runId: string | null;
      }>;
      const job = q.find((j) => j.id === jobId);
      if (job && job.state === "succeeded" && job.runId) {
        return job;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`queue job ${jobId} did not succeed in time`);
  };

  return {
    baseDir,
    root,
    tracePath,
    host,
    server,
    api,
    workspaceBinding,
    defaultCommands,
    draftPlan,
    createApprovedPlan,
    waitQueueJob,
    cleanup: async () => {
      await server.close();
      await host.developmentLoop?.close();
      await host.orchestrator?.close();
      await host.queue?.close();
      await host.codex?.close();
      await host.agy?.close();
      host.store?.close();
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

test("a fenced implementation before spawn requires matching process evidence and separate acknowledgement", async t => {
  const h = await createDevHarness();
  const store = h.host.store!;
  const { db } = store;
  const queue = h.host.queue!;
  const interrupted = new RunQueue(store, { backends: [h.host.codex!], onStage(stage) {
    if (stage === "before_spawn") throw new Error("simulate hard exit");
  } });
  try {
    const { plan } = await h.createApprovedPlan();
    const { workspaceBinding } = h;
    const frozen = (await h.api("POST", "/api/development/rounds", {
      workspaceBinding, requestId: "interrupted-freeze", planId: plan.planId, version: plan.version,
      fingerprint: plan.fingerprint, commands: h.defaultCommands,
    })).json;
    const stopped = t.mock.method(queue, "startNext", async () => {
      await assert.rejects(interrupted.startNext(), /simulate hard exit/);
      h.host.developmentLoop!.reconcileOnOpen();
    });
    await h.api("POST", "/api/development/rounds/" + frozen.id + "/dispatch", {
      workspaceBinding, requestId: "interrupted-dispatch", expectedRevision: frozen.revision, manifestHash: frozen.manifestHash,
    });
    const current = () => h.host.developmentLoop!.getRound(frozen.id as string);
    for (let i = 0; i < 100 && current().state !== "unknown"; i++) await new Promise(r => setTimeout(r, 30));
    assert.equal(current().state, "unknown");
    const id = current().jobId!;
    const runId = queue.get(id).runId!;
    const files = join(store.dataPath, "runs", runId);
    const recover = async () => (await h.api("POST", "/api/queue/" + id + "/recover", { workspaceBinding })).json;
    const blocked = async () => {
      const job = await recover();
      assert.equal(job.state, "interrupted_unknown");
      assert.equal(job.unknownLiveCleared, false);
      assert.equal(job.ownerToken, null);
      assert.equal(queue.isUnknownAcknowledged(id), false);
      assert.equal(current().writePermission, false);
    };
    await blocked(); // The original owner is still alive.
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.equal(exited.status, 0);
    db.prepare("UPDATE run_queue_jobs SET owner_pid=? WHERE id=?").run(exited.pid, id);
    await blocked(); // Mismatched attempt owner.
    db.prepare("UPDATE run_queue_attempts SET owner_pid=? WHERE job_id=?").run(exited.pid, id);
    db.prepare("UPDATE runs SET owner_pid=? WHERE id=?").run(exited.pid, runId);
    const command = readFileSync(join(files, "command.json"), "utf8");
    writeFileSync(join(files, "command.json"), JSON.stringify({ ...JSON.parse(command), ownerToken: "wrong" }));
    await blocked();
    writeFileSync(join(files, "command.json"), command);
    writeFileSync(join(files, "stdout.bin"), "");
    await blocked(); // The adapter may have started its subprocess.
    rmSync(join(files, "stdout.bin"));
    const checked = await recover();
    assert.equal(checked.unknownLiveCleared, true);
    assert.equal(checked.state, "interrupted_unknown");
    assert.equal(queue.attempts(id)[0].state, "interrupted_unknown");
    assert.equal(queue.isUnknownAcknowledged(id), false);
    assert.equal(current().writePermission, false);
    stopped.mock.restore();
    await assert.rejects(queue.startNext(), /unacknowledged/);
    const providers = h.host.developmentLoop!.providerStore;
    const reviewer = providers.listSessions().find(session => session.purpose === "planning" &&
      session.candidateId === current().candidateId)!;
    assert.ok(reviewer);
    const close = async () => {
      const result = await h.api("POST", "/api/development/rounds/" + frozen.id +
        (current().closure.operationId ? "/close/recover" : "/close"), {
        workspaceBinding, requestId: "close-stopped", confirmed: true,
        expectedRevision: current().revision, manifestHash: current().manifestHash,
      });
      assert.equal(result.status, 200);
      return current().closure;
    };
    assert.equal((await close()).status, "blocked");
    assert.equal(providers.getSession(reviewer.id)?.status, "active");
    const ack = await h.api("POST", "/api/queue/" + id + "/acknowledge", {
      workspaceBinding, requestId: "owner-ack", allowNewExecution: true,
    });
    assert.equal(ack.status, 200);
    assert.equal(queue.isUnknownAcknowledged(id), true);
    assert.equal(await queue.startNext(), null);
    assert.equal(queue.attempts(id).length, 1);
    assert.equal(current().state, "unknown");
    assert.equal(current().writePermission, false);
    const resources = new ResourceStore(store);
    const candidate = resources.list().find(r => r.kind === "candidate" && r.producerId === current().candidateId)!;
    const ref = { projectId: store.projectId, resourceId: candidate.resourceId };
    resources.retain({ ...ref, operationId: "retain-inspection", consumer: {
      consumerId: "external-inspector", taskId: current().taskId, roundId: current().roundId, reason: "owner inspection",
      releaseCondition: "owner explicitly ended review", nextTrigger: "recover closure",
    } });
    assert.ok((await close()).blockedResources.some(r => r.consumerId === "external-inspector"));
    assert.equal(providers.getSession(reviewer.id)?.status, "active");
    resources.release({ ...ref, operationId: "end-inspection", consumerId: "external-inspector" });
    writeFileSync(join(files, "stderr.bin"), "");
    assert.equal((await close()).status, "blocked");
    assert.equal(providers.getSession(reviewer.id)?.status, "active");
    rmSync(join(files, "stderr.bin"));
    const final = await close();
    assert.equal(final.status, "complete", JSON.stringify(final.blockedResources));
    assert.equal(providers.getSession(reviewer.id)?.status, "closed");
    assert.equal(current().writePermission, false);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
  } finally {
    await interrupted.close();
    await h.cleanup();
  }
});

test("owner stops queued implementation without changing project files or retaining write permission", async (t) => {
  const h = await createDevHarness();
  try {
    const { plan } = await h.createApprovedPlan();
    const { workspaceBinding } = h;
    const frozen = (await h.api("POST", "/api/development/rounds", {
      workspaceBinding, requestId: "stop-freeze", planId: plan.planId, version: plan.version,
      fingerprint: plan.fingerprint, commands: h.defaultCommands,
    })).json;
    // Hold the worker before execution so the cancellation race is deterministic.
    t.mock.method(h.host.queue!, "startNext", async () => undefined);
    const dispatch = h.api("POST", `/api/development/rounds/${frozen.id}/dispatch`, {
      workspaceBinding, requestId: "stop-dispatch", expectedRevision: frozen.revision, manifestHash: frozen.manifestHash,
    });
    const current = () => h.host.developmentLoop!.getRound(frozen.id as string);
    for (let i = 0; i < 100 && !current().jobId; i++) await new Promise(r => setTimeout(r, 30));
    assert.ok(current().jobId);
    const stopped = await h.api("POST", `/api/queue/${current().jobId}/cancel`, { workspaceBinding });
    assert.equal(stopped.json.state, "cancelled", JSON.stringify(stopped.json));
    assert.equal((await dispatch).status, 200);
    assert.equal(current().state, "failed");
    assert.equal(current().writePermission, false);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
  } finally {
    await h.cleanup();
  }
});

test("D01-D05 & D07: freeze, concurrent dispatch, bad submission guards, failed check -> explicit retry -> verify -> apply & lifecycle", async () => {
  const h = await createDevHarness();
  try {
    // D01: unapproved plan cannot be frozen
    const tDraft = (await h.api("POST", "/api/tasks", { title: "DraftT", requestId: "dt-1" })).json;
    const rDraft = (await h.api("POST", "/api/rounds", { taskId: tDraft.id, title: "DraftR", requestId: "dr-1" })).json;
    const cDraft = await createCandidate(h.host.store!, {
      projectId: h.host.store!.projectId,
      taskId: tDraft.id as string,
      roundId: rDraft.id as string,
      inputs: ["input.txt"],
      exclusions: [],
      operationId: "dc-1",
    });
    const draftPlan = (
      await h.api("POST", "/api/collaboration/plans", {
        workspaceBinding: h.workspaceBinding,
        requestId: "dp-1",
        taskId: tDraft.id,
        roundId: rDraft.id,
        candidateId: cDraft.candidateId,
        title: "Unapproved Draft",
        body: "Still draft",
        paths: [{ path: "input.txt", operation: "modify" }],
        inputs: [{ path: "input.txt", hash: sha256Text("alpha\n") }],
        acceptance: [{ id: "A1", assertion: "ok" }],
        visibility: [],
      })
    ).json;

    const unapprovedFreeze = await h.api("POST", "/api/development/rounds", {
      workspaceBinding: h.workspaceBinding,
      requestId: "frz-unapproved",
      planId: draftPlan.planId,
      version: draftPlan.version,
      fingerprint: draftPlan.fingerprint,
      commands: h.defaultCommands,
    });
    assert.equal(unapprovedFreeze.status, 409);

    // Freeze approved plan
    const ctx = await h.createApprovedPlan();
    const freezeRes = await h.api("POST", "/api/development/rounds", {
      workspaceBinding: h.workspaceBinding,
      requestId: "frz-1",
      planId: ctx.plan.planId,
      version: ctx.plan.version,
      fingerprint: ctx.plan.fingerprint,
      commands: h.defaultCommands,
    });
    assert.equal(freezeRes.status, 201, JSON.stringify(freezeRes.json));
    const devRound1 = freezeRes.json;
    assert.equal(devRound1.state, "frozen");
    assert.equal(devRound1.writePermission, false);

    // D01/D02: concurrent dispatch with same requestId returns identical jobId and creates 1 queue job
    const [d1, d2] = await Promise.all([
      h.api("POST", `/api/development/rounds/${devRound1.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-same",
        expectedRevision: devRound1.revision,
        manifestHash: devRound1.manifestHash,
      }),
      h.api("POST", `/api/development/rounds/${devRound1.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-same",
        expectedRevision: devRound1.revision,
        manifestHash: devRound1.manifestHash,
      }),
    ]);
    assert.equal(d1.status, 200);
    assert.equal(d2.status, 200);
    assert.equal(d1.json.jobId, d2.json.jobId);

    const job1 = await h.waitQueueJob(d1.json.jobId as string);
    const round1Running = (await h.api("GET", `/api/development/rounds/${devRound1.id}`)).json;

    // Main workspace must remain untouched
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "wrong-value\n", "utf8");
    const wrongHash = sha256Text("wrong-value\n");

    // D03: reject foreign project, bad file hash, and extra unauthorized file in candidate
    const badProject = await h.api("POST", `/api/development/rounds/${devRound1.id}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-bad-proj",
      expectedRevision: round1Running.revision,
      manifestHash: round1Running.manifestHash,
      report: {
        runId: job1.runId,
        manifestHash: round1Running.manifestHash,
        projectId: "foreign-project-id",
        files: [{ path: "input.txt", operation: "modify", sha256: wrongHash }],
        success: true,
      },
    });
    assert.equal(badProject.status, 409);

    const badHash = await h.api("POST", `/api/development/rounds/${devRound1.id}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-bad-hash",
      expectedRevision: round1Running.revision,
      manifestHash: round1Running.manifestHash,
      report: {
        runId: job1.runId,
        manifestHash: round1Running.manifestHash,
        files: [{ path: "input.txt", operation: "modify", sha256: "0".repeat(64) }],
        success: true,
      },
    });
    assert.equal(badHash.status, 409);

    const extraPath = join(ctx.candidate.sourcePath, "outside.txt");
    writeFileSync(extraPath, "unauthorized\n", "utf8");
    const extraSubmit = await h.api("POST", `/api/development/rounds/${devRound1.id}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-extra",
      expectedRevision: round1Running.revision,
      manifestHash: round1Running.manifestHash,
      report: {
        runId: job1.runId,
        manifestHash: round1Running.manifestHash,
        files: [{ path: "input.txt", operation: "modify", sha256: wrongHash }],
        success: true,
      },
    });
    assert.equal(extraSubmit.status, 409);
    rmSync(extraPath, { force: true });

    // Submit wrong content -> verify must fail (false-success rejected)
    const sub1 = await h.api("POST", `/api/development/rounds/${devRound1.id}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-1",
      expectedRevision: round1Running.revision,
      manifestHash: round1Running.manifestHash,
      report: {
        runId: job1.runId,
        manifestHash: round1Running.manifestHash,
        files: [{ path: "input.txt", operation: "modify", sha256: wrongHash }],
        success: true,
      },
    });
    assert.equal(sub1.status, 200);
    assert.equal(sub1.json.state, "submitted");
    assert.equal(sub1.json.writePermission, false);
    assert.equal(await readWriteLease(h.host.store!), null);

    const ver1 = await h.api("POST", `/api/development/rounds/${devRound1.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-1",
      expectedRevision: sub1.json.revision,
      manifestHash: sub1.json.manifestHash,
    });
    assert.equal(ver1.status, 200);
    assert.equal(ver1.json.state, "failed");
    assert.notEqual(ver1.json.reviewSessionId, ver1.json.implementationSessionId);
    assert.ok(ver1.json.summaryPath);
    assert.equal(existsSync(join(h.root, ver1.json.summaryPath as string)), true);

    // Failed round cannot be applied
    const applyFailed = await h.api("POST", `/api/development/rounds/${devRound1.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-failed",
      expectedRevision: ver1.json.revision,
      manifestHash: ver1.json.manifestHash,
      confirmed: true,
    });
    assert.equal(applyFailed.status, 409);

    // D05: Explicit retry creates new round linked to parentRoundId
    const retryRes = await h.api("POST", `/api/development/rounds/${devRound1.id}/retry`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "retry-1",
      expectedRevision: ver1.json.revision,
      manifestHash: ver1.json.manifestHash,
    });
    assert.equal(retryRes.status, 200);
    const devRound2 = retryRes.json;
    assert.notEqual(devRound2.id, devRound1.id);
    assert.equal(devRound2.parentRoundId, devRound1.id);
    assert.equal(devRound2.candidateId, devRound1.candidateId);
    assert.equal(devRound2.state, "frozen");

    // A delayed second click must reuse the same child or be rejected.
    for (const [requestId, expected] of [["retry-1", 200], ["competing-retry", 409]] as const) {
      const replay = await h.api("POST", `/api/development/rounds/${devRound1.id}/retry`, {
        workspaceBinding: h.workspaceBinding, requestId, expectedRevision: ver1.json.revision,
        manifestHash: ver1.json.manifestHash,
      });
      assert.equal(replay.status, expected);
      if (expected === 200) assert.equal(replay.json.id, devRound2.id);
    }

    // Dispatch retry round
    const disp2 = await h.api("POST", `/api/development/rounds/${devRound2.id}/dispatch`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "disp-2",
      expectedRevision: devRound2.revision,
      manifestHash: devRound2.manifestHash,
    });
    assert.equal(disp2.status, 200);
    const job2 = await h.waitQueueJob(disp2.json.jobId as string);
    const round2Running = (await h.api("GET", `/api/development/rounds/${devRound2.id}`)).json;

    const cand2Path = join(h.root, ".personal-agent", "workspaces", devRound2.candidateId as string, "source");
    writeFileSync(join(cand2Path, "input.txt"), "alpha-verified\n", "utf8");

    const sub2 = await h.api("POST", `/api/development/rounds/${devRound2.id}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-2",
      expectedRevision: round2Running.revision,
      manifestHash: round2Running.manifestHash,
      report: {
        runId: job2.runId,
        manifestHash: round2Running.manifestHash,
        files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
        success: true,
      },
    });
    assert.equal(sub2.status, 200);

    const ver2 = await h.api("POST", `/api/development/rounds/${devRound2.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-2",
      expectedRevision: sub2.json.revision,
      manifestHash: sub2.json.manifestHash,
    });
    assert.equal(ver2.status, 200, JSON.stringify(ver2.json));
    assert.equal(ver2.json.state, "verified", JSON.stringify(ver2.json));

    // Apply verified candidate to main workspace
    const apply2 = await h.api("POST", `/api/development/rounds/${devRound2.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-2",
      expectedRevision: ver2.json.revision,
      manifestHash: ver2.json.manifestHash,
      confirmed: true,
    });
    assert.equal(apply2.status, 200);
    assert.equal(apply2.json.state, "applied");
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha-verified\n");

    const historical = await h.api("GET", `/api/reviews/round/${devRound2.id}?viewerRoleId=owner`);
    assert.equal(historical.status, 200);
    const evidence = historical.json.files as Array<{ path: string; diff: string }>;
    assert.match(evidence.find(file => file.path === "input.txt")!.diff, /-alpha\n\+alpha-verified/);

    const closedRetry = await h.api("POST", `/api/development/rounds/${devRound2.id}/close`, {
      workspaceBinding: h.workspaceBinding, requestId: "close-applied-retry",
      expectedRevision: apply2.json.revision, manifestHash: apply2.json.manifestHash, confirmed: true,
    });
    assert.equal(closedRetry.status, 200);
    assert.equal((closedRetry.json.closure as {status: string}).status, "complete", JSON.stringify(closedRetry.json.closure));

    // Previous failed round and summary remain intact
    const oldRound = (await h.api("GET", `/api/development/rounds/${devRound1.id}`)).json;
    assert.equal(oldRound.state, "failed");
    assert.equal(existsSync(join(h.root, oldRound.summaryPath as string)), true);
    assert.equal(existsSync(join(h.root, apply2.json.summaryPath as string)), true);

    // D07: resource consumer for devRound2 is released after conclusion
    const storageRes = (await h.api("GET", "/api/storage/manage")).json as {
      entries: Array<{ producerId: string; consumers: Array<{ consumerId: string; state: string }> }>;
    };
    const candEntry = storageRes.entries.find((e) => e.producerId === devRound2.candidateId);
    assert.ok(candEntry);
    const devConsumer = candEntry.consumers.find((c) => c.consumerId === `dev-round-${devRound2.id}`);
    assert.ok(devConsumer);
    assert.equal(devConsumer.state, "released");
  } finally {
    await h.cleanup();
  }
});

test("D06: conflict detection (edited, occupied, directory, junction, unsafe_ancestor) and 2-file interrupted apply recovery", async () => {
  for (const kind of ["edited", "occupied", "directory", "junction", "unsafe_ancestor"] as const) {
    const initialFiles: Record<string, string> =
      kind === "occupied" ? { "seed.txt": "seed\n" } : { "input.txt": "alpha\n" };
    const h = await createDevHarness({
      initialFiles,
      checkScriptBody: `process.exit(0);\n`,
    });
    try {
      const paths: Array<{ path: string; operation: "add" | "modify" }> =
        kind === "occupied"
          ? [{ path: "new-file.txt", operation: "add" }]
          : kind === "unsafe_ancestor"
            ? [{ path: "nested/file.txt", operation: "add" }]
            : [{ path: "input.txt", operation: "modify" }];
      const ctx = await h.createApprovedPlan(paths);
      const frz = (
        await h.api("POST", "/api/development/rounds", {
          workspaceBinding: h.workspaceBinding,
          requestId: `frz-${kind}`,
          planId: ctx.plan.planId,
          version: ctx.plan.version,
          fingerprint: ctx.plan.fingerprint,
          commands: h.defaultCommands,
        })
      ).json;
      const disp = (
        await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `disp-${kind}`,
          expectedRevision: frz.revision,
          manifestHash: frz.manifestHash,
        })
      ).json;
      const job = await h.waitQueueJob(disp.jobId as string);
      const runningRound = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;

      const targetRel = paths[0].path;
      if (kind === "unsafe_ancestor") {
        mkdirSync(join(ctx.candidate.sourcePath, "nested"), { recursive: true });
      }
      writeFileSync(join(ctx.candidate.sourcePath, targetRel), "candidate-content\n", "utf8");

      const sub = (
        await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `sub-${kind}`,
          expectedRevision: runningRound.revision,
          manifestHash: runningRound.manifestHash,
          report: {
            runId: job.runId,
            manifestHash: runningRound.manifestHash,
            files: [
              {
                path: targetRel,
                operation: paths[0].operation,
                sha256: sha256Text("candidate-content\n"),
              },
            ],
            success: true,
          },
        })
      ).json;
      const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
        workspaceBinding: h.workspaceBinding,
        requestId: `ver-${kind}`,
        expectedRevision: sub.revision,
        manifestHash: sub.manifestHash,
      });
      assert.equal(ver.json.state, "verified");

      const outsideDir = join(h.baseDir, `outside-${kind}`);
      mkdirSync(outsideDir, { recursive: true });
      if (kind === "edited") {
        writeFileSync(join(h.root, "input.txt"), "concurrent-edit\n", "utf8");
      } else if (kind === "occupied") {
        writeFileSync(join(h.root, "new-file.txt"), "occupied-by-user\n", "utf8");
      } else if (kind === "directory") {
        rmSync(join(h.root, "input.txt"), { force: true });
        mkdirSync(join(h.root, "input.txt"), { recursive: true });
      } else if (kind === "junction") {
        rmSync(join(h.root, "input.txt"), { force: true });
        symlinkSync(outsideDir, join(h.root, "input.txt"), "junction");
      } else if (kind === "unsafe_ancestor") {
        symlinkSync(outsideDir, join(h.root, "nested"), "junction");
      }

      const applyRes = await h.api("POST", `/api/development/rounds/${frz.id}/apply`, {
        workspaceBinding: h.workspaceBinding,
        requestId: `apply-${kind}`,
        expectedRevision: ver.json.revision,
        manifestHash: ver.json.manifestHash,
        confirmed: true,
      });
      assert.equal(applyRes.status, 409, `expected 409 for conflict kind ${kind}`);
      const afterRound = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
      assert.equal(afterRound.state, "apply_conflict");
      const conflicts = afterRound.conflicts as Array<{ path: string; reason: string }>;
      assert.equal(conflicts.length, 1);
    } finally {
      await h.cleanup();
    }
  }

  // 2. Test 2-file interrupted apply recovery without rewriting already-committed file
  let interruptFirstFile = true;
  const h2 = await createDevHarness({
    initialFiles: { "input.txt": "alpha\n", "b.txt": "beta\n" },
    checkScriptBody: `process.exit(0);\n`,
    onDevelopmentApplyStage: (stage, info) => {
      if (interruptFirstFile && stage === "after_file_commit" && info.path === "input.txt") {
        interruptFirstFile = false;
        throw new Error("simulated crash after first file commit");
      }
    },
  });
  try {
    const ctx = await h2.createApprovedPlan([
      { path: "input.txt", operation: "modify" },
      { path: "b.txt", operation: "modify" },
    ]);
    const frz = (
      await h2.api("POST", "/api/development/rounds", {
        workspaceBinding: h2.workspaceBinding,
        requestId: "frz-2file",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h2.defaultCommands,
      })
    ).json;
    const disp = (
      await h2.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h2.workspaceBinding,
        requestId: "disp-2file",
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      })
    ).json;
    const job = await h2.waitQueueJob(disp.jobId as string);
    const runningRound = (await h2.api("GET", `/api/development/rounds/${frz.id}`)).json;

    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-updated\n", "utf8");
    writeFileSync(join(ctx.candidate.sourcePath, "b.txt"), "beta-updated\n", "utf8");
    const sub = (
      await h2.api("POST", `/api/development/rounds/${frz.id}/submit`, {
        workspaceBinding: h2.workspaceBinding,
        requestId: "sub-2file",
        expectedRevision: runningRound.revision,
        manifestHash: runningRound.manifestHash,
        report: {
          runId: job.runId,
          manifestHash: runningRound.manifestHash,
          files: [
            { path: "input.txt", operation: "modify", sha256: sha256Text("alpha-updated\n") },
            { path: "b.txt", operation: "modify", sha256: sha256Text("beta-updated\n") },
          ],
          success: true,
        },
      })
    ).json;
    const ver = (
      await h2.api("POST", `/api/development/rounds/${frz.id}/verify`, {
        workspaceBinding: h2.workspaceBinding,
        requestId: "ver-2file",
        expectedRevision: sub.revision,
        manifestHash: sub.manifestHash,
      })
    ).json;

    const firstApply = await h2.api("POST", `/api/development/rounds/${frz.id}/apply`, {
      workspaceBinding: h2.workspaceBinding,
      requestId: "apply-2file-1",
      expectedRevision: ver.revision,
      manifestHash: ver.manifestHash,
      confirmed: true,
    });
    assert.equal(firstApply.status, 400);
    assert.equal(readFileSync(join(h2.root, "input.txt"), "utf8"), "alpha-updated\n");
    assert.equal(readFileSync(join(h2.root, "b.txt"), "utf8"), "beta\n");

    const mtime1 = statSync(join(h2.root, "input.txt"), { bigint: true }).mtimeNs;
    await new Promise((r) => setTimeout(r, 25));

    const midRound = (await h2.api("GET", `/api/development/rounds/${frz.id}`)).json;
    const secondApply = await h2.api("POST", `/api/development/rounds/${frz.id}/apply`, {
      workspaceBinding: h2.workspaceBinding,
      requestId: "apply-2file-2",
      expectedRevision: midRound.revision,
      manifestHash: midRound.manifestHash,
      confirmed: true,
    });
    assert.equal(secondApply.status, 200);
    assert.equal(secondApply.json.state, "applied");
    const mtime2 = statSync(join(h2.root, "input.txt"), { bigint: true }).mtimeNs;
    assert.equal(mtime2, mtime1, "already committed file must not be rewritten on recovery");
    assert.equal(readFileSync(join(h2.root, "b.txt"), "utf8"), "beta-updated\n");
  } finally {
    await h2.cleanup();
  }
});

test("D07: backup quiescence, read-only restore rejection, and reopen interrupted round recovery", async () => {
  const h = await createDevHarness({ checkScriptBody: `process.exit(0);\n` });
  try {
    const ctx = await h.createApprovedPlan();
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-bk",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;

    // Simulate round in running state -> backup must be rejected as non-quiescent
    h.host.store!.db
      .prepare("UPDATE development_rounds SET state = 'running', write_permission = 1 WHERE id = ?")
      .run(String(frz.id));

    const backupDest = join(h.baseDir, "backups");
    mkdirSync(backupDest, { recursive: true });
    const restoreDest = join(h.baseDir, "restored");
    await assert.rejects(
      () =>
        createBackup(h.host.store!, {
          projectId: h.host.store!.projectId,
          operationId: "bk-while-running",
          destinationRoot: backupDest,
          includeProjectPaths: [],
        }),
      /quiescent|active development/i,
    );

    // Reconcile on open marks interrupted running round as unknown and closes write permission
    h.host.developmentLoop!.reconcileOnOpen();
    const reconciled = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    assert.equal(reconciled.state, "unknown");
    assert.equal(reconciled.writePermission, false);

    // Once quiescent, backup and restore succeed; restored copy rejects development mutations with 403
    const bk = await createBackup(h.host.store!, {
      projectId: h.host.store!.projectId,
      operationId: "bk-quiescent",
      destinationRoot: backupDest,
      includeProjectPaths: [],
    });
    await restoreBackup({
      operationId: "rst-quiescent",
      backupPath: bk.backupPath,
      expectedProjectId: h.host.store!.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: restoreDest,
    });

    await h.api("POST", "/api/workspace", { path: restoreDest });
    const stateRestored = (await h.api("GET", "/api/state")).json;
    const restoredBinding = stateRestored.workspaceBinding as Record<string, unknown>;
    const restoredRounds = stateRestored.developmentRounds as Array<{ id: string; state: string }>;
    assert.equal(restoredRounds.length, 1);
    assert.equal(restoredRounds[0].id, frz.id);

    const writeOnRestore = await h.api("POST", `/api/development/rounds/${frz.id}/retry`, {
      workspaceBinding: restoredBinding,
      requestId: "retry-on-restore",
      expectedRevision: reconciled.revision,
      manifestHash: reconciled.manifestHash,
    });
    assert.equal(writeOnRestore.status, 403);
  } finally {
    await h.cleanup();
  }
});

test("T02-F01: independent review explicit rejection, ambiguous, and example/pending replies block verified and apply even when check exits 0", async () => {
  for (const scenario of ["review-rejected", "review-ambiguous", "review-example-pending",
    "review-commentary", "review-stale-delta"] as const) {
    const h = await createDevHarness({
      codexScenario: scenario,
      checkScriptBody: `process.exit(0);\n`,
    });
    try {
      const ctx = await h.createApprovedPlan();
      const frz = (
        await h.api("POST", "/api/development/rounds", {
          workspaceBinding: h.workspaceBinding,
          requestId: `frz-${scenario}`,
          planId: ctx.plan.planId,
          version: ctx.plan.version,
          fingerprint: ctx.plan.fingerprint,
          commands: h.defaultCommands,
        })
      ).json;
      const disp = (
        await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `disp-${scenario}`,
          expectedRevision: frz.revision,
          manifestHash: frz.manifestHash,
        })
      ).json;
      const job = await h.waitQueueJob(disp.jobId as string);
      const running = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
      writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");
      const sub = (
        await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `sub-${scenario}`,
          expectedRevision: running.revision,
          manifestHash: running.manifestHash,
          report: {
            runId: job.runId,
            manifestHash: running.manifestHash,
            files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
            success: true,
          },
        })
      ).json;
      const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
        workspaceBinding: h.workspaceBinding,
        requestId: `ver-${scenario}`,
        expectedRevision: sub.revision,
        manifestHash: sub.manifestHash,
      });
      assert.equal(ver.status, 200);
      assert.equal(ver.json.state, "failed");
      if (scenario === "review-commentary") assert.equal(ver.json.reviewResultMessageId, null);
      if (scenario === "review-stale-delta") {
        assert.match(String(ver.json.failureReason), /explicitly rejected/);
        assert.equal(h.host.store!.getMessage(String(ver.json.reviewResultMessageId)).body, "REVIEW REJECTED: final decision");
      }
      const app = await h.api("POST", `/api/development/rounds/${frz.id}/apply`, {
        workspaceBinding: h.workspaceBinding,
        requestId: `app-${scenario}`,
        expectedRevision: ver.json.revision,
        manifestHash: ver.json.manifestHash,
        confirmed: true,
      });
      assert.equal(app.status, 409);
      assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
    } finally {
      await h.cleanup();
    }
  }
});

test("T02-F01: multi-line fenced code block or blockquote mentioning REVIEW APPROVED does not verify or apply; explicit approval positive control verifies", async () => {
  const fencedQuote = "Quoted from the submission:\n```text\nREVIEW APPROVED\n```\nI have not issued a verdict.";
  const blockquote = "The excerpt follows.\n> REVIEW APPROVED\nNo verdict issued.";
  const examplePending =
    "A decision is pending. The words REVIEW APPROVED are only an example, not my decision.";
  const firstLineExamplePending =
    "REVIEW APPROVED\nis the example in the guide. My decision is still pending.";

  const oldTwoLineFixtureReply = "REVIEW APPROVED\nFixture review passed (ready) for thread thr-1.";

  assert.equal(parseReviewVerdict(fencedQuote), "ambiguous");
  assert.equal(parseReviewVerdict(blockquote), "ambiguous");
  assert.equal(parseReviewVerdict(examplePending), "ambiguous");
  assert.equal(parseReviewVerdict(firstLineExamplePending), "ambiguous");
  assert.equal(parseReviewVerdict(oldTwoLineFixtureReply), "ambiguous");
  assert.equal(parseReviewVerdict("No decision available."), "ambiguous");
  assert.equal(
    parseReviewVerdict("REVIEW REJECTED: required acceptance criteria not met. Do not apply."),
    "rejected",
  );
  assert.equal(parseReviewVerdict("REVIEW APPROVED"), "approved");

  for (const [label, reply, expectedState] of [
    ["fenced-quote", fencedQuote, "failed"],
    ["blockquote", blockquote, "failed"],
    ["first-line-example-pending", firstLineExamplePending, "failed"],
    ["old-two-line-fixture", oldTwoLineFixtureReply, "failed"],
    ["explicit-approved", "REVIEW APPROVED", "verified"],
  ] as const) {
    const h = await createDevHarness({
      customReviewReply: reply,
      checkScriptBody: `process.exit(0);\n`,
    });
    try {
      const ctx = await h.createApprovedPlan();
      const frz = (
        await h.api("POST", "/api/development/rounds", {
          workspaceBinding: h.workspaceBinding,
          requestId: `frz-${label}`,
          planId: ctx.plan.planId,
          version: ctx.plan.version,
          fingerprint: ctx.plan.fingerprint,
          commands: h.defaultCommands,
        })
      ).json;
      const disp = (
        await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `disp-${label}`,
          expectedRevision: frz.revision,
          manifestHash: frz.manifestHash,
        })
      ).json;
      const job = await h.waitQueueJob(disp.jobId as string);
      const running = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
      writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");
      const sub = (
        await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `sub-${label}`,
          expectedRevision: running.revision,
          manifestHash: running.manifestHash,
          report: {
            runId: job.runId,
            manifestHash: running.manifestHash,
            files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
            success: true,
          },
        })
      ).json;
      const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
        workspaceBinding: h.workspaceBinding,
        requestId: `ver-${label}`,
        expectedRevision: sub.revision,
        manifestHash: sub.manifestHash,
      });
      assert.equal(ver.status, 200);
      assert.equal(ver.json.state, expectedState);
      if (expectedState === "failed") {
        const app = await h.api("POST", `/api/development/rounds/${frz.id}/apply`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `app-${label}`,
          expectedRevision: ver.json.revision,
          manifestHash: ver.json.manifestHash,
          confirmed: true,
        });
        assert.equal(app.status, 409);
        assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
      }
    } finally {
      await h.cleanup();
    }
  }
});

function readReviewPromptsFromTrace(tracePath: string, marker = "[Independent Read-Only Verification Review]"): string[] {
  if (!existsSync(tracePath)) return [];
  return readFileSync(tracePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.method === "turn/start")
    .map((entry) => {
      const params = entry.params as Record<string, unknown> | undefined;
      const input = Array.isArray(params?.input) ? params.input : [];
      return input
        .map((item) => (item && typeof item === "object" ? String((item as Record<string, unknown>).text ?? "") : ""))
        .join("\n");
    })
    .filter((prompt) => prompt.includes(marker));
}

test("T02-NATIVE-REVIEW: verifyRound binds frozen criteria, candidate contents, and exit codes across parent failed -> child verified -> apply", async () => {
  const h = await createDevHarness({ initialFiles: { "input.txt": "alpha\n", "check.cjs": "untouched\n" } });
  try {
    const ctx = await h.createApprovedPlan();
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-native-review",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    const disp = (
      await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-native-review",
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      })
    ).json;
    const job1 = await h.waitQueueJob(disp.jobId as string);
    const running1 = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    const wrongContent = "wrong-candidate-value\n";
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), wrongContent, "utf8");
    const sub1 = (
      await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-native-review-1",
        expectedRevision: running1.revision,
        manifestHash: running1.manifestHash,
        report: {
          runId: job1.runId,
          manifestHash: running1.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text(wrongContent) }],
          success: true,
        },
      })
    ).json;
    const ver1 = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-native-review-1",
      expectedRevision: sub1.revision,
      manifestHash: sub1.manifestHash,
    });
    assert.equal(ver1.status, 200);
    assert.equal(ver1.json.state, "failed");

    const prompts1 = readReviewPromptsFromTrace(h.tracePath);
    assert.equal(prompts1.length, 1);
    assert.ok(!prompts1[0].includes("Development Round:"));
    assert.ok(!prompts1[0].includes("Manifest Hash:"));
    assert.ok(prompts1[0].includes("AC1"));
    assert.ok(prompts1[0].includes(JSON.stringify(h.defaultCommands[0])));
    assert.ok(prompts1[0].includes("- input.txt (modify)"));
    assert.ok(prompts1[0].includes("wrong-candidate-value"));
    assert.match(prompts1[0], /BEGIN BASELINE DATA \(input\.txt\) ---\nalpha\n/);
    assert.match(prompts1[0], /No other files added, modified or deleted/);
    assert.match(prompts1[0], /Other baseline files matched byte-for-byte by SHA-256: 1/);
    assert.doesNotMatch(prompts1[0], /check\.cjs|untouched/);
    assert.match(prompts1[0], /exitCode=1\b/);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");

    const child = (
      await h.api("POST", `/api/development/rounds/${frz.id}/retry`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "retry-native-review",
        expectedRevision: ver1.json.revision,
        manifestHash: ver1.json.manifestHash,
      })
    ).json;
    assert.notEqual(child.id, frz.id);
    const historical = `/api/development/rounds/${frz.id}`;
    const closeParent = (operation: "close" | "close/recover") => h.api("POST", historical + "/" + operation, {
      workspaceBinding: h.workspaceBinding, requestId: "close-historical",
      expectedRevision: ver1.json.revision, manifestHash: ver1.json.manifestHash, confirmed: true,
    });
    const db = h.host.store!.db;
    // Repeated close requests against the failed parent cannot start closure
    // while the newly frozen retry still holds its candidate.
    for (const failed of await Promise.all([closeParent("close"), closeParent("close")])) {
      assert.equal(failed.status, 409);
      assert.match(JSON.stringify(failed.json), /修正轮次/);
    }
    assert.deepEqual((await h.api("GET", historical)).json.closure, ver1.json.closure);
    assert.equal(db.prepare("SELECT 1 FROM requests WHERE key=?").get("dev_round_close_req:close-historical"), undefined);
    const disp2 = (
      await h.api("POST", `/api/development/rounds/${child.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-native-review-2",
        expectedRevision: child.revision,
        manifestHash: child.manifestHash,
      })
    ).json;
    const job2 = await h.waitQueueJob(disp2.jobId as string);
    const running2 = (await h.api("GET", `/api/development/rounds/${child.id}`)).json;
    const fixedContent = "alpha-verified\n";
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), fixedContent, "utf8");
    const sub2 = (
      await h.api("POST", `/api/development/rounds/${child.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-native-review-2",
        expectedRevision: running2.revision,
        manifestHash: running2.manifestHash,
        report: {
          runId: job2.runId,
          manifestHash: running2.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text(fixedContent) }],
          success: true,
        },
      })
    ).json;
    const ver2 = await h.api("POST", `/api/development/rounds/${child.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-native-review-2",
      expectedRevision: sub2.revision,
      manifestHash: sub2.manifestHash,
    });
    assert.equal(ver2.status, 200, JSON.stringify(ver2.json));
    assert.equal(ver2.json.state, "verified", JSON.stringify(ver2.json));

    const prompts2 = readReviewPromptsFromTrace(h.tracePath);
    assert.equal(prompts2.length, 2);
    assert.ok(!prompts2[1].includes("Development Round:"));
    assert.ok(!prompts2[1].includes("Manifest Hash:"));
    assert.ok(prompts2[1].includes("AC1"));
    assert.ok(prompts2[1].includes(JSON.stringify(h.defaultCommands[0])));
    assert.ok(prompts2[1].includes("- input.txt (modify)"));
    assert.ok(prompts2[1].includes("alpha-verified"));
    assert.match(prompts2[1], /exitCode=0\b/);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");

    assert.equal((await closeParent("close")).status, 409);
    // Old installations could already have a paused closure on a parent.
    // Recovery must not free the verified child's shared candidate, either.
    const paused = { ...(ver1.json.closure as object), status: "blocked", operationId: "close-historical" };
    const value = JSON.stringify(paused);
    db.prepare("INSERT INTO requests(key,fingerprint,result) VALUES (?,?,?)")
      .run("dev_round_closure:" + frz.id, sha256Text(value), value);
    const blocked = await closeParent("close/recover");
    assert.equal(blocked.status, 409);
    assert.match(JSON.stringify(blocked.json), /修正轮次/);
    assert.deepEqual((await h.api("GET", historical)).json.closure, paused);
    assert.equal((await h.api("GET", `/api/development/rounds/${child.id}`)).json.state, "verified");
    assert.equal(readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8"), fixedContent);
    const app2 = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-native-review-2",
      expectedRevision: ver2.json.revision,
      manifestHash: ver2.json.manifestHash,
      confirmed: true,
    });
    assert.equal(app2.status, 200);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha-verified\n");
    const resumed = await closeParent("close/recover");
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    assert.equal((await h.api("GET", `/api/development/rounds/${frz.id}`)).json.state, "failed");
  } finally {
    await h.cleanup();
  }
});

test("T02-NATIVE-REVIEW: verifyRound blocks oversized and binary candidate changes even if automatic checks passed", async () => {
  for (const kind of ["oversized", "binary"] as const) {
    const h = await createDevHarness({
      checkScriptBody: `process.exit(0);\n`,
    });
    try {
      const ctx = await h.createApprovedPlan();
      const frz = (
        await h.api("POST", "/api/development/rounds", {
          workspaceBinding: h.workspaceBinding,
          requestId: `frz-bound-${kind}`,
          planId: ctx.plan.planId,
          version: ctx.plan.version,
          fingerprint: ctx.plan.fingerprint,
          commands: h.defaultCommands,
        })
      ).json;
      const disp = (
        await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `disp-bound-${kind}`,
          expectedRevision: frz.revision,
          manifestHash: frz.manifestHash,
        })
      ).json;
      const job = await h.waitQueueJob(disp.jobId as string);
      const running = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
      const payload = kind === "binary" ? Buffer.alloc(1024, 255) : Buffer.from("X".repeat(90_000), "utf8");
      const targetFile = join(ctx.candidate.sourcePath, "input.txt");
      writeFileSync(targetFile, payload);
      const digest = createHash("sha256").update(payload).digest("hex");
      const sub = (
        await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
          workspaceBinding: h.workspaceBinding,
          requestId: `sub-bound-${kind}`,
          expectedRevision: running.revision,
          manifestHash: running.manifestHash,
          report: {
            runId: job.runId,
            manifestHash: running.manifestHash,
            files: [{ path: "input.txt", operation: "modify", sha256: digest }],
            success: true,
          },
        })
      ).json;
      const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
        workspaceBinding: h.workspaceBinding,
        requestId: `ver-bound-${kind}`,
        expectedRevision: sub.revision,
        manifestHash: sub.manifestHash,
      });
      assert.equal(ver.status, 200);
      const prompts = readReviewPromptsFromTrace(h.tracePath);
      assert.equal(prompts.length, 0);
      assert.equal(ver.json.state, "failed");
      assert.equal(ver.json.reviewJobId, null);
      assert.equal((ver.json.checks as { exitCode: number }[])[0].exitCode, 0);
      assert.match(String(ver.json.failureReason), kind === "binary" ? /二进制/ : /拆分/);
      assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
    } finally {
      await h.cleanup();
    }
  }
});

function testReviewBaseline(candidateDir: string, file = "input.txt", text = "alpha\n") {
  const root = join(candidateDir, "baseline");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, file), text);
  const entries = [{ path: file, type: "file" as const, bytes: Buffer.byteLength(text), sha256: sha256Text(text) }];
  return { root, entries, digest: sha256Text(JSON.stringify(entries)) };
}

test("T02-NATIVE-REVIEW: buildIndependentReviewPrompt verifies read bytes against submitted sha256 (matching vs drifted) and preserves verdict instructions under long metadata", () => {
  const testRoot = resolveTestRoot();
  const candDir = mkdtempSync(join(testRoot, "pa-review-prompt-"));
  try {
    const matchedText = "完整内容".repeat(960) + "hello-digest-match\n";
    const matchedDigest = sha256Text(matchedText);
    writeFileSync(join(candDir, "input.txt"), matchedText, "utf8");
    const scannedFiles = new Map<string, { sha256: string; bytes: number }>([
      ["input.txt", { sha256: matchedDigest, bytes: Buffer.byteLength(matchedText, "utf8") }],
    ]);

    const matchedRes = buildIndependentReviewPrompt({
      roundId: "dev-round-match",
      baseline: testReviewBaseline(candDir),
      manifestHash: "m".repeat(64),
      acceptance: [{ id: "AC1", assertion: "check input.txt" }],
      submissionFiles: [{ path: "input.txt", operation: "modify", sha256: matchedDigest }],
      candidateRoot: candDir,
      scannedFiles,
      checks: [
        {
          id: "check-1",
          argv: ["node", "check.mjs"],
          cwd: ".",
          resolvedCwd: candDir,
          candidateId: "cand-1",
          runtime: { nodeVersion: process.version, platform: process.platform, arch: process.arch },
          environment: {},
          environmentFingerprint: "e".repeat(64),
          fingerprint: "f".repeat(64),
          startedAt: "2026-11-23T00:00:00.000Z",
          completedAt: "2026-11-23T00:00:01.000Z",
          exitCode: 0,
          stdout: "",
          stderr: "",
          stdoutPath: "stdout.bin",
          stderrPath: "stderr.bin",
          stdoutBytes: 0,
          stderrBytes: 0,
          stdoutSha256: "0".repeat(64),
          stderrSha256: "0".repeat(64),
        },
      ],
    });
    assert.equal(matchedRes.ok, true);
    if (matchedRes.ok) {
      assert.match(matchedRes.prompt, /BEGIN BASELINE DATA \(input\.txt\) ---\nalpha\n/);
      assert.ok(matchedRes.prompt.includes("hello-digest-match"));
      assert.ok(matchedRes.prompt.includes("- input.txt (modify)"));
      assert.ok(!matchedRes.prompt.includes(`sha256=${matchedDigest}`));
      assert.ok(matchedRes.prompt.includes("REVIEW APPROVED"));
      assert.ok(matchedRes.prompt.includes("REVIEW REJECTED"));
    }

    // Overwrite disk file after scan without updating scannedFiles or submitted sha256
    writeFileSync(join(candDir, "input.txt"), "drifted-secret-bytes\n", "utf8");
    const driftedRes = buildIndependentReviewPrompt({
      roundId: "dev-round-drift",
      baseline: testReviewBaseline(candDir),
      manifestHash: "m".repeat(64),
      acceptance: [{ id: "AC1", assertion: "check input.txt" }],
      submissionFiles: [{ path: "input.txt", operation: "modify", sha256: matchedDigest }],
      candidateRoot: candDir,
      scannedFiles,
      checks: [],
    });
    assert.equal(driftedRes.ok, false);
    assert.doesNotMatch(JSON.stringify(driftedRes), /drifted-secret-bytes/);

    // Long metadata (>70 KiB): must either bound with explicit omission and keep verdict instructions intact, or abort safely
    writeFileSync(join(candDir, "input.txt"), matchedText, "utf8");
    const longAcceptance = Array.from({ length: 120 }, (_, i) => ({
      id: `AC-${i + 1}`,
      assertion: `Assertion ${i + 1}: ${"Z".repeat(700)}`,
    }));
    const longMetaRes = buildIndependentReviewPrompt({
      roundId: "dev-round-long-meta",
      baseline: testReviewBaseline(candDir),
      manifestHash: "m".repeat(64),
      acceptance: longAcceptance,
      submissionFiles: [{ path: "input.txt", operation: "modify", sha256: matchedDigest }],
      candidateRoot: candDir,
      scannedFiles,
      checks: [],
    });
    assert.equal(longMetaRes.ok, false);
    if (!longMetaRes.ok) assert.match(longMetaRes.reason, /acceptance criteria|byte budget/);
  } finally {
    rmSync(candDir, { recursive: true, force: true });
  }
});

test("T02-diff-review: complete sparse changes cover file ends, line endings and the unchanged inventory", () => {
  const dir = mkdtempSync(join(resolveTestRoot(), "pa-review-diff-"));
  try {
    const filler = Array.from({ length: 3900 }, (_, index) => `unchanged-${index}\n`).join("");
    const before = "start\r\n" + filler + "end-before\n";
    const after = "start\n" + filler + "end-after";
    writeFileSync(join(dir, "input.txt"), after);
    const baseline = testReviewBaseline(dir, "input.txt", before);
    const same = { path: "check.cjs", type: "file" as const, bytes: 4, sha256: sha256Text("test") };
    baseline.entries.push(same);
    const changed = { sha256: sha256Text(after), bytes: Buffer.byteLength(after) };
    const scannedFiles = new Map([["input.txt", changed], [same.path, same]]);
    const build = () => buildIndependentReviewPrompt({
      roundId: "r", manifestHash: "m", candidateRoot: dir, checks: [], baseline, scannedFiles,
      acceptance: [{ id: "A1", assertion: "review both end changes" }],
      submissionFiles: [{ path: "input.txt", operation: "modify", sha256: changed.sha256 }],
    });
    const approved = build();
    assert.equal(approved.ok, true);
    if (approved.ok) {
      assert.match(approved.prompt, /Complete diff/);
      assert.ok(approved.prompt.includes('-"start\\r"') && approved.prompt.includes('+"start"'));
      assert.ok(approved.prompt.includes('-"end-before"') && approved.prompt.includes('+"end-after"'));
      assert.ok(approved.prompt.includes('-""'));
      assert.doesNotMatch(approved.prompt, /truncated excerpt|unchanged-1001|check\.cjs/);
    }
    scannedFiles.delete(same.path);
    assert.equal(build().ok, false);
    scannedFiles.set(same.path, same);
    scannedFiles.set("extra.txt", changed);
    assert.equal(build().ok, false);
    scannedFiles.delete("extra.txt");
    writeFileSync(join(baseline.root, "input.txt"), "obsolete-private-text");
    assert.equal(build().ok, false);
    assert.doesNotMatch(JSON.stringify(build()), /obsolete-private-text/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T02-long-instructions: oversize reviews stay draft and restricted file replacement cannot omit its source", async () => {
  const h = await createDevHarness({
    implBackend: "deepseek-harness", initialFiles: { "input.txt": "x".repeat(40_000) },
  });
  try {
    const { review, plan } = await h.draftPlan(undefined, [{ id: "A", assertion: "保留".repeat(11_000) }]);
    assert.equal(review.status, 400);
    assert.match(JSON.stringify(review.json), /拆分方案/);
    assert.equal((await h.api("GET", `/api/collaboration/plans/${plan.planId}`)).json.state, "draft");
    assert.deepEqual(readReviewPromptsFromTrace(h.tracePath, ""), []);
    const approved = await h.createApprovedPlan(undefined, [
      { id: "A", assertion: "保留".repeat(5_000) }, { id: "AC1", assertion: JSON.stringify(h.defaultCommands[0]) },
    ]);
    const frozen = await h.api("POST", "/api/development/rounds", {
      workspaceBinding: h.workspaceBinding, requestId: "freeze-large-source", commands: h.defaultCommands,
      planId: approved.plan.planId, version: approved.plan.version, fingerprint: approved.plan.fingerprint,
    });
    assert.equal(frozen.status, 201, JSON.stringify(frozen.json));
    const dispatch = await h.api("POST", `/api/development/rounds/${frozen.json.id}/dispatch`, {
      workspaceBinding: h.workspaceBinding, requestId: "dispatch-large-source",
      expectedRevision: frozen.json.revision, manifestHash: frozen.json.manifestHash,
    });
    assert.equal(dispatch.status, 400, JSON.stringify(dispatch.json));
    assert.match(JSON.stringify(dispatch.json), /拆分方案/);
    assert.equal(h.host.store!.db.prepare("SELECT id FROM agent_requests WHERE request_id = ?")
      .get(`dev-impl-req-${frozen.json.id}`), undefined);
  } finally {
    await h.cleanup();
  }
});

test("P2-T02 cross-backend: deepseek-harness restricted proposal -> host patch -> codex-app-server review -> explicit apply", async () => {
  const h = await createDevHarness({
    implBackend: "deepseek-harness",
    dshScenario: "proposal-json",
    codexScenario: "ready",
  });
  try {
    const ctx = await h.createApprovedPlan();
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-cross-dsh",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    const disp = await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "disp-cross-dsh",
      expectedRevision: frz.revision,
      manifestHash: frz.manifestHash,
    });
    assert.equal(disp.status, 200);
    assert.equal(disp.json.state, "dispatched");
    const job = await h.waitQueueJob(disp.json.jobId as string);
    assert.equal(readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8"), "alpha-verified\n");
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");

    const sub = await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-cross-dsh",
      expectedRevision: disp.json.revision,
      manifestHash: disp.json.manifestHash,
      report: {
        runId: job.runId,
        manifestHash: disp.json.manifestHash,
        files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
        success: true,
      },
    });
    assert.equal(sub.status, 200);
    const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-cross-dsh",
      expectedRevision: sub.json.revision,
      manifestHash: sub.json.manifestHash,
    });
    assert.equal(ver.status, 200);
    assert.equal(ver.json.state, "verified");
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");

    const app = await h.api("POST", `/api/development/rounds/${frz.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "app-cross-dsh",
      expectedRevision: ver.json.revision,
      manifestHash: ver.json.manifestHash,
      confirmed: true,
    });
    assert.equal(app.status, 200);
    assert.equal(app.json.state, "applied");
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha-verified\n");
  } finally {
    await h.cleanup();
  }
});

test("P2-T02 cross-backend: malformed or duplicate-key DSH proposal fails closed and preserves candidate & original bytes", async () => {
  for (const badScenario of ["malformed-json", "duplicate-key"] as const) {
    const h = await createDevHarness({
      implBackend: "deepseek-harness",
      dshScenario: badScenario,
    });
    try {
      const ctx = await h.createApprovedPlan();
      const frz = (
        await h.api("POST", "/api/development/rounds", {
          workspaceBinding: h.workspaceBinding,
          requestId: `frz-bad-dsh-${badScenario}`,
          planId: ctx.plan.planId,
          version: ctx.plan.version,
          fingerprint: ctx.plan.fingerprint,
          commands: h.defaultCommands,
        })
      ).json;
      const disp = await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: `disp-bad-dsh-${badScenario}`,
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      });
      assert.equal(disp.status, 200, JSON.stringify(disp.json));
      assert.equal(disp.json.state, "failed");
      assert.match(String(disp.json.failureReason ?? ""), /DSH proposal rejected/i);
      assert.equal(readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8"), "alpha\n");
      assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
    } finally {
      await h.cleanup();
    }
  }
});

test("T02-F03: durable binary stdout/stderr (>16KiB non-UTF-8), controlled env fingerprint & no credential leak", async () => {
  const prevSecret = process.env.PA_TEST_SECRET_TOKEN;
  const prevTz = process.env.TZ;
  process.env.PA_TEST_SECRET_TOKEN = "super-secret-do-not-collect";
  process.env.TZ = "UTC";
  const h = await createDevHarness({
    checkScriptBody: `const b = Buffer.alloc(20003, 255);
process.stdout.write(b);
process.stderr.write(b);
if (process.env.PA_TEST_SECRET_TOKEN) process.exit(2);
process.exit(0);
`,
  });
  try {
    const ctx = await h.createApprovedPlan();
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-bin",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    const disp = (
      await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-bin",
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      })
    ).json;
    const job = await h.waitQueueJob(disp.jobId as string);
    const running = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");
    const sub = (
      await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-bin",
        expectedRevision: running.revision,
        manifestHash: running.manifestHash,
        report: {
          runId: job.runId,
          manifestHash: running.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
          success: true,
        },
      })
    ).json;
    const ver1 = (
      await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "ver-bin-1",
        expectedRevision: sub.revision,
        manifestHash: sub.manifestHash,
      })
    ).json;
    assert.equal(ver1.state, "verified");
    const checks1 = ver1.checks as Array<{
      exitCode: number;
      stdoutPath: string;
      stderrPath: string;
      stdoutBytes: number;
      stderrBytes: number;
      stdoutSha256: string;
      stderrSha256: string;
      environmentFingerprint: string;
      environment: Record<string, string>;
    }>;
    assert.equal(checks1[0].exitCode, 0);
    assert.equal(checks1[0].environment.PA_TEST_SECRET_TOKEN, undefined);
    assert.match(checks1[0].environmentFingerprint, /^[a-f0-9]{64}$/);
    const expectedBuf = Buffer.alloc(20003, 255);
    const expectedSha = createHash("sha256").update(expectedBuf).digest("hex");
    assert.equal(checks1[0].stdoutBytes, 20003);
    assert.equal(checks1[0].stderrBytes, 20003);
    assert.equal(checks1[0].stdoutSha256, expectedSha);
    assert.equal(checks1[0].stderrSha256, expectedSha);
    assert.deepEqual(readFileSync(join(h.root, checks1[0].stdoutPath)), expectedBuf);
    assert.deepEqual(readFileSync(join(h.root, checks1[0].stderrPath)), expectedBuf);

    // Changing safe environment TZ changes environmentFingerprint
    process.env.TZ = "Asia/Tokyo";
    const ctx2 = await h.createApprovedPlan();
    const frz2 = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-bin-2",
        planId: ctx2.plan.planId,
        version: ctx2.plan.version,
        fingerprint: ctx2.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    const disp2 = (
      await h.api("POST", `/api/development/rounds/${frz2.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-bin-2",
        expectedRevision: frz2.revision,
        manifestHash: frz2.manifestHash,
      })
    ).json;
    const job2 = await h.waitQueueJob(disp2.jobId as string);
    const running2 = (await h.api("GET", `/api/development/rounds/${frz2.id}`)).json;
    writeFileSync(join(ctx2.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");
    const sub2 = (
      await h.api("POST", `/api/development/rounds/${frz2.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-bin-2",
        expectedRevision: running2.revision,
        manifestHash: running2.manifestHash,
        report: {
          runId: job2.runId,
          manifestHash: running2.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
          success: true,
        },
      })
    ).json;
    const ver2 = (
      await h.api("POST", `/api/development/rounds/${frz2.id}/verify`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "ver-bin-2",
        expectedRevision: sub2.revision,
        manifestHash: sub2.manifestHash,
      })
    ).json;
    const checks2 = ver2.checks as Array<{ environmentFingerprint: string }>;
    assert.notEqual(checks2[0].environmentFingerprint, checks1[0].environmentFingerprint);
  } finally {
    if (prevSecret === undefined) delete process.env.PA_TEST_SECRET_TOKEN;
    else process.env.PA_TEST_SECRET_TOKEN = prevSecret;
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
    await h.cleanup();
  }
});

test("P2-T03: agy implementation restricted proposal + Codex review, and DSH implementation + agy review", async () => {
  const testRoot = resolveTestRoot();
  const proposalDir = mkdtempSync(join(testRoot, "pa-agy-dev-prop-"));
  const proposalFile = join(proposalDir, "proposal.json");
  try {
    // 1) agy implementation + Codex review
    const h1 = await createDevHarness({
      initialFiles: { "input.txt": "alpha\n" },
      implBackend: "agy",
      reviewBackend: "codex-app-server",
      agyScenario: "patch-proposal",
      agyProposalFile: proposalFile,
    });
    try {
      const ctx1 = await h1.createApprovedPlan();
      const providers = h1.host.developmentLoop!.providerStore;
      const [planReviewer] = providers.listSessions().filter(s =>
        s.backend === "codex-app-server" && s.purpose === "planning" && s.candidateId === ctx1.candidate.candidateId,
      );
      assert.ok(planReviewer);
      const frz1 = (
        await h1.api("POST", "/api/development/rounds", {
          workspaceBinding: h1.workspaceBinding,
          requestId: "frz-agy-1",
          planId: ctx1.plan.planId,
          version: ctx1.plan.version,
          fingerprint: ctx1.plan.fingerprint,
          commands: h1.defaultCommands,
        })
      ).json;
      writeFileSync(
        proposalFile,
        JSON.stringify({
          projectId: h1.host.store!.projectId,
          roundId: frz1.id,
          candidateId: ctx1.candidate.candidateId,
          manifestHash: frz1.manifestHash,
          requestId: `dev-impl-req-${frz1.id}`,
          files: [
            {
              path: "input.txt",
              operation: "modify",
              baseSha256: sha256Text("alpha\n"),
              content: "alpha-verified\n",
            },
          ],
        }),
        "utf8",
      );
      const disp1 = await h1.api("POST", `/api/development/rounds/${frz1.id}/dispatch`, {
        workspaceBinding: h1.workspaceBinding,
        requestId: "disp-agy-1",
        expectedRevision: frz1.revision,
        manifestHash: frz1.manifestHash,
      });
      assert.equal(disp1.status, 200, JSON.stringify(disp1.json));
      const job1 = await h1.waitQueueJob(disp1.json.jobId as string);
      assert.equal(readFileSync(join(ctx1.candidate.sourcePath, "input.txt"), "utf8"), "alpha-verified\n");

      const sub1 = await h1.api("POST", `/api/development/rounds/${frz1.id}/submit`, {
        workspaceBinding: h1.workspaceBinding,
        requestId: "sub-agy-1",
        expectedRevision: disp1.json.revision,
        manifestHash: disp1.json.manifestHash,
        report: {
          runId: job1.runId,
          manifestHash: disp1.json.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
          success: true,
        },
      });
      assert.equal(sub1.status, 200, JSON.stringify(sub1.json));

      const ver1 = await h1.api("POST", `/api/development/rounds/${frz1.id}/verify`, {
        workspaceBinding: h1.workspaceBinding,
        requestId: "ver-agy-1",
        expectedRevision: sub1.json.revision,
        manifestHash: sub1.json.manifestHash,
      });
      assert.equal(ver1.status, 200, JSON.stringify(ver1.json));
      assert.equal(ver1.json.state, "verified");
      const verifier = providers.getSession(String(ver1.json.reviewSessionId));
      assert.ok(verifier);
      assert.notEqual(verifier.id, planReviewer.id);
      assert.notEqual(verifier.threadId, planReviewer.threadId);
      assert.notEqual(verifier.id, ver1.json.implementationSessionId);
      assert.deepEqual(verifier.visibility, planReviewer.visibility);
      assert.equal(verifier.purpose, "planning");
      assert.equal(providers.getSession(planReviewer.id)?.status, "active");
      const trace = readFileSync(h1.tracePath, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
      const threads = trace.filter(t => t.method === "thread/start" || t.method === "thread/resume");
      assert.deepEqual(threads.map(t => t.method), ["thread/start", "thread/start"]);
      assert.equal(threads[1].params.sandbox, "read-only");
      assert.equal(trace.filter(t => t.method === "turn/start").length, 2);
      const prompts = readReviewPromptsFromTrace(h1.tracePath);
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /alpha-verified/);
    } finally {
      await h1.cleanup();
    }

    // 2) DSH implementation + agy review
    const h2 = await createDevHarness({
      initialFiles: { "input.txt": "alpha\n" },
      implBackend: "deepseek-harness",
      reviewBackend: "agy",
      dshScenario: "proposal-json",
      agyScenario: "ready",
    });
    try {
      const ctx2 = await h2.createApprovedPlan();
      const frz2 = (
        await h2.api("POST", "/api/development/rounds", {
          workspaceBinding: h2.workspaceBinding,
          requestId: "frz-agy-2",
          planId: ctx2.plan.planId,
          version: ctx2.plan.version,
          fingerprint: ctx2.plan.fingerprint,
          commands: h2.defaultCommands,
        })
      ).json;
      const disp2 = await h2.api("POST", `/api/development/rounds/${frz2.id}/dispatch`, {
        workspaceBinding: h2.workspaceBinding,
        requestId: "disp-agy-2",
        expectedRevision: frz2.revision,
        manifestHash: frz2.manifestHash,
      });
      assert.equal(disp2.status, 200, JSON.stringify(disp2.json));
      const job2 = await h2.waitQueueJob(disp2.json.jobId as string);
      assert.equal(readFileSync(join(ctx2.candidate.sourcePath, "input.txt"), "utf8"), "alpha-verified\n");

      const sub2 = await h2.api("POST", `/api/development/rounds/${frz2.id}/submit`, {
        workspaceBinding: h2.workspaceBinding,
        requestId: "sub-agy-2",
        expectedRevision: disp2.json.revision,
        manifestHash: disp2.json.manifestHash,
        report: {
          runId: job2.runId,
          manifestHash: disp2.json.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
          success: true,
        },
      });
      assert.equal(sub2.status, 200, JSON.stringify(sub2.json));

      const ver2 = await h2.api("POST", `/api/development/rounds/${frz2.id}/verify`, {
        workspaceBinding: h2.workspaceBinding,
        requestId: "ver-agy-2",
        expectedRevision: sub2.json.revision,
        manifestHash: sub2.json.manifestHash,
      });
      assert.equal(ver2.status, 200, JSON.stringify(ver2.json));
      assert.equal(ver2.json.state, "verified");
    } finally {
      await h2.cleanup();
    }
  } finally {
    rmSync(proposalDir, { recursive: true, force: true });
  }
});

test("DEL-F02: DSH failed parent -> child retry binds parent-submitted patch baseline (modify + parent-added file), survives reopen, detects apply conflict, and rejects unregistered drift", async () => {
  const h = await createDevHarness({
    initialFiles: {
      "input.txt": "alpha\n",
      "sentinel.txt": "untouched\n",
    },
    checkScriptBody: `
import fs from "node:fs";
const input = fs.readFileSync("input.txt", "utf8");
const added = fs.existsSync("CHANGELOG.md") ? fs.readFileSync("CHANGELOG.md", "utf8") : "";
process.exit(input.includes("alpha-verified") && added.includes("child-fixed") ? 0 : 1);
`,
    implBackend: "deepseek-harness",
    reviewBackend: "codex-app-server",
    dshScenario: "ready",
  });
  try {
    // Stub DSH runTurn to generate valid restricted JSON proposals using prompt's operation + baseSha256 lines
    const dsh = h.host.dsh!;
    let phase: "parent" | "child" = "parent";
    dsh.runTurn = async (input) => {
      const value = (key: string) => input.prompt.match(new RegExp(`^${key}: (.+)$`, "m"))?.[1] ?? "";
      const parseRule = (relPath: string) => {
        const line = input.prompt.split("\n").find((l: string) => l.startsWith(`- ${relPath}: operation=`));
        assert.ok(line, `missing prompt baseline line for ${relPath}`);
        const m = /operation=(add|modify), baseSha256=(.+)$/.exec(line);
        assert.ok(m, `invalid prompt baseline line: ${line}`);
        return { operation: m[1] as "add" | "modify", baseSha256: JSON.parse(m[2]) as string | null };
      };
      const inputRule = parseRule("input.txt");
      const changelogRule = parseRule("CHANGELOG.md");
      if (phase === "parent") {
        assert.equal(inputRule.operation, "modify");
        assert.equal(changelogRule.operation, "add");
        assert.equal(changelogRule.baseSha256, null);
      } else {
        // Parent legally modified input.txt and added CHANGELOG.md -> child must modify both against parent digests
        assert.equal(inputRule.operation, "modify");
        assert.equal(changelogRule.operation, "modify");
        assert.ok(typeof changelogRule.baseSha256 === "string" && changelogRule.baseSha256.length === 64);
      }
      const proposal = {
        projectId: value("projectId"),
        roundId: value("roundId"),
        candidateId: value("candidateId"),
        manifestHash: value("manifestHash"),
        requestId: value("requestId"),
        files: [
          {
            path: "input.txt",
            ...inputRule,
            content: phase === "parent" ? "wrong-parent\n" : "alpha-verified\n",
          },
          {
            path: "CHANGELOG.md",
            ...changelogRule,
            content: phase === "parent" ? "parent-draft\n" : "child-fixed\n",
          },
        ],
      };
      return {
        status: "succeeded",
        sessionId: input.sessionId ?? "dsh-retry-sess",
        turnId: "turn-dsh-retry",
        messageId: "msg-dsh-retry",
        finalResponse: JSON.stringify(proposal),
        requestedProvider: input.provider ?? "deepseek-official",
        requestedModel: input.model ?? "deepseek-v4-flash",
        requestedEffort: input.effort ?? null,
        actualProvider: input.provider ?? "deepseek-official",
        actualModel: input.model ?? "deepseek-v4-flash",
        actualEffort: input.effort ?? null,
        visibleTools: [],
      };
    };

    const ctx = await h.createApprovedPlan([
      { path: "input.txt", operation: "modify" },
      { path: "CHANGELOG.md", operation: "add" },
    ]);
    const baselineBytesBefore = readFileSync(ctx.candidate.baselinePath);

    // 1) Parent round: freeze -> dispatch -> submit -> verify (fails)
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-dsh-retry-parent",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    const disp1 = (
      await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-dsh-retry-parent",
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      })
    ).json;
    const job1 = await h.waitQueueJob(disp1.jobId as string);
    assert.equal(job1.state, "succeeded");
    assert.equal(readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8"), "wrong-parent\n");
    assert.equal(readFileSync(join(ctx.candidate.sourcePath, "CHANGELOG.md"), "utf8"), "parent-draft\n");

    const cur1 = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    const sub1 = (
      await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-dsh-retry-parent",
        expectedRevision: cur1.revision,
        manifestHash: cur1.manifestHash,
        report: {
          runId: job1.runId,
          manifestHash: cur1.manifestHash,
          files: [
            { path: "input.txt", operation: "modify", sha256: sha256Text("wrong-parent\n") },
            { path: "CHANGELOG.md", operation: "add", sha256: sha256Text("parent-draft\n") },
          ],
          success: true,
        },
      })
    ).json;
    const ver1 = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-dsh-retry-parent",
      expectedRevision: sub1.revision,
      manifestHash: sub1.manifestHash,
    });
    assert.equal(ver1.status, 200);
    assert.equal(ver1.json.state, "failed");

    // 2) Negative check: unregistered candidate drift must be rejected by retryRound
    writeFileSync(join(ctx.candidate.sourcePath, "unregistered.txt"), "rogue\n", "utf8");
    const badRetryDrift = await h.api("POST", `/api/development/rounds/${frz.id}/retry`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "retry-dsh-drift-reject",
      expectedRevision: ver1.json.revision,
      manifestHash: ver1.json.manifestHash,
    });
    assert.equal(badRetryDrift.status, 409);
    rmSync(join(ctx.candidate.sourcePath, "unregistered.txt"), { force: true });

    // 3) Valid child retry -> binds parent submission baseline; original baseline untouched
    const child = (
      await h.api("POST", `/api/development/rounds/${frz.id}/retry`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "retry-dsh-child-ok",
        expectedRevision: ver1.json.revision,
        manifestHash: ver1.json.manifestHash,
      })
    ).json;
    assert.equal(child.parentRoundId, frz.id);
    assert.equal(child.state, "frozen");
    assert.deepEqual(readFileSync(ctx.candidate.baselinePath), baselineBytesBefore);
    const childPb = (child.manifest as { patchBaseline?: { parentRoundId: string; files: Array<{ path: string; operation: string; baseSha256: string | null }> } }).patchBaseline;
    assert.ok(childPb);
    assert.equal(childPb.parentRoundId, frz.id);
    assert.equal(childPb.files.find((f) => f.path === "CHANGELOG.md")?.operation, "modify");
    assert.equal(childPb.files.find((f) => f.path === "CHANGELOG.md")?.baseSha256, sha256Text("parent-draft\n"));

    // Verify child patchBaseline survives DB reopen
    const reopened = WorkspaceStore.open(h.root);
    try {
      const row = reopened.db.prepare("SELECT manifest_json FROM development_rounds WHERE id = ?").get(String(child.id)) as { manifest_json: string };
      const persistedManifest = JSON.parse(row.manifest_json) as { patchBaseline?: { parentRoundId: string } };
      assert.equal(persistedManifest.patchBaseline?.parentRoundId, frz.id);
    } finally {
      reopened.close();
    }

    // 4) Dispatch child -> DSH modifies both input.txt and parent-added CHANGELOG.md -> submit -> verify (verified)
    phase = "child";
    const disp2 = (
      await h.api("POST", `/api/development/rounds/${child.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-dsh-retry-child",
        expectedRevision: child.revision,
        manifestHash: child.manifestHash,
      })
    ).json;
    const job2 = await h.waitQueueJob(disp2.jobId as string);
    assert.equal(job2.state, "succeeded");
    assert.equal(readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8"), "alpha-verified\n");
    assert.equal(readFileSync(join(ctx.candidate.sourcePath, "CHANGELOG.md"), "utf8"), "child-fixed\n");

    const cur2 = (await h.api("GET", `/api/development/rounds/${child.id}`)).json;
    const sub2 = (
      await h.api("POST", `/api/development/rounds/${child.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-dsh-retry-child",
        expectedRevision: cur2.revision,
        manifestHash: cur2.manifestHash,
        report: {
          runId: job2.runId,
          manifestHash: cur2.manifestHash,
          files: [
            { path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") },
            { path: "CHANGELOG.md", operation: "add", sha256: sha256Text("child-fixed\n") },
          ],
          success: true,
        },
      })
    ).json;
    const ver2 = await h.api("POST", `/api/development/rounds/${child.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-dsh-retry-child",
      expectedRevision: sub2.revision,
      manifestHash: sub2.manifestHash,
    });
    assert.equal(ver2.status, 200, JSON.stringify(ver2.json));
    assert.equal(ver2.json.state, "verified", JSON.stringify(ver2.json));

    // 5) Original workspace still untouched; occupied add target in original workspace causes apply conflict
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
    assert.equal(existsSync(join(h.root, "CHANGELOG.md")), false);
    writeFileSync(join(h.root, "CHANGELOG.md"), "external conflict\n", "utf8");
    const conflictApply = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-conflict",
      expectedRevision: ver2.json.revision,
      manifestHash: ver2.json.manifestHash,
      confirmed: true,
    });
    assert.equal(conflictApply.status, 409);
    assert.equal(readFileSync(join(h.root, "CHANGELOG.md"), "utf8"), "external conflict\n");
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");

    const afterConflict = (await h.api("GET", `/api/development/rounds/${child.id}`)).json;
    assert.equal(afterConflict.state, "apply_conflict");
    assert.equal(afterConflict.revision, Number(ver2.json.revision) + 1);

    // 6) Negative guards on apply_conflict recovery:
    // 6a) Reusing old conflicted requestId rejected
    const reuseReq = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-conflict",
      expectedRevision: afterConflict.revision,
      manifestHash: afterConflict.manifestHash,
      confirmed: true,
    });
    assert.equal(reuseReq.status, 409);

    // 6b) Stale revision rejected
    const staleRev = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-stale-rev",
      expectedRevision: ver2.json.revision,
      manifestHash: afterConflict.manifestHash,
      confirmed: true,
    });
    assert.equal(staleRev.status, 409);

    // 6c) Wrong manifestHash rejected
    const wrongHash = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-wrong-hash",
      expectedRevision: afterConflict.revision,
      manifestHash: "0".repeat(64),
      confirmed: true,
    });
    assert.equal(wrongHash.status, 409);

    // 6d) Non-owner rejected
    const nonOwner = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-non-owner",
      expectedRevision: afterConflict.revision,
      manifestHash: afterConflict.manifestHash,
      confirmed: true,
      viewerRoleId: "review",
    });
    assert.equal(nonOwner.status, 403);

    // 6e) Missing confirmed: true rejected
    const noConfirm = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-no-confirm",
      expectedRevision: afterConflict.revision,
      manifestHash: afterConflict.manifestHash,
      confirmed: false,
    });
    assert.equal(noConfirm.status, 400);

    // 6f) Unresolved conflict still rejected and does not overwrite user's file
    const stillConflicted = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-still-conflicted",
      expectedRevision: afterConflict.revision,
      manifestHash: afterConflict.manifestHash,
      confirmed: true,
    });
    assert.equal(stillConflicted.status, 409);
    assert.equal(readFileSync(join(h.root, "CHANGELOG.md"), "utf8"), "external conflict\n");
    const afterSecondConflict = (await h.api("GET", `/api/development/rounds/${child.id}`)).json;
    assert.equal(afterSecondConflict.state, "apply_conflict");

    // 6g) Candidate drift rejected even after workspace conflict is removed
    rmSync(join(h.root, "CHANGELOG.md"), { force: true });
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "drifted-candidate\n", "utf8");
    const driftedApply = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-cand-drift",
      expectedRevision: afterSecondConflict.revision,
      manifestHash: afterSecondConflict.manifestHash,
      confirmed: true,
    });
    assert.equal(driftedApply.status, 409);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
    assert.equal(existsSync(join(h.root, "CHANGELOG.md")), false);
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");

    const beforeRecovery = (await h.api("GET", `/api/development/rounds/${child.id}`)).json;
    assert.equal(beforeRecovery.state, "apply_conflict");

    // 7) Explicit recovery succeeds after conflict resolved -> applied, writePermission=false, idempotent repeat
    const recovered = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-recover-ok",
      expectedRevision: beforeRecovery.revision,
      manifestHash: beforeRecovery.manifestHash,
      confirmed: true,
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
    assert.equal(recovered.json.state, "applied");
    assert.equal(recovered.json.writePermission, false);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha-verified\n");
    assert.equal(readFileSync(join(h.root, "CHANGELOG.md"), "utf8"), "child-fixed\n");
    assert.equal(readFileSync(join(h.root, "sentinel.txt"), "utf8"), "untouched\n");

    // Idempotent replay with same requestId returns applied without overwriting subsequent edits
    writeFileSync(join(h.root, "input.txt"), "post-apply-user-edit\n", "utf8");
    const replayApplied = await h.api("POST", `/api/development/rounds/${child.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-dsh-retry-recover-ok",
      expectedRevision: beforeRecovery.revision,
      manifestHash: beforeRecovery.manifestHash,
      confirmed: true,
    });
    assert.equal(replayApplied.status, 200);
    assert.equal(replayApplied.json.state, "applied");
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "post-apply-user-edit\n");

    // Parent round remains failed
    assert.equal((await h.api("GET", `/api/development/rounds/${frz.id}`)).json.state, "failed");
    assert.equal(readFileSync(join(h.root, "sentinel.txt"), "utf8"), "untouched\n");
  } finally {
    await h.cleanup();
  }
});

test("DEL-F02 round-002: apply_conflict preserves partial committedPaths, blocks tampering, and explicitly recovers after reopen", async () => {
  let injectMidConflict = true;
  let workspaceRootRef = "";
  const h = await createDevHarness({
    initialFiles: {
      "input.txt": "alpha\n",
      "second.txt": "beta\n",
    },
    checkScriptBody: `
import fs from "node:fs";
const a = fs.readFileSync("input.txt", "utf8").trim();
const b = fs.readFileSync("second.txt", "utf8").trim();
process.exit(a === "alpha-verified" && b === "beta-verified" ? 0 : 1);
`,
    onDevelopmentApplyStage: async (stage, ctx) => {
      if (stage === "after_file_commit" && ctx.path === "input.txt" && injectMidConflict) {
        injectMidConflict = false;
        // Simulate external modification of second.txt right after input.txt committed
        writeFileSync(join(workspaceRootRef, "second.txt"), "external-mid-conflict\n", "utf8");
      }
    },
  });
  workspaceRootRef = h.root;
  try {
    const ctx = await h.createApprovedPlan([
      { path: "input.txt", operation: "modify" },
      { path: "second.txt", operation: "modify" },
    ]);
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-partial-conflict",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    const disp = (
      await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-partial-conflict",
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      })
    ).json;
    const job = await h.waitQueueJob(disp.jobId as string);
    const cur = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");
    writeFileSync(join(ctx.candidate.sourcePath, "second.txt"), "beta-verified\n", "utf8");
    const sub = (
      await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-partial-conflict",
        expectedRevision: cur.revision,
        manifestHash: cur.manifestHash,
        report: {
          runId: job.runId,
          manifestHash: cur.manifestHash,
          files: [
            { path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") },
            { path: "second.txt", operation: "modify", sha256: sha256Text("beta-verified\n") },
          ],
          success: true,
        },
      })
    ).json;
    const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-partial-conflict",
      expectedRevision: sub.revision,
      manifestHash: sub.manifestHash,
    });
    assert.equal(ver.status, 200);
    assert.equal(ver.json.state, "verified");

    // 1) Apply commits input.txt, then hits conflict on second.txt -> apply_conflict with appliedPaths=["input.txt"]
    const firstApply = await h.api("POST", `/api/development/rounds/${frz.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-partial-1",
      expectedRevision: ver.json.revision,
      manifestHash: ver.json.manifestHash,
      confirmed: true,
    });
    assert.equal(firstApply.status, 409);
    const conflicted = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    assert.equal(conflicted.state, "apply_conflict");
    assert.deepEqual(conflicted.appliedPaths, ["input.txt"]);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha-verified\n");
    assert.equal(readFileSync(join(h.root, "second.txt"), "utf8"), "external-mid-conflict\n");

    // 2) Close and reopen server/store while in apply_conflict
    await h.server.close();
    await h.host.developmentLoop?.close();
    await h.host.orchestrator?.close();
    await h.host.queue?.close();
    h.host.store?.close();
    h.host.store = null;

    const reopenedStore = WorkspaceStore.open(h.root);
    const reopenedHost: WorkspaceHost = { store: reopenedStore, codex: h.host.codex };
    const reopenedServer = await startServer(reopenedHost, { token: "reopen-token" });
    try {
      const req = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`${reopenedServer.url}${path}`, {
          method,
          headers: {
            "x-pa-token": "reopen-token",
            origin: reopenedServer.url,
            "content-type": "application/json",
            connection: "close",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };
      const st = await req("GET", "/api/state");
      const binding = st.json.workspaceBinding;
      const reloaded = (await req("GET", `/api/development/rounds/${frz.id}`)).json;
      assert.equal(reloaded.state, "apply_conflict");
      assert.deepEqual(reloaded.appliedPaths, ["input.txt"]);

      // 3) If user modified already-committed input.txt, recovery must NOT overwrite it
      writeFileSync(join(h.root, "second.txt"), "beta\n", "utf8");
      writeFileSync(join(h.root, "input.txt"), "user-edited-committed\n", "utf8");
      const tamperedCommitted = await req("POST", `/api/development/rounds/${frz.id}/apply`, {
        workspaceBinding: binding,
        requestId: "apply-partial-tampered-committed",
        expectedRevision: reloaded.revision,
        manifestHash: reloaded.manifestHash,
        confirmed: true,
      });
      assert.equal(tamperedCommitted.status, 409);
      assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "user-edited-committed\n");
      assert.equal(readFileSync(join(h.root, "second.txt"), "utf8"), "beta\n");

      // 4) Restore committed input.txt to verified bytes -> explicit recovery completes second.txt cleanly
      writeFileSync(join(h.root, "input.txt"), "alpha-verified\n", "utf8");
      const beforeFinal = (await req("GET", `/api/development/rounds/${frz.id}`)).json;
      const recovered = await req("POST", `/api/development/rounds/${frz.id}/apply`, {
        workspaceBinding: binding,
        requestId: "apply-partial-recover-final",
        expectedRevision: beforeFinal.revision,
        manifestHash: beforeFinal.manifestHash,
        confirmed: true,
      });
      assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
      assert.equal(recovered.json.state, "applied");
      assert.equal(recovered.json.writePermission, false);
      assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha-verified\n");
      assert.equal(readFileSync(join(h.root, "second.txt"), "utf8"), "beta-verified\n");
    } finally {
      await reopenedServer.close();
      await reopenedHost.developmentLoop?.close();
      await reopenedHost.orchestrator?.close();
      await reopenedHost.queue?.close();
      reopenedStore.close();
    }
  } finally {
    await h.cleanup();
  }
});

test("P4-T02 round-003: lightweight round closure enforces stage order, fault-injection recovery across all 3 stages, real summary metadata, idempotency, and production lifecycle snapshot", async () => {
  const injectedFailures = new Set<string>(["permission_closed", "summary_committed", "references_released"]);
  const observedStages: string[] = [];
  const h = await createDevHarness({
    onDevelopmentClosureStage: (stage) => {
      observedStages.push(stage);
      if (injectedFailures.has(stage)) {
        injectedFailures.delete(stage);
        throw new Error(`injected ${stage} failure Bearer sk-secret99999999`);
      }
    },
  });
  try {
    const ctx = await h.createApprovedPlan();
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-close-1",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    assert.equal((frz.closure as { status: string }).status, "pending");

    // Active round cannot be closed
    const closeFrozen = await h.api("POST", `/api/development/rounds/${frz.id}/close`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "close-frozen-reject",
      expectedRevision: frz.revision,
      manifestHash: frz.manifestHash,
      confirmed: true,
    });
    assert.equal(closeFrozen.status, 409);

    const disp = (
      await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-close-1",
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      })
    ).json;
    const job = await h.waitQueueJob(disp.jobId as string);
    const cur = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");
    const sub = (
      await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-close-1",
        expectedRevision: cur.revision,
        manifestHash: cur.manifestHash,
        report: {
          runId: job.runId,
          manifestHash: cur.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
          success: true,
        },
      })
    ).json;
    const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-close-1",
      expectedRevision: sub.revision,
      manifestHash: sub.manifestHash,
    });
    assert.equal(ver.status, 200);
    assert.equal(ver.json.state, "verified");

    const app = await h.api("POST", `/api/development/rounds/${frz.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "app-close-1",
      expectedRevision: ver.json.revision,
      manifestHash: ver.json.manifestHash,
      confirmed: true,
    });
    assert.equal(app.status, 200);
    assert.equal(app.json.state, "applied");

    // 1) Initial close hits permission_closed hook failure -> visible sanitized lastError, writePermission=false
    const closeOp = "close-op-recover-1";
    const fail1 = await h.api("POST", `/api/development/rounds/${frz.id}/close`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: app.json.revision,
      manifestHash: app.json.manifestHash,
      confirmed: true,
    });
    assert.equal(fail1.status, 409);
    const after1 = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    const c1 = after1.closure as { status: string; stage: string; lastError: { message: string } | null };
    assert.equal(c1.status, "blocked");
    assert.equal(c1.stage, "permission_closed");
    assert.ok(c1.lastError?.message.includes("injected permission_closed failure"));
    assert.ok(!c1.lastError?.message.includes("sk-secret99999999"));
    assert.equal(after1.writePermission, false);

    // 2) Recover hits summary_committed hook failure
    const fail2 = await h.api("POST", `/api/development/rounds/${frz.id}/close/recover`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: after1.revision,
      manifestHash: after1.manifestHash,
      confirmed: true,
    });
    assert.equal(fail2.status, 409);
    const after2 = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    const c2 = after2.closure as { status: string; stage: string; summaryVersion: number | null };
    assert.equal(c2.status, "blocked");
    assert.equal(c2.stage, "summary_committed");
    assert.ok((c2.summaryVersion ?? 0) >= 1);

    // 3) Recover hits references_released hook failure
    const fail3 = await h.api("POST", `/api/development/rounds/${frz.id}/close/recover`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: after2.revision,
      manifestHash: after2.manifestHash,
      confirmed: true,
    });
    assert.equal(fail3.status, 409);
    const after3 = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    const c3 = after3.closure as { status: string; stage: string };
    assert.equal(c3.status, "blocked");
    assert.equal(c3.stage, "references_released");

    // 4) Final recover completes cleanly with zero duplicate stage executions
    const done = await h.api("POST", `/api/development/rounds/${frz.id}/close/recover`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: after3.revision,
      manifestHash: after3.manifestHash,
      confirmed: true,
    });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    const doneClosure = done.json.closure as { status: string; stage: string; revision: number; summaryVersion: number };
    assert.equal(doneClosure.status, "complete");
    assert.equal(doneClosure.stage, "complete");
    assert.deepEqual(observedStages, ["permission_closed", "summary_committed", "references_released"]);

    // 5) Replay with same requestId is 100% idempotent (zero revision/version delta)
    const replay = await h.api("POST", `/api/development/rounds/${frz.id}/close`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: done.json.revision,
      manifestHash: done.json.manifestHash,
      confirmed: true,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.revision, done.json.revision);
    assert.equal((replay.json.closure as { revision: number }).revision, doneClosure.revision);

    // 6) Verify real summary content has NO hardcoded 'single Codex backend' and records real backends + actualEffort=unknown
    const sumRes = await h.api("GET", `/api/rounds/${frz.id}/summary`);
    assert.equal(sumRes.status, 200);
    const md = String(sumRes.json.markdown ?? "");
    assert.ok(!md.includes("single Codex backend"));
    assert.ok(md.includes("codex-app-server"));
    assert.ok(md.includes("actualEffort=unknown"));

    // 7) Verify production lifecycle snapshot for dev round vs null for ordinary draft round
    const lifecycle = h.host.developmentLoop!.createLifecycleProvider();
    const snap = await lifecycle.readRound({
      projectId: h.host.store!.projectId,
      taskId: String(ctx.task.id),
      roundId: String(frz.id),
    });
    assert.ok(snap);
    assert.equal(snap.permission, "closed");
    assert.equal(snap.adoption, "applied");
    assert.equal(snap.verdict, "verified");

    const draftSnap = await lifecycle.readRound({
      projectId: h.host.store!.projectId,
      taskId: String(ctx.task.id),
      roundId: "non-existent-ordinary-round",
    });
    assert.equal(draftSnap, null);
  } finally {
    await h.cleanup();
  }
});

test("P4-T02 round-004 LC-F01: blocked close re-evaluates after explicit apply and foreign consumer release, updates summary only on substantive change, and stays idempotent across reopen", async () => {
  const h = await createDevHarness();
  let reopenedServer: Awaited<ReturnType<typeof startServer>> | null = null;
  let reopenedStore: WorkspaceStore | null = null;
  try {
    const ctx = await h.createApprovedPlan();
    const frz = (
      await h.api("POST", "/api/development/rounds", {
        workspaceBinding: h.workspaceBinding,
        requestId: "frz-lcf01-1",
        planId: ctx.plan.planId,
        version: ctx.plan.version,
        fingerprint: ctx.plan.fingerprint,
        commands: h.defaultCommands,
      })
    ).json;
    const disp = (
      await h.api("POST", `/api/development/rounds/${frz.id}/dispatch`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "disp-lcf01-1",
        expectedRevision: frz.revision,
        manifestHash: frz.manifestHash,
      })
    ).json;
    const job = await h.waitQueueJob(disp.jobId as string);
    const cur = (await h.api("GET", `/api/development/rounds/${frz.id}`)).json;
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n", "utf8");
    const sub = (
      await h.api("POST", `/api/development/rounds/${frz.id}/submit`, {
        workspaceBinding: h.workspaceBinding,
        requestId: "sub-lcf01-1",
        expectedRevision: cur.revision,
        manifestHash: cur.manifestHash,
        report: {
          runId: job.runId,
          manifestHash: cur.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
          success: true,
        },
      })
    ).json;
    const ver = await h.api("POST", `/api/development/rounds/${frz.id}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-lcf01-1",
      expectedRevision: sub.revision,
      manifestHash: sub.manifestHash,
    });
    assert.equal(ver.status, 200);
    assert.equal(ver.json.state, "verified");

    // Also attach an external foreign consumer to verify foreign-consumer blocking + re-evaluation
    const resStore = new ResourceStore(h.host.store!);
    const candResource = resStore.list().find((r) => r.kind === "candidate" && r.producerId === ctx.candidate.candidateId);
    assert.ok(candResource);
    resStore.retain({
      projectId: h.host.store!.projectId,
      resourceId: candResource.resourceId,
      operationId: "attach-foreign-lcf01",
      consumer: {
        consumerId: "external-inspector-lcf01",
        taskId: String(ctx.task.id),
        roundId: String(ctx.round.id),
        reason: "external inspection",
        releaseCondition: "external inspector exits",
        nextTrigger: "recover closure",
      },
    });

    // 1) Close while verified -> blocked with UNAPPLIED_CANDIDATE and ACTIVE_FOREIGN_CONSUMER
    const closeOp = "close-op-lcf01-1";
    const blocked1 = await h.api("POST", `/api/development/rounds/${frz.id}/close`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: ver.json.revision,
      manifestHash: ver.json.manifestHash,
      confirmed: true,
    });
    assert.equal(blocked1.status, 200, JSON.stringify(blocked1.json));
    const c1 = blocked1.json.closure as {
      status: string;
      stage: string;
      summaryVersion: number;
      blockedResources: Array<{ reason: string; consumerId: string }>;
    };
    assert.equal(c1.status, "blocked");
    assert.equal(c1.stage, "references_released");
    assert.ok(c1.blockedResources.some((b) => b.reason === "UNAPPLIED_CANDIDATE"));
    assert.ok(c1.blockedResources.some((b) => b.reason === "ACTIVE_FOREIGN_CONSUMER" && b.consumerId === "external-inspector-lcf01"));

    const sumBeforeApply = await h.api("GET", `/api/rounds/${frz.id}/summary`);
    assert.equal(sumBeforeApply.status, 200);
    const verBeforeApply = (sumBeforeApply.json.locator as { version: number }).version;
    assert.ok(String(sumBeforeApply.json.markdown).includes("applyState=verified"));

    // 2) Recover while still unapplied & foreign consumer active -> stays blocked, NO summary version bump
    const blocked2 = await h.api("POST", `/api/development/rounds/${frz.id}/close/recover`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: blocked1.json.revision,
      manifestHash: blocked1.json.manifestHash,
      confirmed: true,
    });
    assert.equal(blocked2.status, 200);
    const c2 = blocked2.json.closure as {
      status: string;
      stage: string;
      summaryVersion: number;
      blockedResources: Array<{ reason: string }>;
    };
    assert.equal(c2.status, "blocked");
    assert.equal(c2.summaryVersion, verBeforeApply);

    // 3) Explicitly apply candidate -> then recover with same requestId
    //    UNAPPLIED_CANDIDATE must clear and summary must update to applyState=applied,
    //    while ACTIVE_FOREIGN_CONSUMER still blocks (and foreign consumer is NOT released).
    const app = await h.api("POST", `/api/development/rounds/${frz.id}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "app-lcf01-1",
      expectedRevision: blocked2.json.revision,
      manifestHash: blocked2.json.manifestHash,
      confirmed: true,
    });
    assert.equal(app.status, 200);
    assert.equal(app.json.state, "applied");

    const afterApplyRecover = await h.api("POST", `/api/development/rounds/${frz.id}/close/recover`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: app.json.revision,
      manifestHash: app.json.manifestHash,
      confirmed: true,
    });
    assert.equal(afterApplyRecover.status, 200, JSON.stringify(afterApplyRecover.json));
    const c3 = afterApplyRecover.json.closure as {
      status: string;
      stage: string;
      summaryVersion: number;
      blockedResources: Array<{ reason: string; consumerId: string }>;
    };
    assert.equal(c3.status, "blocked");
    assert.equal(c3.blockedResources.some((b) => b.reason === "UNAPPLIED_CANDIDATE"), false);
    assert.equal(c3.blockedResources.length, 1);
    assert.equal(c3.blockedResources[0].reason, "ACTIVE_FOREIGN_CONSUMER");
    assert.equal(c3.blockedResources[0].consumerId, "external-inspector-lcf01");

    const sumAfterApply = await h.api("GET", `/api/rounds/${frz.id}/summary`);
    assert.equal(sumAfterApply.status, 200);
    const verAfterApply = (sumAfterApply.json.locator as { version: number }).version;
    assert.equal(verAfterApply, verBeforeApply + 1);
    assert.ok(String(sumAfterApply.json.markdown).includes("applyState=applied"));
    assert.ok(!String(sumAfterApply.json.markdown).includes("applyState=verified"));
    assert.ok(String(sumAfterApply.json.markdown).includes("applied to workspace; ready for controlled space cleanup"));

    // Verify foreign consumer is STILL active (never released by this round)
    const candAfterApply = resStore.get(candResource.resourceId);
    assert.equal(
      candAfterApply.consumers.find((c) => c.consumerId === "external-inspector-lcf01")?.state,
      "active",
    );

    // 4) Release external foreign consumer -> recover with same requestId -> completes WITHOUT bumping summary version
    resStore.release({
      projectId: h.host.store!.projectId,
      resourceId: candResource.resourceId,
      operationId: "release-foreign-lcf01",
      consumerId: "external-inspector-lcf01",
    });

    const completed = await h.api("POST", `/api/development/rounds/${frz.id}/close/recover`, {
      workspaceBinding: h.workspaceBinding,
      requestId: closeOp,
      expectedRevision: afterApplyRecover.json.revision,
      manifestHash: afterApplyRecover.json.manifestHash,
      confirmed: true,
    });
    assert.equal(completed.status, 200, JSON.stringify(completed.json));
    const cDone = completed.json.closure as {
      status: string;
      stage: string;
      revision: number;
      summaryVersion: number;
      blockedResources: unknown[];
    };
    assert.equal(cDone.status, "complete");
    assert.equal(cDone.stage, "complete");
    assert.equal(cDone.blockedResources.length, 0);
    assert.equal(cDone.summaryVersion, verAfterApply);

    // 5) Reopen the SAME isolated project -> idempotent close/recover keeps exact versions and revisions
    const projectRoot = h.root;
    await h.server.close();
    h.host.store?.close();
    h.host.store = null;

    reopenedStore = WorkspaceStore.open(projectRoot);
    const reopenedHost: WorkspaceHost = { store: reopenedStore };
    reopenedServer = await startServer(reopenedHost, { token: "reopen-lcf01-token" });
    const stateRes = await fetch(`${reopenedServer.url}/api/state`, {
      headers: { "x-pa-token": "reopen-lcf01-token" },
    });
    const reopenedBinding = (JSON.parse(await stateRes.text()) as { workspaceBinding: unknown }).workspaceBinding;

    const replayRecover = await fetch(`${reopenedServer.url}/api/development/rounds/${frz.id}/close/recover`, {
      method: "POST",
      headers: {
        "x-pa-token": "reopen-lcf01-token",
        origin: reopenedServer.url,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        workspaceBinding: reopenedBinding,
        requestId: closeOp,
        expectedRevision: completed.json.revision,
        manifestHash: completed.json.manifestHash,
        confirmed: true,
      }),
    });
    assert.equal(replayRecover.status, 200);
    const replayJson = JSON.parse(await replayRecover.text()) as {
      revision: number;
      closure: { status: string; revision: number; summaryVersion: number };
    };
    assert.equal(replayJson.revision, completed.json.revision);
    assert.equal(replayJson.closure.status, "complete");
    assert.equal(replayJson.closure.revision, cDone.revision);
    assert.equal(replayJson.closure.summaryVersion, verAfterApply);
  } finally {
    await reopenedServer?.close();
    reopenedStore?.close();
    await h.cleanup();
  }
});

test("P3-T03 round-005 CTX-F04: buildIndependentReviewPrompt never truncates mandatory frozen acceptance criteria, reallocates partition budget when total fits, and verifyRound blocks before sending incomplete review request", async () => {
  const testRoot = resolveTestRoot();
  const candDir = mkdtempSync(join(testRoot, "pa-ctx-f04-prompt-"));
  try {
    const fileText = "ctx-f04-content\n";
    const fileDigest = sha256Text(fileText);
    writeFileSync(join(candDir, "input.txt"), fileText, "utf8");
    const scannedFiles = new Map<string, { sha256: string; bytes: number }>([
      ["input.txt", { sha256: fileDigest, bytes: Buffer.byteLength(fileText, "utf8") }],
    ]);

    const buildWith = (acceptance: Array<{ id: string; assertion: string }>) =>
      buildIndependentReviewPrompt({
        roundId: "dev-round-f04",
        baseline: testReviewBaseline(candDir),
        manifestHash: "m".repeat(64),
        acceptance,
        submissionFiles: [{ path: "input.txt", operation: "modify", sha256: fileDigest }],
        candidateRoot: candDir,
        scannedFiles,
        checks: [],
      });

    // 1. Exact 324,025-byte criterion ending with MUST_KEEP_FINAL_CRITERION (round-004 remaining.mjs counterexample) -> MUST block
    const tailMarker = "MUST_KEEP_FINAL_CRITERION";
    const oversize324k = `${"A".repeat(324_025 - tailMarker.length)}${tailMarker}`;
    assert.equal(Buffer.byteLength(oversize324k, "utf8"), 324_025);
    const res324k = buildWith([{ id: "AC-OVERSIZE", assertion: oversize324k }]);
    assert.equal(res324k.ok, false, "324025-byte mandatory criterion must be blocked, never truncated ok");
    if (!res324k.ok) {
      assert.match(res324k.reason, /acceptance criteria|byte budget/i);
    }

    // 2. Multiple criteria cumulatively exceeding 65,536 UTF-8 bytes -> MUST block
    const multiOver = Array.from({ length: 12 }, (_, i) => ({
      id: `AC-MULTI-${i + 1}`,
      assertion: `${"B".repeat(5_800)}-TAIL-${i + 1}`,
    }));
    const resMultiOver = buildWith(multiOver);
    assert.equal(resMultiOver.ok, false, "cumulative multi-criteria > 65536 bytes must block");

    // 3. Multi-byte UTF-8 Chinese + emoji exceeding 65,536 UTF-8 bytes (even with JS string .length < 65,536) -> MUST block
    const utf8Over = `${"严".repeat(12_000)}${"🚀".repeat(8_000)}-${tailMarker}`;
    assert.ok(utf8Over.length < 65_536, "JS UTF-16 length is below 65536");
    assert.ok(Buffer.byteLength(utf8Over, "utf8") > 65_536, "UTF-8 byte length exceeds 65536");
    const resUtf8Over = buildWith([{ id: "AC-UTF8-OVER", assertion: utf8Over }]);
    assert.equal(resUtf8Over.ok, false, "multi-byte UTF-8 exceeding 65536 bytes must block");

    // 4. Partition-boundary positive control: exceeds old 40% acceptance partition (~25 KiB) with Chinese/emoji (~33 KiB UTF-8)
    //    but fits within 65,536 total budget -> MUST reallocate and preserve 100% verbatim!
    const partitionCrossing = `${"核".repeat(10_000)}${"✅".repeat(800)}-${tailMarker}`;
    const pcBytes = Buffer.byteLength(partitionCrossing, "utf8");
    assert.ok(pcBytes > 30_000 && pcBytes < 40_000);
    const resPartitionOk = buildWith([
      { id: "AC-PART-1", assertion: partitionCrossing },
      { id: "AC-PART-2", assertion: "FINAL_ORDERED_CRITERION_CHECK" },
    ]);
    assert.equal(resPartitionOk.ok, true, "criteria exceeding old 40% partition but fitting total budget must succeed");
    if (resPartitionOk.ok) {
      assert.ok(Buffer.byteLength(resPartitionOk.prompt, "utf8") <= 65_536);
      assert.ok(resPartitionOk.prompt.includes(partitionCrossing));
      assert.ok(resPartitionOk.prompt.includes(tailMarker));
      assert.ok(resPartitionOk.prompt.includes("FINAL_ORDERED_CRITERION_CHECK"));
      assert.ok(resPartitionOk.prompt.includes("REVIEW APPROVED"));
      assert.ok(resPartitionOk.prompt.includes("REVIEW REJECTED"));
    }
  } finally {
    rmSync(candDir, { recursive: true, force: true });
  }

  // 5. A plan which fits the earlier stages may still leave too little space
  //    for complete verification evidence. Block without sending a partial review.
  const h = await createDevHarness({
    codexScenario: "ready",
    checkScriptBody: "process.exit(0);",
  });
  try {
    const tailMarker = "MUST_KEEP_FINAL_CRITERION";
    const longCriteria = [
      { id: "AC1", assertion: JSON.stringify(h.defaultCommands[0]) },
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `AC-F04-${i + 1}`,
        assertion: i === 9 ? `${"严".repeat(2_000)}-${tailMarker}` : `${"X".repeat(6_000)}-ITEM-${i + 1}`,
      })),
    ];
    const ctx = await h.createApprovedPlan(
      [{ path: "input.txt", operation: "modify" }],
      longCriteria,
    );
    const planPrompts = readReviewPromptsFromTrace(h.tracePath, "[Collaboration Planning Turn");
    assert.equal(planPrompts.length, 1);
    assert.equal(planPrompts[0].split(tailMarker).length, 2);
    assert.ok(planPrompts[0].includes("Implement verified loop"));

    const frzRes = await h.api("POST", "/api/development/rounds", {
      workspaceBinding: h.workspaceBinding,
      requestId: "frz-ctx-f04",
      planId: ctx.plan.planId,
      version: ctx.plan.version,
      fingerprint: ctx.plan.fingerprint,
      commands: h.defaultCommands,
    });
    assert.equal(frzRes.status, 201);
    const roundId = frzRes.json.id as string;

    const dispRes = await h.api("POST", `/api/development/rounds/${roundId}/dispatch`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "disp-ctx-f04",
      expectedRevision: frzRes.json.revision,
      manifestHash: frzRes.json.manifestHash,
    });
    assert.equal(dispRes.status, 200, JSON.stringify(dispRes.json));
    assert.equal(dispRes.json.state, "dispatched");
    const job = await h.waitQueueJob(dispRes.json.jobId as string);
    const sent = readReviewPromptsFromTrace(h.tracePath, "[Development Implementation Dispatch]");
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes(tailMarker) && sent[0].includes("Do not run external shell commands"));
    writeFileSync(join(ctx.candidate.sourcePath, "input.txt"), "alpha-verified\n" + "y".repeat(8_000), "utf8");
    const candFileAfterImpl = readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8");
    const subRes = await h.api("POST", `/api/development/rounds/${roundId}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-ctx-f04",
      expectedRevision: dispRes.json.revision,
      manifestHash: dispRes.json.manifestHash,
      report: {
        runId: job.runId,
        manifestHash: dispRes.json.manifestHash,
        files: [{ path: "input.txt", operation: "modify", sha256: sha256Text(candFileAfterImpl) }],
        success: true,
      },
    });
    assert.equal(subRes.status, 200, JSON.stringify(subRes.json));
    assert.equal(subRes.json.state, "submitted");

    // Capture candidate & user bytes before verify
    const candFileBefore = readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8");
    const userFileBefore = readFileSync(join(h.root, "input.txt"), "utf8");

    const verRes = await h.api("POST", `/api/development/rounds/${roundId}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-ctx-f04",
      expectedRevision: subRes.json.revision,
      manifestHash: subRes.json.manifestHash,
    });
    assert.equal(verRes.status, 200, JSON.stringify(verRes.json));
    assert.equal(verRes.json.state, "failed", "verifyRound must fail rather than verify with truncated criteria");
    assert.equal(verRes.json.reviewJobId, null, "verifyRound must not submit a review job when prompt build blocks");
    assert.match(String(verRes.json.failureReason ?? ""), /拆分方案/);

    // Confirm NO review agent_request was created/sent
    const reviewReqRow = h.host.store!.db
      .prepare("SELECT id FROM agent_requests WHERE request_id = ?")
      .get(`dev-verify-req-${roundId}`);
    assert.equal(reviewReqRow, undefined, "no truncated review agent_request may be created");

    // Confirm apply is blocked and candidate + user file bytes are preserved
    const applyRes = await h.api("POST", `/api/development/rounds/${roundId}/apply`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "apply-ctx-f04",
      expectedRevision: verRes.json.revision,
      manifestHash: verRes.json.manifestHash,
      confirmed: true,
    });
    assert.equal(applyRes.status, 409, "applyRound must reject failed round");
    assert.equal(readFileSync(join(ctx.candidate.sourcePath, "input.txt"), "utf8"), candFileBefore);
    assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), userFileBefore);
  } finally {
    await h.cleanup();
  }
});

test("dispatched development rounds expose linked run_queue_jobs.state as jobState", async () => {
  const h = await createDevHarness();
  try {
    const ctx = await h.createApprovedPlan();
    const frzRes = await h.api("POST", "/api/development/rounds", {
      workspaceBinding: h.workspaceBinding,
      requestId: "frz-job-state",
      planId: ctx.plan.planId,
      version: ctx.plan.version,
      fingerprint: ctx.plan.fingerprint,
      commands: h.defaultCommands,
    });
    assert.equal(frzRes.status, 201, JSON.stringify(frzRes.json));
    assert.equal(frzRes.json.jobId, null);
    assert.equal(frzRes.json.jobState, null);

    const roundId = String(frzRes.json.id);
    const dispRes = await h.api("POST", `/api/development/rounds/${roundId}/dispatch`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "disp-job-state",
      expectedRevision: frzRes.json.revision,
      manifestHash: frzRes.json.manifestHash,
    });
    assert.equal(dispRes.status, 200, JSON.stringify(dispRes.json));
    assert.equal(dispRes.json.state, "dispatched");
    const jobId = String(dispRes.json.jobId);
    assert.ok(jobId);

    const job = await h.waitQueueJob(jobId);
    assert.equal(job.state, "succeeded");

    const singleRes = await h.api("GET", `/api/development/rounds/${roundId}`);
    assert.equal(singleRes.status, 200);
    assert.equal(singleRes.json.state, "dispatched");
    assert.equal(singleRes.json.jobState, "succeeded");

    const listRes = await h.api("GET", "/api/development/rounds");
    assert.equal(listRes.status, 200);
    const listed = (listRes.json as unknown as Array<{ id: string; state: string; jobState?: string | null }>).find(
      (r) => r.id === roundId,
    );
    assert.ok(listed);
    assert.equal(listed.state, "dispatched");
    assert.equal(listed.jobState, "succeeded");

    const stateRes = await h.api("GET", "/api/state");
    assert.equal(stateRes.status, 200);
    const stateRound = (
      stateRes.json.developmentRounds as Array<{ id: string; state: string; jobState?: string | null }>
    ).find((r) => r.id === roundId);
    assert.ok(stateRound);
    assert.equal(stateRound.state, "dispatched");
    assert.equal(stateRound.jobState, "succeeded");

    // Verify terminal failure state on run_queue_jobs is also faithfully reflected
    h.host.store!.db
      .prepare("UPDATE run_queue_jobs SET state = 'failed' WHERE id = ? AND project_id = ?")
      .run(jobId, h.host.store!.projectId);

    const failedStateRes = await h.api("GET", "/api/state");
    assert.equal(failedStateRes.status, 200);
    const failedRound = (
      failedStateRes.json.developmentRounds as Array<{ id: string; state: string; jobState?: string | null }>
    ).find((r) => r.id === roundId);
    assert.ok(failedRound);
    assert.equal(failedRound.state, "dispatched");
    assert.equal(failedRound.jobState, "failed");
  } finally {
    await h.cleanup();
  }
});

test("POST /api/development/rounds/:id/submit auto-synthesizes report from succeeded candidate when report is omitted so verify can immediately proceed", async () => {
  const h = await createDevHarness();
  try {
    const ctx = await h.createApprovedPlan();
    const frzRes = await h.api("POST", "/api/development/rounds", {
      workspaceBinding: h.workspaceBinding,
      requestId: "frz-auto-sub",
      planId: ctx.plan.planId,
      version: ctx.plan.version,
      fingerprint: ctx.plan.fingerprint,
      commands: h.defaultCommands,
    });
    assert.equal(frzRes.status, 201, JSON.stringify(frzRes.json));

    const roundId = String(frzRes.json.id);
    const dispRes = await h.api("POST", `/api/development/rounds/${roundId}/dispatch`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "disp-auto-sub",
      expectedRevision: frzRes.json.revision,
      manifestHash: frzRes.json.manifestHash,
    });
    assert.equal(dispRes.status, 200, JSON.stringify(dispRes.json));
    assert.equal(dispRes.json.state, "dispatched");

    const job = await h.waitQueueJob(String(dispRes.json.jobId));
    assert.equal(job.state, "succeeded");

    const dispatchedRound = (await h.api("GET", `/api/development/rounds/${roundId}`)).json;
    const candPath = join(h.root, ".personal-agent", "workspaces", String(dispatchedRound.candidateId), "source");
    writeFileSync(join(candPath, "input.txt"), "alpha-verified\n", "utf8");

    // Safety check: out-of-scope file must still be rejected during auto-submit
    writeFileSync(join(candPath, "rogue.txt"), "unauthorized\n", "utf8");
    const rogueSubmit = await h.api("POST", `/api/development/rounds/${roundId}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-auto-rogue",
      expectedRevision: dispatchedRound.revision,
      manifestHash: dispatchedRound.manifestHash,
    });
    assert.equal(rogueSubmit.status, 409, JSON.stringify(rogueSubmit.json));
    rmSync(join(candPath, "rogue.txt"), { force: true });

    // Auto-submit with omitted report synthesizes submission from succeeded job + candidate
    const subRes = await h.api("POST", `/api/development/rounds/${roundId}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-auto-1",
      expectedRevision: dispatchedRound.revision,
      manifestHash: dispatchedRound.manifestHash,
    });
    assert.equal(subRes.status, 200, JSON.stringify(subRes.json));
    assert.equal(subRes.json.state, "submitted");
    assert.equal(subRes.json.writePermission, false);
    const submission = subRes.json.submission as {
      runId: string;
      projectId?: string;
      manifestHash: string;
      summary?: string;
      success: boolean;
      files: Array<{ path: string; operation: string; sha256: string }>;
    };
    assert.ok(submission);
    assert.equal(submission.runId, job.runId);
    assert.equal(submission.projectId, h.host.store!.projectId);
    assert.equal(submission.manifestHash, dispatchedRound.manifestHash);
    assert.equal(submission.success, true);
    assert.equal(submission.summary, "auto-submitted from candidate");
    assert.equal(submission.files.length, 1);
    assert.equal(submission.files[0].path, "input.txt");
    assert.equal(submission.files[0].operation, "modify");
    assert.equal(submission.files[0].sha256, sha256Text("alpha-verified\n"));

    // Idempotent replay of the same auto-submit requestId succeeds
    const subReplay = await h.api("POST", `/api/development/rounds/${roundId}/submit`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "sub-auto-1",
      expectedRevision: dispatchedRound.revision,
      manifestHash: dispatchedRound.manifestHash,
    });
    assert.equal(subReplay.status, 200, JSON.stringify(subReplay.json));
    assert.equal(subReplay.json.revision, subRes.json.revision);

    // Verify can immediately proceed using submitted round's revision
    const verRes = await h.api("POST", `/api/development/rounds/${roundId}/verify`, {
      workspaceBinding: h.workspaceBinding,
      requestId: "ver-auto-1",
      expectedRevision: subRes.json.revision,
      manifestHash: subRes.json.manifestHash,
    });
    assert.equal(verRes.status, 200, JSON.stringify(verRes.json));
    assert.equal(verRes.json.state, "verified", JSON.stringify(verRes.json));
  } finally {
    await h.cleanup();
  }
});

test("Atelier review-only approval needs an explicit mode, complete evidence and an independent verdict", async () => {
  for (const verdict of ["REVIEW APPROVED", "REVIEW REJECTED: mismatch"]) {
    const h = await createDevHarness({ customReviewReply: verdict });
    try {
      const { workspaceBinding } = h;
      const freeze = async (assertion: string, requestId: string) => {
        const ctx = await h.createApprovedPlan(undefined, [{ id: "A1", assertion }]);
        const frozen = await h.api("POST", "/api/development/rounds", {
          workspaceBinding, requestId, planId: ctx.plan.planId, version: ctx.plan.version,
          fingerprint: ctx.plan.fingerprint,
        });
        return { frozen, candidate: ctx.candidate };
      };
      if (verdict === "REVIEW APPROVED") {
        const legacy = await freeze("原始自然语言，尚未指定验收方式", "freeze-legacy");
        assert.equal(legacy.frozen.status, 409);
      }
      const { frozen, candidate } = await freeze("[独立审查] input.txt contains alpha-verified", "freeze-review-only");
      assert.equal(frozen.status, 201, JSON.stringify(frozen.json));
      const url = `/api/development/rounds/${frozen.json.id}`;
      const action = (name: string, previous: typeof frozen, extra: Record<string, unknown> = {}) =>
        h.api("POST", url + "/" + name, {
          workspaceBinding, requestId: "review-only-" + name, expectedRevision: previous.json.revision,
          manifestHash: previous.json.manifestHash, ...extra,
        });
      const disp = await action("dispatch", frozen);
      const job = await h.waitQueueJob(disp.json.jobId as string);
      writeFileSync(join(candidate.sourcePath, "input.txt"), "alpha-verified\n");
      const sub = await action("submit", disp, { report: {
        runId: job.runId, manifestHash: disp.json.manifestHash, success: true,
        files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("alpha-verified\n") }],
      } });
      assert.equal(sub.status, 200, JSON.stringify(sub.json));
      const verified = await action("verify", sub);
      const approved = verdict === "REVIEW APPROVED";
      assert.equal(verified.json.state, approved ? "verified" : "failed", JSON.stringify(verified.json));
      assert.deepEqual(verified.json.checks, []);
      const prompt = readReviewPromptsFromTrace(h.tracePath).at(-1) ?? "";
      assert.match(prompt, /No automated tests ran/);
      assert.match(prompt, /BEGIN BASELINE DATA \(input\.txt\) ---\nalpha\n/);
      assert.match(prompt, /No other files added, modified or deleted/);
      assert.match(prompt, /BEGIN CANDIDATE DATA/);
      assert.match(prompt, /alpha-verified/);
      assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), "alpha\n");
      const applied = await action("apply", verified, { confirmed: true });
      assert.equal(applied.status, approved ? 200 : 409, JSON.stringify(applied.json));
      assert.equal(readFileSync(join(h.root, "input.txt"), "utf8"), approved ? "alpha-verified\n" : "alpha\n");
    } finally {
      await h.cleanup();
    }
  }
});

test("Atelier review-only rejects partial, binary or missing source evidence", () => {
  const base = mkdtempSync(join(resolveTestRoot(), "pa-review-evidence-"));
  try {
    for (const content of ["x".repeat(25_000), "binary\0file", "no files"]) {
      writeFileSync(join(base, "text.txt"), content);
      const sha256 = sha256Text(content);
      const result = buildIndependentReviewPrompt({
        roundId: "r", manifestHash: "m", candidateRoot: base, checks: [],
        baseline: testReviewBaseline(base, "text.txt"),
        acceptance: [{ id: "A1", assertion: "[独立审查] verify the text" }],
        submissionFiles: content === "no files" ? [] : [{ path: "text.txt", operation: "modify", sha256 }],
        scannedFiles: new Map([["text.txt", { sha256, bytes: content.length }]]),
      });
      assert.equal(result.ok, false);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Atelier Codex plan review keeps its candidate lease while busy, uncertain or shared", async () => {
  const h = await createDevHarness({ implBackend: "deepseek-harness" });
  try {
    const { workspaceBinding } = h;
    const { plan, task, round } = await h.createApprovedPlan();
    const providers = h.host.developmentLoop!.providerStore;
    const [reviewer] = providers.listSessions().filter(s => s.backend === "codex-app-server" && s.purpose === "planning");
    assert.ok(reviewer);
    const frozen = (await h.api("POST", "/api/development/rounds", {
      workspaceBinding, requestId: "freeze-review-lease", planId: plan.planId,
      version: plan.version, fingerprint: plan.fingerprint,
    })).json;
    const url = `/api/development/rounds/${frozen.id}`;
    const input = { workspaceBinding, viewerRoleId: "owner", confirmed: true, manifestHash: frozen.manifestHash };
    const verified = (await h.api("POST", url + "/execute", { ...input, expectedRevision: frozen.revision })).json;
    assert.equal(verified.state, "verified");
    const applied = (await h.api("POST", url + "/apply", {
      ...input, requestId: "adopt-review-lease", expectedRevision: verified.revision,
    })).json;
    assert.equal(applied.state, "applied");
    const setState = h.host.store!.db.prepare("UPDATE agent_attempts SET state = ? WHERE session_id = ?");
    let revision = applied.revision;
    for (const state of ["running", "interrupted_unknown", "succeeded"]) {
      assert.equal(setState.run(state, reviewer.id).changes, 1);
      if (state === "succeeded") {
        // A real follow-up request already references this session but has not run.
        await providers.createAgentRequest({
          requestId: "shared-review-lease", taskId: String(task.id), roundId: String(round.id),
          roleId: reviewer.roleId, candidateId: reviewer.candidateId, sessionId: reviewer.id,
          backend: reviewer.backend, model: reviewer.model, visibility: reviewer.visibility,
          purpose: "planning", prompt: "请补充这份方案的审核记录。",
        });
      }
      const res = await h.api("POST", url + (state === "running" ? "/close" : "/close/recover"), {
        ...input, requestId: "close-review-lease", expectedRevision: revision,
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      revision = res.json.revision;
      const closure = res.json.closure as { status: string; blockedResources: Array<{ consumerId: string }> };
      assert.equal(closure.status, "blocked");
      assert.ok(closure.blockedResources.some(b => b.consumerId === `agent-session:${reviewer.id}`));
      assert.equal(providers.getSession(reviewer.id)?.status, "active");
    }
  } finally {
    await h.cleanup();
  }
});

test("Atelier owner execution stops at verified or failed; replay does not run agents twice", async () => {
  for (const scenario of ["ready", "review-rejected"]) {
    const h = await createDevHarness({ implBackend: "deepseek-harness", codexScenario: scenario });
    try {
      const { workspaceBinding } = h;
      const { plan } = await h.createApprovedPlan();
      const frozen = (await h.api("POST", "/api/development/rounds", {
        workspaceBinding, requestId: "auto-freeze", planId: plan.planId,
        version: plan.version, fingerprint: plan.fingerprint,
      })).json;
      const url = `/api/development/rounds/${frozen.id}`;
      const input = {
        workspaceBinding, viewerRoleId: "owner", confirmed: true, expectedRevision: frozen.revision,
        manifestHash: frozen.manifestHash,
      };
      for (const [override, code] of [[{ confirmed: false }, 400], [{ viewerRoleId: "review" }, 403],
        [{ manifestHash: "wrong" }, 409], [{ expectedRevision: 55 }, 409]] as const) {
        assert.equal((await h.api("POST", url + "/execute", { ...input, ...override })).status, code);
      }
      const result = await h.api("POST", url + "/execute", input);
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.equal(result.json.state, scenario === "ready" ? "verified" : "failed", String(result.json.failureReason));
      assert.equal(result.json.writePermission, false);
      assert.ok(result.json.reviewJobId);
      assert.notEqual(result.json.reviewJobId, result.json.jobId);
      const replay = await h.api("POST", url + "/execute", input);
      assert.equal(replay.json.jobId, result.json.jobId);
      assert.equal(replay.json.reviewJobId, result.json.reviewJobId);
      assert.equal(h.host.developmentLoop!.listRounds().length, 1);
      const file = join(h.root, "input.txt");
      assert.equal(readFileSync(file, "utf8"), "alpha\n");
      const apply = await h.api("POST", url + "/apply", {
        ...input, requestId: "auto-adopt", expectedRevision: result.json.revision, closeAfterApply: true,
      });
      if (scenario !== "ready") {
        assert.equal(apply.status, 409);
        assert.equal(readFileSync(file, "utf8"), "alpha\n");
        continue;
      }
      assert.equal(apply.json.state, "applied", JSON.stringify(apply.json));
      assert.equal((apply.json.closure as { status: string }).status, "complete");
      assert.equal(readFileSync(file, "utf8"), "alpha-verified\n");
      const state = (await h.api("GET", "/api/state")).json;
      const displayed = (state.developmentRounds as Array<{id:string;applyHistory?: {status:string; paths:string[]}}>)
        .find(row => row.id === frozen.id);
      assert.equal(displayed?.applyHistory?.status, "available");
      const rollback = { workspaceBinding, viewerRoleId: "owner", confirmed: true, paths: ["input.txt"] };
      for (const [override, code] of [[{ viewerRoleId: "review" }, 403], [{ confirmed: false }, 400],
          [{ workspaceBinding: {} }, 409], [{ paths: ["wrong.txt"] }, 409]] as const) {
        assert.equal((await h.api("POST", url + "/rollback", { ...rollback, ...override })).status, code);
      }
      writeFileSync(file, "owner edit");
      assert.equal((await h.api("POST", url + "/rollback", rollback)).status, 409);
      assert.equal(readFileSync(file, "utf8"), "owner edit");
      writeFileSync(file, "alpha-verified\n");
      assert.equal((await h.api("POST", url + "/rollback", rollback)).json.status, "reverted");
      assert.equal(readFileSync(file, "utf8"), "alpha\n");
      assert.equal((await h.api("POST", url + "/rollback", rollback)).json.status, "reverted");
    } finally {
      await h.cleanup();
    }
  }
});
