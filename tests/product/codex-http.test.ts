import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { configureHostBackends, startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { CODEX_BACKEND_ID, CODEX_BACKEND_VERSION } from "../../packages/execution/codex-protocol.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { resolveTestRoot } from "./test-root.ts";

const FIXTURE = resolve("tests/product/fixtures/codex-app-server.ts");

function testBase(): string {
  return resolveTestRoot();
}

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

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const val = await fn();
    if (predicate(val)) return val;
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${JSON.stringify(val)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("existing Codex roles use one live model probe on bind and preflight, stale reviewers cannot be dispatched", async () => {
  const root = mkdtempSync(join(testBase(), "pa-codex-existing-"));
  const path = join(root, "project");
  mkdirSync(path);
  writeFileSync(join(path, "app.txt"), "seed");
  const previous = WorkspaceStore.initialize(path, "existing", [
    { id: "impl", name: "Coder", kind: "implementation", agentConfig: CODEX_BACKEND_ID, model: "codex-other" },
    { id: "review", name: "Reviewer", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const oldModel = previous.getRole("review")!.model;
  previous.close();
  const trace = join(root, "catalog.jsonl");
  const config = codexCfg("current-catalog");
  config.appServerArgs.push(trace);
  const host: WorkspaceHost = { store: null, codexConfig: config, autoDiscoverEnabled: false };
  const token = "old-role";
  const server = await startServer(host, { token });
  const call = async (url: string, body?: object, status?: number) => {
    const result = await fetch(server.url + url, {
      method: body ? "POST" : "GET", headers: { origin: server.url, "x-pa-token": token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await result.json();
    assert.ok(status ? result.status === status : result.ok, JSON.stringify(json));
    return json;
  };
  try {
    let { workspaceBinding } = await call("/api/workspace", { path });
    const store = host.store!;
    const cold = await call("/api/state");
    assert.equal(cold.codexStatus.checkedAt, null);
    for (const role of cold.roles) {
      assert.equal(role.providerStatus, "checking");
      assert.equal(role.configValid, undefined);
    }
    const preview = (roleId = "review") => call("/api/execution/preview", {
      workspaceBinding, viewerRoleId: "owner", roleId, phase: roleId === "review" ? "plan_review" : "implementation",
    });
    const [stale, valid, caps] = await Promise.all([preview(), preview("impl"), call("/api/backends/capabilities")]);
    assert.equal(stale.available, false);
    assert.equal(stale.modelMismatch, true);
    assert.match(stale.reason, /当前.*账号.*重新选择/);
    assert.equal(valid.available, true, valid.reason);
    assert.equal(valid.modelMismatch, undefined);
    assert.equal(valid.model, "codex-other");
    const warmed = await call("/api/state");
    assert.equal(warmed.codexStatus.model, "codex-other");
    assert.equal(warmed.roles.find((r: { id: string }) => r.id === "impl").configValid, true);
    assert.equal(warmed.roles.find((r: { id: string }) => r.id === "review").configValid, false);
    assert.equal(JSON.stringify(caps).includes(String(oldModel)), false);
    assert.equal(store.getRole("review")!.model, oldModel);
    const task = draftTask(store, "Test", "task");
    const round = draftRound(store, task.id, "One", "round");
    const candidate = await createCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id,
      inputs: ["app.txt"], exclusions: [], operationId: "candidate",
    });
    await call("/api/collaboration/config", {
      workspaceBinding, expectedRevision: 0, requestId: "config",
      implementationRoleId: "impl", reviewRoleId: "review", discussionRoleId: null,
    });
    const plan = await call("/api/collaboration/plans", {
      workspaceBinding, requestId: "plan", title: "Document", body: "Adjust text",
      taskId: task.id, roundId: round.id, candidateId: candidate.candidateId,
      inputs: [{ path: "app.txt", hash: createHash("sha256").update("seed").digest("hex") }],
      paths: [{ path: "app.txt", operation: "modify" }], acceptance: [{ id: "A1", assertion: "Check text" }],
    });
    const blocked = await call("/api/collaboration/plans/" + plan.planId + "/review", {
      workspaceBinding, requestId: "review", version: plan.version, fingerprint: plan.fingerprint,
    }, 409);
    assert.match(blocked.error, /重新选择/);
    assert.equal(store.listMessages().length, 0);
    assert.equal(host.queue!.list().length, 0);
    const methods = readFileSync(trace, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line).method);
    assert.deepEqual(methods, ["initialize", "initialized", "account/read", "model/list", "model/list"]);
    // A missing /model/list is not a confirmed mismatch. A later explicit
    // probe should update capabilities without overwriting the saved choice.
    config.appServerArgs[1] = "missing-catalog";
    await call("/api/workspace", { path: join(root, "other") });
    ({ workspaceBinding } = await call("/api/workspace", { path }));
    const unknown = await preview();
    assert.equal(unknown.available, false);
    assert.equal(unknown.modelMismatch, undefined);
    assert.match(unknown.reason, /暂未取得.*重新探测/);
    host.codex!.options.appServerArgs[1] = "ready";
    await call("/api/providers/codex/check", { workspaceBinding });
    const ready = await preview();
    assert.equal(ready.available, true, ready.reason);
    assert.equal(ready.model, oldModel);
  } finally {
    await server.close();
    host.store?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("new Codex HTTP endpoints enforce 403/401/403 origin/token auth and support full check, request, queue, approval, and session closure", async () => {
  const root = mkdtempSync(join(testBase(), "pa-codex-http-"));
  const projectRoot = join(root, "project");
  const backupRoot = join(root, "backups");
  const restoreRoot = join(root, "restored");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(backupRoot, { recursive: true });
  writeFileSync(join(projectRoot, "app.txt"), "hello world\n", "utf8");

  const token = "tok-codex-http";
  const host: WorkspaceHost = { store: null, codexConfig: codexCfg("approval-command") };
  const server = await startServer(host, { token });

  const call = async (method: string, path: string, headers: Record<string, string>, payload?: unknown) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        ...headers,
        ...(payload !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  };

  try {
    // Workspace binding via HTTP
    const wsRes = await call(
      "POST",
      "/api/workspace",
      { "x-pa-token": token, origin: server.url },
      { path: projectRoot, name: "Codex HTTP Test" },
    );
    assert.equal(wsRes.status, 201);
    const binding = wsRes.body.workspaceBinding;
    const store = host.store!;
    const implRole = store.addRole({ name: "Offline", kind: "implementation", agentConfig: "none" });
    store.addRole({ name: "Coder", kind: "implementation", agentConfig: CODEX_BACKEND_ID });
    const codexRole = store.listRoles().find((r) => r.agentConfig === CODEX_BACKEND_ID)!;
    const task = draftTask(store, "HTTP Task", "req-http-task");
    const round = draftRound(store, task.id, "Round 1", "req-http-round");
    const candidate = await createCandidate(store, {
      projectId: store.projectId,
      taskId: task.id,
      roundId: round.id,
      inputs: ["app.txt"],
      exclusions: [],
      operationId: "cand-http-1",
    });

    // Auth rules on new routes: missing -> 403, wrong -> 401, external origin -> 403
    assert.equal((await call("GET", "/api/providers/codex", {})).status, 403);
    assert.equal((await call("GET", "/api/providers/codex", { "x-pa-token": "wrong" })).status, 401);
    assert.equal(
      (await call("POST", "/api/providers/codex/check", { "x-pa-token": token, origin: "https://evil.example" }, { workspaceBinding: binding })).status,
      403,
    );

    // Check codex status over HTTP
    const checkRes = await call(
      "POST",
      "/api/providers/codex/check",
      { "x-pa-token": token, origin: server.url },
      { workspaceBinding: binding },
    );
    assert.equal(checkRes.status, 200);
    assert.equal(checkRes.body.status, "ready");
    assert.equal(checkRes.body.cliVersion, "0.169.0-alpha.11.1");

    // Reject queue submit for codex-app-server without agentRequestId
    const missingAr = await call(
      "POST",
      "/api/queue",
      { "x-pa-token": token, origin: server.url },
      {
        workspaceBinding: binding,
        taskId: task.id,
        roundId: round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: "q-missing-ar",
      },
    );
    assert.equal(missingAr.status, 400);

    // Reject local-diagnostic with agentRequestId
    const extraAr = await call(
      "POST",
      "/api/queue",
      { "x-pa-token": token, origin: server.url },
      {
        workspaceBinding: binding,
        taskId: task.id,
        roundId: round.id,
        backend: "local-diagnostic",
        backendVersion: "1",
        requestId: "q-extra-ar",
        agentRequestId: "should-not-exist",
      },
    );
    assert.equal(extraAr.status, 400);

    // Create agent-request with idempotent replay and 409 mismatch
    const arPayload = {
      workspaceBinding: binding,
      requestId: "ar-http-1",
      taskId: task.id,
      roundId: round.id,
      roleId: codexRole.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      prompt: "Run status check",
      model: "gpt-5.3-codex",
    };
    const arCreate1 = await call("POST", "/api/agent-requests", { "x-pa-token": token, origin: server.url }, arPayload);
    assert.equal(arCreate1.status, 201);
    const arReplay = await call("POST", "/api/agent-requests", { "x-pa-token": token, origin: server.url }, arPayload);
    assert.equal(arReplay.status, 200);
    assert.equal(arReplay.body.id, arCreate1.body.id);

    const arConflict = await call(
      "POST",
      "/api/agent-requests",
      { "x-pa-token": token, origin: server.url },
      { ...arPayload, prompt: "Modified prompt" },
    );
    assert.equal(arConflict.status, 409);

    // Non-codex role still exists untouched
    assert.equal(store.getRole(implRole.id)?.agentConfig, "none");

    // Queue + startNext + approval decision + completion
    const qSubmit = await call(
      "POST",
      "/api/queue",
      { "x-pa-token": token, origin: server.url },
      {
        workspaceBinding: binding,
        taskId: task.id,
        roundId: round.id,
        backend: CODEX_BACKEND_ID,
        backendVersion: CODEX_BACKEND_VERSION,
        requestId: "q-http-codex-1",
        agentRequestId: arCreate1.body.id,
      },
    );
    assert.equal(qSubmit.status, 201);

    const qStart = await call("POST", "/api/queue/start", { "x-pa-token": token, origin: server.url }, { workspaceBinding: binding });
    assert.equal(qStart.status, 200);

    const approvalsRes = await waitFor(
      () => call("GET", "/api/agent-approvals?state=pending", { "x-pa-token": token }),
      (r) => Array.isArray(r.body) && r.body.length === 1,
    );
    const approval = (approvalsRes.body as unknown as Array<Record<string, unknown>>)[0];

    // Wrong threadId/turnId/attempt returns 409
    const badDec = await call(
      "POST",
      `/api/agent-approvals/${approval.id}/decision`,
      { "x-pa-token": token, origin: server.url },
      {
        workspaceBinding: binding,
        requestId: "dec-bad-1",
        threadId: "wrong-thread",
        turnId: approval.turnId,
        attempt: approval.attempt,
        decision: "accept",
      },
    );
    assert.equal(badDec.status, 409);

    const dec1 = await call(
      "POST",
      `/api/agent-approvals/${approval.id}/decision`,
      { "x-pa-token": token, origin: server.url },
      {
        workspaceBinding: binding,
        requestId: "dec-ok-1",
        threadId: approval.threadId,
        turnId: approval.turnId,
        attempt: approval.attempt,
        decision: "accept",
      },
    );
    assert.equal(dec1.status, 200);
    assert.equal(dec1.body.decision, "accept");

    // Idempotent decision replay
    const decReplay = await call(
      "POST",
      `/api/agent-approvals/${approval.id}/decision`,
      { "x-pa-token": token, origin: server.url },
      {
        workspaceBinding: binding,
        requestId: "dec-ok-1",
        threadId: approval.threadId,
        turnId: approval.turnId,
        attempt: approval.attempt,
        decision: "accept",
      },
    );
    assert.equal(decReplay.status, 200);

    await waitFor(
      () => call("GET", "/api/queue", { "x-pa-token": token }),
      (r) => Array.isArray(r.body) && (r.body as Array<Record<string, unknown>>)[0]?.state === "succeeded",
    );

    // State contains messages with source provenance + sessions + derived roles
    const stateRes = await call("GET", "/api/state", { "x-pa-token": token });
    assert.equal(stateRes.status, 200);
    const sessions = stateRes.body.agentSessions as Array<Record<string, unknown>>;
    assert.equal(sessions.length, 1);
    const messages = stateRes.body.messages as Array<Record<string, unknown>>;
    assert.equal(messages.length, 1);
    assert.ok(messages[0].source && typeof (messages[0].source as Record<string, unknown>).turnId === "string");

    // Close session over HTTP
    const closeRes = await call(
      "POST",
      `/api/agent-sessions/${sessions[0].id}/close`,
      { "x-pa-token": token, origin: server.url },
      { workspaceBinding: binding },
    );
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.body.status, "closed");

    // Restored read-only workspace rejects Codex write routes with 403 READ_ONLY_RESTORE
    const bk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "bk-codex-1",
      destinationRoot: backupRoot,
      includeProjectPaths: ["app.txt"],
    });
    restoreBackup({
      operationId: "rst-codex-1",
      backupPath: bk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: restoreRoot,
    });
    const openRo = await call("POST", "/api/workspace", { "x-pa-token": token, origin: server.url }, { path: restoreRoot });
    assert.equal(openRo.status, 201);
    const roBinding = openRo.body.workspaceBinding;
    const roCheck = await call(
      "POST",
      "/api/providers/codex/check",
      { "x-pa-token": token, origin: server.url },
      { workspaceBinding: roBinding },
    );
    assert.equal(roCheck.status, 403);
    assert.equal(roCheck.body.code, "READ_ONLY_RESTORE");
  } finally {
    await host.queue?.close();
    await host.codex?.close();
    host.store?.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("main.ts entry point starts unconfigured cleanly and configures codex backend when bound", async () => {
  const launchMain = async (env: Record<string, string | undefined>) => {
    const child = spawn(process.execPath, [resolve("apps/local-server/main.ts")], {
      cwd: resolve("."),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const info = await new Promise<{ url: string; bound: boolean; projectId: string | null }>((resolveInfo, rejectInfo) => {
      let buf = "";
      let errBuf = "";
      const timer = setTimeout(() => rejectInfo(new Error(`main.ts startup timeout; err=${errBuf}`)), 8_000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        errBuf += d;
      });
      child.stdout.on("data", (d: string) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolveInfo(JSON.parse(buf.slice(0, nl)) as { url: string; bound: boolean; projectId: string | null });
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        rejectInfo(new Error(`main.ts exited unexpectedly (${code}): ${errBuf}`));
      });
    });
    const stop = async () => {
      child.kill();
      await new Promise<void>((r) => child.once("exit", () => r()));
    };
    return { info, stop };
  };

  const tok1 = "tok-main-1";
  const unconfigured = await launchMain({
    PA_SESSION_TOKEN: tok1,
    PA_PROJECT_ROOT: "",
    PA_CODEX_EXECUTABLE: "",
  });
  try {
    assert.equal(unconfigured.info.bound, false);
    const res = await fetch(`${unconfigured.info.url}/api/state`, { headers: { "x-pa-token": tok1 } });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { bound: boolean };
    assert.equal(body.bound, false);
  } finally {
    await unconfigured.stop();
  }

  const root = mkdtempSync(join(testBase(), "pa-codex-main-"));
  const projectRoot = join(root, "project");
  mkdirSync(projectRoot, { recursive: true });
  const preStore = WorkspaceStore.initialize(projectRoot, "Main Entry Test", [{ name: "Dev", kind: "implementation", agentConfig: CODEX_BACKEND_ID }]);
  preStore.close();

  const host: WorkspaceHost = {
    store: WorkspaceStore.open(projectRoot),
    codexConfig: codexCfg("ready"),
  };
  configureHostBackends(host);
  const configured = await startServer(host, { token: "tok-main-2" });
  try {
    const stateRes = await fetch(`${configured.url}/api/state`, { headers: { "x-pa-token": "tok-main-2" } });
    const state = (await stateRes.json()) as { workspaceBinding: unknown; codexStatus: { executableConfigured: boolean } };
    assert.equal(state.codexStatus.executableConfigured, true);

    const checkRes = await fetch(`${configured.url}/api/providers/codex/check`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pa-token": "tok-main-2", origin: configured.url },
      body: JSON.stringify({ workspaceBinding: state.workspaceBinding }),
    });
    assert.equal(checkRes.status, 200);
    const checked = (await checkRes.json()) as { status: string };
    assert.equal(checked.status, "ready");
  } finally {
    await host.queue?.close();
    await host.codex?.close();
    host.store?.close();
    await configured.close();
    rmSync(root, { recursive: true, force: true });
  }
});
