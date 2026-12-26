import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  DEFAULT_DSH_CAPABILITY_WITNESS_MODULE,
  DEFAULT_DSH_BIN,
  DEFAULT_DSH_NATIVE_BINDING,
  DEFAULT_DSH_PROFILE_PATH,
  DshBackend,
  EXPECTED_DSH_VERSION,
  resolveDshBin,
} from "../../packages/execution/dsh-backend.ts";
import {
  getBackendCapabilities,
  isRoleBackendConfigValid,
  validateRoleBackendConfig,
} from "../../packages/execution/role-backends.ts";
import { createTempTestDir } from "./test-root.ts";

const DSH_FIXTURE = resolve("tests/product/fixtures/dsh-runtime.ts");

function makeTempDir(prefix: string): string {
  return createTempTestDir(prefix);
}

test("dsh-restricted.yml excludes audit-observer and enforces read-only", () => {
  const yml = readFileSync(DEFAULT_DSH_PROFILE_PATH, "utf8");
  assert.ok(!/audit-observer/i.test(yml));
  assert.match(yml, /mode:\s*read-only/);
  assert.match(yml, /id:\s*tool-bash[\s\S]*disabled:\s*true/);
  assert.match(yml, /id:\s*tool-fs[\s\S]*disabled:\s*true/);
});

test("role-backends validates codex/dsh combinations and rejects agy or arbitrary models/efforts", () => {
  const caps = getBackendCapabilities({ dshAvailable: true, dshModels: ["deepseek-flash", "deepseek-v4-flash"] });
  assert.equal(caps.find((c) => c.id === "agy")?.available, false);

  const dshCfg = validateRoleBackendConfig({ backend: "deepseek-harness", model: "deepseek-v4-flash", effort: "high" }, caps);
  assert.equal(dshCfg.backend, "deepseek-harness");
  assert.equal(dshCfg.provider, "deepseek-official");

  assert.throws(() => validateRoleBackendConfig({ backend: "agy" }, caps), /not implemented|unavailable|agy\.exe|未在宿主 PATH/i);
  assert.throws(() => validateRoleBackendConfig({ backend: "deepseek-harness", effort: "xhigh" }, caps), /unsupported effort/i);
  assert.throws(() => validateRoleBackendConfig({ backend: "deepseek-harness", model: "deepseek-v4-flash", effort: "medium" }, caps), /unsupported effort/i);
  assert.throws(() => validateRoleBackendConfig({ backend: "deepseek-harness", model: "deepseek-v4", effort: "low" }, caps), /unsupported model/i);
  assert.throws(() => validateRoleBackendConfig({ backend: "codex-app-server", model: "unknown-model" }, caps), /unsupported model/i);

  const dshCap = caps.find((c) => c.id === "deepseek-harness");
  const dshModels = dshCap?.providers[0]?.models ?? [];
  assert.deepEqual(dshModels.map((m) => m.id), ["deepseek-flash", "deepseek-v4-flash"]);
  assert.deepEqual(dshModels[0]?.efforts, ["off", "low", "high", "max"]);
  assert.equal(dshModels[0]?.defaultEffort, "low");

  assert.equal(isRoleBackendConfigValid({ backend: "deepseek-harness", model: "deepseek-v4-flash", effort: "medium" }, caps).valid, false);
  assert.equal(isRoleBackendConfigValid({ backend: "deepseek-harness", model: "deepseek-v4-flash", effort: "low" }, caps).valid, true);
});

