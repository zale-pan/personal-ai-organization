import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";

const FIXTURE_SCRIPT = resolve("tests/product/fixtures/codex-app-server.ts");

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

test("Development HTTP endpoints: auth, origin, workspaceBinding, owner guard, idempotency, and full HTTP lifecycle", async () => {
  const testRoot = process.env.PA_TEST_ROOT ? resolve(process.env.PA_TEST_ROOT) : tmpdir();
  const baseDir = mkdtempSync(join(testRoot, "pa-dev-http-test-"));
  const root = join(baseDir, "workspace");
  const tracePath = join(baseDir, "codex-trace.jsonl");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "input.txt"), "http-seed\n", "utf8");

  const checkScript = join(baseDir, "check-http.mjs");
  writeFileSync(
    checkScript,
    `import fs from "node:fs";
if (fs.readFileSync("input.txt", "utf8").trim() !== "http-verified") process.exit(1);
`,
    "utf8",
  );
  const commands = [{ id: "check-http", argv: [process.execPath, checkScript], cwd: "." }];

  const host: WorkspaceHost = {
    store: null,
    codexConfig: {
      executable: process.execPath,
      appServerArgs: [FIXTURE_SCRIPT, "ready", tracePath],
      versionArgs: [FIXTURE_SCRIPT, "--version", "ready"],
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
    },
  };
  const token = "dev-http-test-token";
  const server = await startServer(host, { token });

  const api = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        "x-pa-token": token,
        "origin": server.url,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, json };
  };

  try {
    // 1. Missing token -> 403, invalid token -> 401
    const noAuth = await fetch(`${server.url}/api/development/rounds`);
    assert.equal(noAuth.status, 403);
    const badAuth = await fetch(`${server.url}/api/development/rounds`, {
      headers: { "x-pa-token": "wrong-token" },
    });
    assert.equal(badAuth.status, 401);

    // 2. Unbound workspace -> 409
    const unbound = await api("GET", "/api/development/rounds");
    assert.equal(unbound.status, 409);

    // Bind workspace & roles
    await api("POST", "/api/workspace", { path: root, name: "Dev HTTP Project" });
    const rImpl = await api("POST", "/api/roles", {
      name: "ImplRole",
      kind: "implementation",
      agentConfig: "codex-app-server",
    });
    const rRev = await api("POST", "/api/roles", {
      name: "RevRole",
      kind: "review",
      agentConfig: "codex-app-server",
    });
    const state0 = (await api("GET", "/api/state")).json;
    const workspaceBinding = state0.workspaceBinding as Record<string, unknown>;

    await api("POST", "/api/providers/codex/check", { workspaceBinding });
    await api("POST", "/api/collaboration/config", {
      workspaceBinding,
      expectedRevision: 0,
      requestId: "http-cfg-1",
      implementationRoleId: rImpl.json.id,
      reviewRoleId: rRev.json.id,
      discussionRoleId: null,
    });

    const task = (await api("POST", "/api/tasks", { title: "HTTP Task", requestId: "http-t-1" })).json;
    const round = (
      await api("POST", "/api/rounds", {
        taskId: task.id,
        title: "HTTP Round",
        requestId: "http-r-1",
      })
    ).json;
    const cand = await createCandidate(host.store!, {
      projectId: host.store!.projectId,
      taskId: task.id as string,
      roundId: round.id as string,
      inputs: ["input.txt"],
      exclusions: [],
      operationId: "http-c-1",
    });
    const planDraft = (
      await api("POST", "/api/collaboration/plans", {
        workspaceBinding,
        requestId: "http-p-1",
        taskId: task.id,
        roundId: round.id,
        candidateId: cand.candidateId,
        title: "HTTP Plan",
        body: "Plan body",
        paths: [{ path: "input.txt", operation: "modify" }],
        inputs: [{ path: "input.txt", hash: sha256Text("http-seed\n") }],
        acceptance: [{ id: "A1", assertion: JSON.stringify(commands[0]) }],
        visibility: [],
      })
    ).json;
    await api("POST", `/api/collaboration/plans/${planDraft.planId}/review`, {
      workspaceBinding,
      requestId: "http-prev-1",
      version: planDraft.version,
      fingerprint: planDraft.fingerprint,
      maxTurns: 1,
    });
    let planRev = planDraft;
    for (let i = 0; i < 600; i += 1) {
      const cur = (await api("GET", `/api/collaboration/plans/${planDraft.planId}`)).json;
      if (cur.state === "awaiting_user") {
        planRev = cur;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(planRev.state, "awaiting_user");
    const planRes = await api("POST", `/api/collaboration/plans/${planDraft.planId}/decision`, {
      workspaceBinding,
      requestId: "http-pdec-1",
      version: planDraft.version,
      fingerprint: planDraft.fingerprint,
      expectedRevision: planRev.revision,
      decision: "approve",
    });
    assert.equal(planRes.status, 200);
    const plan = planRes.json;

    // 3. Cross-origin rejection -> 403
    const badOrigin = await api(
      "POST",
      "/api/development/rounds",
      {
        workspaceBinding,
        requestId: "http-frz-origin",
        planId: plan.planId,
        version: plan.version,
        fingerprint: plan.fingerprint,
        commands,
      },
      { origin: "http://evil.example.invalid" },
    );
    assert.equal(badOrigin.status, 403);

    // 4. Stale workspaceBinding -> 409
    const staleBinding = await api("POST", "/api/development/rounds", {
      workspaceBinding: { ...workspaceBinding, epoch: 999 },
      requestId: "http-frz-stale",
      planId: plan.planId,
      version: plan.version,
      fingerprint: plan.fingerprint,
      commands,
    });
    assert.equal(staleBinding.status, 409);

    // 5. Non-owner viewerRoleId -> 403
    const nonOwner = await api("POST", "/api/development/rounds", {
      workspaceBinding,
      requestId: "http-frz-nonowner",
      planId: plan.planId,
      version: plan.version,
      fingerprint: plan.fingerprint,
      commands,
      viewerRoleId: rImpl.json.id as string,
    });
    assert.equal(nonOwner.status, 403);

    // 6. Valid freeze + idempotency
    const freeze1 = await api("POST", "/api/development/rounds", {
      workspaceBinding,
      requestId: "http-frz-ok",
      planId: plan.planId,
      version: plan.version,
      fingerprint: plan.fingerprint,
      commands,
    });
    assert.equal(freeze1.status, 201, JSON.stringify(freeze1.json));
    const freezeReplay = await api("POST", "/api/development/rounds", {
      workspaceBinding,
      requestId: "http-frz-ok",
      planId: plan.planId,
      version: plan.version,
      fingerprint: plan.fingerprint,
      commands,
    });
    assert.equal(freezeReplay.status, 200);
    assert.equal(freezeReplay.json.id, freeze1.json.id);

    // 7. Dispatch -> Submit -> Verify -> Apply over HTTP
    const devId = freeze1.json.id as string;
    const disp = await api("POST", `/api/development/rounds/${devId}/dispatch`, {
      workspaceBinding,
      requestId: "http-disp-1",
      expectedRevision: freeze1.json.revision,
      manifestHash: freeze1.json.manifestHash,
    });
    assert.equal(disp.status, 200);

    let runId = "";
    for (let i = 0; i < 600; i += 1) {
      const q = (await api("GET", "/api/queue")).json as unknown as Array<{
        id: string;
        state: string;
        runId: string | null;
      }>;
      const job = q.find((j) => j.id === disp.json.jobId);
      if (job && job.state === "succeeded" && job.runId) {
        runId = job.runId;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(runId);

    const runningRound = (await api("GET", `/api/development/rounds/${devId}`)).json;
    writeFileSync(join(cand.sourcePath, "input.txt"), "http-verified\n", "utf8");
    const sub = await api("POST", `/api/development/rounds/${devId}/submit`, {
      workspaceBinding,
      requestId: "http-sub-1",
      expectedRevision: runningRound.revision,
      manifestHash: runningRound.manifestHash,
      report: {
        runId,
        manifestHash: runningRound.manifestHash,
        files: [{ path: "input.txt", operation: "modify", sha256: sha256Text("http-verified\n") }],
        success: true,
      },
    });
    assert.equal(sub.status, 200);
    assert.equal(sub.json.state, "submitted");

    const ver = await api("POST", `/api/development/rounds/${devId}/verify`, {
      workspaceBinding,
      requestId: "http-ver-1",
      expectedRevision: sub.json.revision,
      manifestHash: sub.json.manifestHash,
    });
    assert.equal(ver.status, 200, JSON.stringify(ver.json));
    assert.equal(ver.json.state, "verified");

    const app = await api("POST", `/api/development/rounds/${devId}/apply`, {
      workspaceBinding,
      requestId: "http-app-1",
      expectedRevision: ver.json.revision,
      manifestHash: ver.json.manifestHash,
      confirmed: true,
    });
    assert.equal(app.status, 200);
    assert.equal(app.json.state, "applied");
    assert.equal(readFileSync(join(root, "input.txt"), "utf8"), "http-verified\n");

    const listRes = await api("GET", "/api/development/rounds");
    assert.equal(listRes.status, 200);
    assert.equal((listRes.json as unknown as Array<{ id: string }>).length, 1);

    // P4-T02 round-003: close authorization negatives + happy path + idempotency + production SpaceManager lifecycle
    const closeNonOwner = await api("POST", `/api/development/rounds/${devId}/close`, {
      workspaceBinding,
      requestId: "http-close-non-owner",
      expectedRevision: app.json.revision,
      manifestHash: app.json.manifestHash,
      confirmed: true,
      viewerRoleId: "review",
    });
    assert.equal(closeNonOwner.status, 403);

    const closeNoConfirm = await api("POST", `/api/development/rounds/${devId}/close`, {
      workspaceBinding,
      requestId: "http-close-no-confirm",
      expectedRevision: app.json.revision,
      manifestHash: app.json.manifestHash,
      confirmed: false,
    });
    assert.equal(closeNoConfirm.status, 400);

    const closeStaleRev = await api("POST", `/api/development/rounds/${devId}/close`, {
      workspaceBinding,
      requestId: "http-close-stale-rev",
      expectedRevision: Number(app.json.revision) - 1,
      manifestHash: app.json.manifestHash,
      confirmed: true,
    });
    assert.equal(closeStaleRev.status, 409);

    const closeWrongHash = await api("POST", `/api/development/rounds/${devId}/close`, {
      workspaceBinding,
      requestId: "http-close-wrong-hash",
      expectedRevision: app.json.revision,
      manifestHash: "0".repeat(64),
      confirmed: true,
    });
    assert.equal(closeWrongHash.status, 409);

    const closed = await api("POST", `/api/development/rounds/${devId}/close`, {
      workspaceBinding,
      requestId: "http-close-1",
      expectedRevision: app.json.revision,
      manifestHash: app.json.manifestHash,
      confirmed: true,
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    assert.equal((closed.json.closure as { status: string }).status, "complete");
    assert.equal(closed.json.writePermission, false);

    // Replay same requestId is idempotent
    const closedReplay = await api("POST", `/api/development/rounds/${devId}/close`, {
      workspaceBinding,
      requestId: "http-close-1",
      expectedRevision: closed.json.revision,
      manifestHash: closed.json.manifestHash,
      confirmed: true,
    });
    assert.equal(closedReplay.status, 200);
    assert.equal(closedReplay.json.revision, closed.json.revision);

    // Production SpaceManager inspect works without injected host.lifecycle
    const manageRes = await api("GET", "/api/storage/manage");
    assert.equal(manageRes.status, 200);
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    host.store?.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
