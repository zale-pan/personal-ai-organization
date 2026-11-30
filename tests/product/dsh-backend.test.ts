import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  DEFAULT_DSH_BIN,
  DEFAULT_DSH_NATIVE_BINDING,
  DEFAULT_DSH_PROFILE_PATH,
  DshBackend,
} from "../../packages/execution/dsh-backend.ts";
import {
  getBackendCapabilities,
  isRoleBackendConfigValid,
  validateRoleBackendConfig,
} from "../../packages/execution/role-backends.ts";

const DSH_FIXTURE = resolve("tests/product/fixtures/dsh-runtime.ts");

function makeTempDir(prefix: string): string {
  const root = process.env.PA_TEST_ROOT ? resolve(process.env.PA_TEST_ROOT) : tmpdir();
  return mkdtempSync(join(root, prefix));
}

test("dsh-restricted.yml excludes audit-observer and enforces read-only", () => {
  const yml = readFileSync(DEFAULT_DSH_PROFILE_PATH, "utf8");
  assert.ok(!/audit-observer/i.test(yml));
  assert.match(yml, /mode:\s*read-only/);
  assert.match(yml, /id:\s*tool-bash[\s\S]*disabled:\s*true/);
  assert.match(yml, /id:\s*tool-fs[\s\S]*disabled:\s*true/);
});

test("role-backends validates codex/dsh combinations and rejects agy or arbitrary models/efforts", () => {
  const caps = getBackendCapabilities();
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
  assert.deepEqual(dshModels.map((m) => m.id), ["deepseek-v4-flash"]);
  assert.deepEqual(dshModels[0]?.efforts, ["low", "high"]);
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

test("DshBackend timeout terminates only the active child and missing profile/entry disables availability", async () => {
  const base = makeTempDir("pa-dsh-timeout-");
  try {
    const missing = new DshBackend({ dshBin: join(base, "nonexistent.js") });
    assert.equal(missing.getStatus().available, false);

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
      const prodStatus = new DshBackend().getStatus();
      assert.equal(prodStatus.available, true, prodStatus.reason ?? "expected DSH backend available");
      assert.equal(prodStatus.version, "0.2.1-rc.5");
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