test("DshBackend isolates DSH_HOME per role, scrubs secret env, supports resume, and marks missing receipts unknown", async () => {
  const base = makeTempDir("pa-dsh-test-");
  const prevSecret = process.env.PA_TEST_SECRET_TOKEN;
  process.env.PA_TEST_SECRET_TOKEN = "secret-should-be-scrubbed";
  try {
    const tracePath = join(base, "trace.jsonl");
    const homeRoot = join(base, "dsh-homes");
    const backend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "ready", tracePath],
      dshHomeRoot: homeRoot,
    });
    assert.equal(backend.getStatus().available, true);

    const res1 = await backend.runTurn({
      roleId: "role-dsh-1",
      roleKind: "discussion",
      cwd: base,
      prompt: "hello",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "medium",
    });
    assert.equal(res1.status, "succeeded");
    assert.deepEqual(res1.visibleTools, []);
    assert.equal(res1.actualProvider, "deepseek-official");
    assert.equal(res1.actualModel, "deepseek-v4-flash");

    // Resume in the same role home succeeds; resuming from a different role home fails
    const resResume = await backend.runTurn({
      roleId: "role-dsh-1",
      roleKind: "discussion",
      cwd: base,
      prompt: "continue",
      sessionId: res1.sessionId,
    });
    assert.equal(resResume.status, "succeeded");

    const resForeign = await backend.runTurn({
      roleId: "role-dsh-2",
      roleKind: "discussion",
      cwd: base,
      prompt: "steal",
      sessionId: res1.sessionId,
    });
    assert.equal(resForeign.status, "failed");

    const traceLines = readFileSync(tracePath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(traceLines.some((t) => t.hasSecretEnv === true), false);

    // Missing receipts report unknown
    const missingReceiptBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "missing-receipt", tracePath],
      dshHomeRoot: homeRoot,
    });
    const resUnknown = await missingReceiptBackend.runTurn({
      roleId: "role-dsh-3",
      roleKind: "discussion",
      cwd: base,
      prompt: "ping",
    });
    assert.equal(resUnknown.status, "succeeded");
    assert.equal(resUnknown.actualProvider, "unknown");
    assert.equal(resUnknown.actualModel, "unknown");
  } finally {
    if (prevSecret === undefined) delete process.env.PA_TEST_SECRET_TOKEN;
    else process.env.PA_TEST_SECRET_TOKEN = prevSecret;
    rmSync(base, { recursive: true, force: true });
  }
});

test("DSH discovery prefers local then npm prefix and AppData, ignoring PATH and relative prefixes", {
  skip: process.platform !== "win32",
}, t => {
  const root = makeTempDir("pa-dsh-discovery-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const local = join(root, "local.js");
  const stage = (prefix: string) => {
    const dir = join(prefix, "node_modules", "@deepseek-ai", "dsh");
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh", version: EXPECTED_DSH_VERSION, bin: { dsh: "lib/bin.js" },
    }));
    const bin = join(dir, "lib", "bin.js");
    writeFileSync(bin, "throw new Error('untrusted entry');");
    return bin;
  };
  const prefix = join(root, "custom npm");
  const global = stage(prefix);
  const roaming = stage(join(root, "npm"));
  assert.equal(resolveDshBin({ PATH: prefix, NPM_CONFIG_PREFIX: "." }, local), local);
  assert.equal(resolveDshBin({ APPDATA: root }, local), roaming);
  assert.equal(resolveDshBin({ APPDATA: root, npm_config_prefix: prefix }, local), global);
  assert.equal(resolveDshBin({ NPM_CONFIG_PREFIX: prefix }, local), global);
  const rejected = new DshBackend({ dshBin: global }).getRuntimeStatus();
  assert.equal(rejected.available, false);
  assert.match(rejected.reason ?? "", /校验未通过/);
  assert.equal(rejected.reason?.includes(root), false);
  writeFileSync(local, "");
  assert.equal(resolveDshBin({ NPM_CONFIG_PREFIX: prefix, APPDATA: root }, local), local);
});

test("DshBackend timeout terminates only the active child and missing profile/entry disables availability", async () => {
  const base = makeTempDir("pa-dsh-timeout-");
  try {
    const missing = new DshBackend({ dshBin: join(base, "nonexistent.js") });
    const missingStatus = missing.getStatus();
    assert.equal(missingStatus.available, false);
    assert.match(missingStatus.reason ?? "", /可选组件/);
    assert.equal(missingStatus.reason?.includes(base), false);

    const tracePath = join(base, "trace-timeout.jsonl");
    const backend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "hang-timeout", tracePath],
      dshHomeRoot: join(base, "homes"),
      turnTimeoutMs: 300,
    });
    const res = await backend.runTurn({
      roleId: "role-hang",
      roleKind: "implementation",
      cwd: base,
      prompt: "hang",
    });
    assert.equal(res.status, "timed_out");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("DSH-F01: spawns with --profile sdk --patch and fails closed before session/prompt on missing witness or leaked tools", async () => {
  const base = makeTempDir("pa-dsh-f01-");
  try {
    const yml = readFileSync(DEFAULT_DSH_PROFILE_PATH, "utf8");
    assert.match(yml, /dsh-session-capabilities\.mjs/);

    const okTrace = join(base, "ok-trace.jsonl");
    const okBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "ready", okTrace],
      dshHomeRoot: join(base, "homes-ok"),
    });
    const okRes = await okBackend.runTurn({
      roleId: "role-ok",
      roleKind: "discussion",
      cwd: base,
      prompt: "check args",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(okRes.status, "succeeded");
    const okTraces = readFileSync(okTrace, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(okTraces[0]?.profilePath, "sdk");
    assert.equal(okTraces[0]?.patchPath, DEFAULT_DSH_PROFILE_PATH);

    for (const badScenario of [
      "missing-witness",
      "tools-leak",
      "policy-leak",
      "wrong-session",
      "wrong-cwd",
      "missing-tool-entry",
      "non-boolean-flag",
      "missing-policy-session-id",
      "empty-policy-session-id",
      "wrong-type-policy-session-id",
      "wrong-policy-session-id",
      "missing-policy-workspace-root",
      "empty-policy-workspace-root",
      "wrong-type-policy-workspace-root",
      "wrong-policy-workspace-root",
    ] as const) {
      const badTrace = join(base, `${badScenario}-trace.jsonl`);
      const badBackend = new DshBackend({
        dshArgs: [DSH_FIXTURE, badScenario, badTrace],
        dshHomeRoot: join(base, `homes-${badScenario}`),
      });
      const badRes = await badBackend.runTurn({
        roleId: `role-${badScenario}`,
        roleKind: "discussion",
        cwd: base,
        prompt: "should never reach prompt",
        provider: "deepseek-official",
        model: "deepseek-v4-flash",
        effort: "low",
      });
      assert.equal(badRes.status, "failed");
      assert.ok(badRes.errorMessage && badRes.errorMessage.length > 0, `${badScenario} must report failure reason`);
      const badMethods = readFileSync(badTrace, "utf8")
        .trim()
        .split("\n")
        .map((l) => String((JSON.parse(l) as Record<string, unknown>).method ?? ""));
      assert.ok(!badMethods.includes("session/prompt"), `${badScenario} must abort before session/prompt`);
    }

    // Legal production-shaped witness (policy.sessionId + policy.workspaceRoot without top-level aliases) succeeds on resume
    const resumeRes = await okBackend.runTurn({
      roleId: "role-ok",
      roleKind: "discussion",
      cwd: base,
      sessionId: okRes.sessionId,
      resume: true,
      prompt: "resume check",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(resumeRes.status, "succeeded");
    assert.equal(resumeRes.sessionId, okRes.sessionId);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("DSH-F01 round-003: readiness rejects plain-text and wrong-version dshBin and binds locked Koffi", () => {
  const base = makeTempDir("pa-dsh-ready-");
  try {
    const plainTxt = join(base, "not-a-bin.txt");
    writeFileSync(plainTxt, "0.2.1-rc.5\n", "utf8");
    const badTxtBackend = new DshBackend({ dshBin: plainTxt });
    const txtStatus = badTxtBackend.getStatus();
    assert.equal(txtStatus.available, false);
    assert.equal(txtStatus.version, null);

    const wrongVerJs = join(base, "wrong-ver.cjs");
    writeFileSync(wrongVerJs, "console.log('0.2.0');\n", "utf8");
    const badVerBackend = new DshBackend({ dshBin: wrongVerJs });
    assert.equal(badVerBackend.getStatus().available, false);

    // Post-check swapped / mismatched SHA-256 Koffi binary must be rejected by dsh-native-binding.cjs
    const fakeKoffiNode = join(base, "koffi.node");
    writeFileSync(fakeKoffiNode, "not-a-valid-native-module", "utf8");
    const swappedRes = spawnSync(
      process.execPath,
      ["-r", DEFAULT_DSH_NATIVE_BINDING, "-e", "require('@koromix/koffi-win32-x64')"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PA_DSH_KOFFI_NATIVE_PATH: fakeKoffiNode,
          PA_DSH_KOFFI_VERSION: "3.1.1",
          PA_DSH_KOFFI_SHA256: "499d42fc7e4b394767319a8e30af4839dd20b3b8a44aaf23d95e3f28e1331587",
        },
      },
    );
    assert.notEqual(swappedRes.status, 0);
    assert.match(swappedRes.stderr ?? "", /SHA-256 mismatch/i);

    if (existsSync(DEFAULT_DSH_BIN)) {
      const production = new DshBackend({ connection: () => ({}) });
      const passive = production.getStatus();
      assert.equal(passive.available, false);
      assert.equal(passive.runtimeAvailable, true);
      assert.match(passive.reason ?? "", /探测/);
      const prodStatus = production.getRuntimeStatus();
      assert.equal(prodStatus.available, true, prodStatus.reason ?? "expected DSH backend available");
      assert.equal(prodStatus.version, "0.2.2-rc.5");
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("DSH-LIVE-01: binds actualProvider/actualModel/actualEffort from per-turn runtime events and preserves unknown on missing receipt", async () => {
  const base = makeTempDir("pa-dsh-live-01-");
  try {
    const posTrace = join(base, "pos-trace.jsonl");
    const posBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "ready", posTrace],
      dshHomeRoot: join(base, "homes-pos"),
    });
    const posRes = await posBackend.runTurn({
      roleId: "role-pos",
      roleKind: "implementation",
      cwd: base,
      prompt: "positive receipt",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(posRes.status, "succeeded");
    assert.equal(posRes.actualProvider, "deepseek-official");
    assert.equal(posRes.actualModel, "deepseek-v4-flash");
    assert.equal(posRes.actualEffort, "low");

    const misTrace = join(base, "mis-trace.jsonl");
    const misBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "receipt-mismatch", misTrace],
      dshHomeRoot: join(base, "homes-mis"),
    });
    const misRes = await misBackend.runTurn({
      roleId: "role-mis",
      roleKind: "implementation",
      cwd: base,
      prompt: "mismatch receipt",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(misRes.status, "succeeded");
    assert.equal(misRes.requestedProvider, "deepseek-official");
    assert.equal(misRes.requestedModel, "deepseek-v4-flash");
    assert.equal(misRes.requestedEffort, "low");
    assert.equal(misRes.actualProvider, "custom-provider");
    assert.equal(misRes.actualModel, "deepseek-v4-alt");
    assert.equal(misRes.actualEffort, "high");

    const missTrace = join(base, "miss-trace.jsonl");
    const missBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "missing-receipt", missTrace],
      dshHomeRoot: join(base, "homes-miss"),
    });
    const missRes = await missBackend.runTurn({
      roleId: "role-miss",
      roleKind: "implementation",
      cwd: base,
      prompt: "missing receipt",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(missRes.status, "succeeded");
    assert.equal(missRes.actualProvider, "unknown");
    assert.equal(missRes.actualModel, "unknown");
    assert.equal(missRes.actualEffort, "unknown");

    const foreignTrace = join(base, "foreign-trace.jsonl");
    const foreignBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "foreign-session-event", foreignTrace],
      dshHomeRoot: join(base, "homes-foreign"),
    });
    const foreignRes = await foreignBackend.runTurn({
      roleId: "role-foreign",
      roleKind: "implementation",
      cwd: base,
      prompt: "foreign session ignored",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(foreignRes.status, "succeeded");
    assert.equal(foreignRes.actualProvider, "deepseek-official");
    assert.equal(foreignRes.actualModel, "deepseek-v4-flash");
    assert.equal(foreignRes.actualEffort, "low");

    const staleOnlyTrace = join(base, "stale-only-trace.jsonl");
    const staleOnlyBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "stale-turn-receipt-only", staleOnlyTrace],
      dshHomeRoot: join(base, "homes-stale-only"),
    });
    const staleOnlyRes = await staleOnlyBackend.runTurn({
      roleId: "role-stale-only",
      roleKind: "implementation",
      cwd: base,
      prompt: "stale only",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(staleOnlyRes.status, "succeeded");
    assert.equal(staleOnlyRes.actualProvider, "unknown");
    assert.equal(staleOnlyRes.actualModel, "unknown");
    assert.equal(staleOnlyRes.actualEffort, "unknown");

    const stalePlusTrace = join(base, "stale-plus-trace.jsonl");
    const stalePlusBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "stale-turn-plus-current", stalePlusTrace],
      dshHomeRoot: join(base, "homes-stale-plus"),
    });
    const stalePlusRes = await stalePlusBackend.runTurn({
      roleId: "role-stale-plus",
      roleKind: "implementation",
      cwd: base,
      prompt: "stale plus current",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(stalePlusRes.status, "succeeded");
    assert.equal(stalePlusRes.actualProvider, "deepseek-official");
    assert.equal(stalePlusRes.actualModel, "deepseek-v4-flash");
    assert.equal(stalePlusRes.actualEffort, "low");

    const lateStaleTrace = join(base, "late-stale-trace.jsonl");
    const lateStaleBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "late-turn-start-stale-only", lateStaleTrace],
      dshHomeRoot: join(base, "homes-late-stale"),
    });
    const lateStaleRes = await lateStaleBackend.runTurn({
      roleId: "role-late-stale",
      roleKind: "implementation",
      cwd: base,
      prompt: "late stale turn/start only",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(lateStaleRes.status, "succeeded");
    assert.equal(lateStaleRes.actualProvider, "unknown");
    assert.equal(lateStaleRes.actualModel, "unknown");
    assert.equal(lateStaleRes.actualEffort, "unknown");

    const lateMixedTrace = join(base, "late-mixed-trace.jsonl");
    const lateMixedBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "late-turn-start-mixed", lateMixedTrace],
      dshHomeRoot: join(base, "homes-late-mixed"),
    });
    const lateMixedRes = await lateMixedBackend.runTurn({
      roleId: "role-late-mixed",
      roleKind: "implementation",
      cwd: base,
      prompt: "late stale turn/start mixed with current",
      provider: "deepseek-official",
      model: "deepseek-v4-flash",
      effort: "low",
    });
    assert.equal(lateMixedRes.status, "succeeded");
    assert.equal(lateMixedRes.actualProvider, "provider-current");
    assert.equal(lateMixedRes.actualModel, "current");
    assert.equal(lateMixedRes.actualEffort, "low");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("DEL-F01: DshBackend fails on current turn/end native error with sanitized diagnostic and ignores stale turn/end error", async () => {
  const base = makeTempDir("pa-dsh-turn-end-err-");
  try {
    const errTrace = join(base, "native-error.jsonl");
    const errBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "native-turn-end-error", errTrace],
      dshHomeRoot: join(base, "homes-native-err"),
    });
    try {
      const res = await errBackend.runTurn({
        roleId: "role-dsh-err",
        roleKind: "implementation",
        cwd: base,
        prompt: "trigger native turn/end error",
        provider: "deepseek-official",
        model: "deepseek-v4-flash",
        effort: "low",
      });
      assert.equal(res.status, "failed");
      assert.equal(res.finalResponse, "");
      assert.ok(res.errorMessage?.includes("MISSING_CREDENTIAL"));
      assert.ok(!res.errorMessage?.includes("sk-secret1234567890"));
    } finally {
      await errBackend.close();
    }

    const staleTrace = join(base, "stale-error.jsonl");
    const staleBackend = new DshBackend({
      dshArgs: [DSH_FIXTURE, "stale-turn-end-error", staleTrace],
      dshHomeRoot: join(base, "homes-stale-err"),
    });
    try {
      const res = await staleBackend.runTurn({
        roleId: "role-dsh-stale-err",
        roleKind: "implementation",
        cwd: base,
        prompt: "stale turn error before current success",
        provider: "deepseek-official",
        model: "deepseek-v4-flash",
        effort: "low",
      });
      assert.equal(res.status, "succeeded");
      assert.equal(res.finalResponse, "DSH fixture reply (stale-turn-end-error)");
    } finally {
      await staleBackend.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("DSH does not report runtime presence as authentication and refreshes the account catalog", async () => {
  let apiKey = "";
  let status = 401;
  let calls = 0;
  let baseUrl = "";
  const backend = new DshBackend({
    dshArgs: [DSH_FIXTURE, "ready"],
    connection: () => ({
      apiKey, baseUrl,
      fetchImpl: async (url, init) => {
        calls++;
        assert.equal(String(url), "https://api.deepseek.com/models");
        assert.equal(init?.redirect, "error");
        assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + apiKey);
        return Response.json({ data: [{id: "deepseek-flash"}, {id: "other-new-model"}, {id: "other-new-model"}],
          error: {message: apiKey} }, {status});
      },
    }),
  });
  assert.equal(backend.getRuntimeStatus().available, true);
  assert.equal(backend.getStatus().available, false);
  assert.equal((await backend.check()).status, "unconfigured");
  apiKey = "fixture-rejected";
  const denied = await backend.check();
  assert.equal(denied.status, "auth_error");
  assert.ok(!JSON.stringify(denied).includes(apiKey));
  assert.equal(backend.getStatus().available, false);
  status = 200;
  apiKey = "fixture-updated";
  const [one,two] = await Promise.all([backend.check(), backend.check()]);
  assert.deepEqual(one.sampleModels, ["deepseek-flash", "other-new-model"]);
  assert.equal(one, two);
  assert.equal(backend.getStatus().available, true);
  const caps = getBackendCapabilities({dshAvailable: true, dshModels: one.sampleModels});
  assert.equal(validateRoleBackendConfig({backend: "deepseek-harness", model: "other-new-model", effort: "max"}, caps).model, "other-new-model");
  assert.throws(() => validateRoleBackendConfig({backend: "deepseek-harness", model: "deepseek-v4-flash"}, caps), /重新选择/);
  baseUrl = "https://other.invalid";
  assert.equal((await backend.check(true)).ok, false);
  assert.equal(calls, 2);
});

test("installed DSH SDK: restricted profile, streaming and resumed session over loopback", {
  skip: !existsSync(DEFAULT_DSH_BIN), timeout: 150_000,
}, async () => {
  const base = makeTempDir("pa-dsh-sdk-");
  const efforts: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/anthropic/v1/messages") {
      res.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const call = JSON.parse(raw);
    efforts.push(call.thinking?.type === "disabled" ? "off" : call.output_config?.effort);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (type: string, fields: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    send("message_start", { message: { id: "test-msg", type: "message", role: "assistant",
      model: call.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    send("content_block_delta", { index: 0, delta: { type: "text_delta", text: "loopback" } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
    send("message_stop", {});
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const profilePath = join(base, "profile.yml");
  writeFileSync(join(base, "dsh-session-capabilities.mjs"), readFileSync(DEFAULT_DSH_CAPABILITY_WITNESS_MODULE));
  writeFileSync(profilePath, readFileSync(DEFAULT_DSH_PROFILE_PATH, "utf8") +
    `\n- id: llm-deepseek\n  config:\n    baseURL: http://127.0.0.1:${addr.port}/anthropic\n`);
  const backend = new DshBackend({ profilePath, dshHomeRoot: join(base, "homes"),
    connection: () => ({ apiKey: "loopback-only", fetchImpl: async () => Response.json({ data: [{ id: "deepseek-flash" }] }) }) });
  try {
    let sessionId: string | null = null;
    for (const effort of ["low", "max", "off", "high"]) {
      const result = await backend.runTurn({ roleId: "test", roleKind: "implementation", cwd: base,
        prompt: "local test", effort, sessionId, resume: !!sessionId, timeoutMs: 20_000 });
      assert.equal(result.status, "succeeded", result.errorMessage ?? "expected SDK success");
      assert.equal(result.actualModel, "deepseek-flash");
      assert.equal(result.actualEffort, effort);
      assert.deepEqual(result.visibleTools, []);
      assert.equal(result.finalResponse, "loopback");
      assert.ok(result.sessionId);
      if (sessionId) assert.equal(result.sessionId, sessionId);
      sessionId = result.sessionId;
    }
    assert.deepEqual(efforts, ["low", "max", "off", "high"]);
  } finally {
    await backend.close();
    server.close();
    rmSync(base, { recursive: true, force: true });
  }
});
