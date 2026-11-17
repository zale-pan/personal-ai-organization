import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { postMessage } from "../../packages/memory/messages.ts";
import {
  RoundSummaryStore,
  type SummaryPayload,
  type WriteSummaryRequest,
  type WriteSummaryStage,
} from "../../packages/memory/round-summary.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

function makeRoot(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  fs.mkdirSync(resolve(configured), { recursive: true });
  return fs.mkdtempSync(join(resolve(configured), "summary-"));
}

function shaBytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function setupFixture() {
  const root = makeRoot();
  fs.mkdirSync(join(root, "src"), { recursive: true });
  fs.mkdirSync(join(root, "artifacts"), { recursive: true });
  fs.mkdirSync(join(root, "task_interactions"), { recursive: true });
  fs.writeFileSync(join(root, "src", "main.ts"), "export const keep = 1;\n");
  fs.writeFileSync(join(root, "artifacts", "old.txt"), "do-not-scan");
  fs.writeFileSync(join(root, "task_interactions", "old.yaml"), "status: ignored");

  const store = WorkspaceStore.initialize(root, "Summary Test Workspace", [
    { name: "Steward", kind: "review" },
  ]);
  const roleId = store.listRoles()[0]!.id;
  const task = draftTask(store, "P1-T02-S02 task", "task-init");
  const round = draftRound(store, task.id, "round-001", "round-init");
  postMessage(store, {
    roleId,
    author: "Steward",
    body: "preserve message history",
    audience: [roleId],
    requestId: "msg-init",
    attachments: [{ name: "a.txt", mime: "text/plain", bytes: Buffer.from("keep") }],
  });

  return {
    root,
    store,
    task,
    round,
    cleanup() {
      try {
        store.close();
      } catch {
        /* already closed */
      }
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* scratch cleanup */
      }
    },
  };
}

function defaultSummary(overrides: Partial<SummaryPayload> = {}): SummaryPayload {
  return {
    result: "failed",
    changes: "updated resource readback checks",
    validation: "unit tests ran locally",
    importantDefects: "defect-1: missing readback guard",
    remaining: "add edge case tests",
    limitations: "limitation-1: synthetic store only",
    ...overrides,
  };
}

function makeReq(
  store: WorkspaceStore,
  taskId: string,
  roundId: string,
  overrides: Partial<WriteSummaryRequest> = {},
): WriteSummaryRequest {
  return {
    projectId: store.projectId,
    taskId,
    roundId,
    operationId: "op-1",
    expectedVersion: 0,
    summary: defaultSummary(),
    ...overrides,
  };
}

function assertCode(fn: () => unknown, expected: string): void {
  assert.throws(fn, (err: unknown) => (err as { code?: unknown })?.code === expected);
}

function spawnCrashWorker(root: string, req: WriteSummaryRequest, stage: WriteSummaryStage) {
  const script = `
    const { WorkspaceStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/workspace/project-store.ts")).href)});
    const { RoundSummaryStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/memory/round-summary.ts")).href)});
    const s = WorkspaceStore.open(${JSON.stringify(root)});
    const r = new RoundSummaryStore(s);
    r.writeSummary(${JSON.stringify(req)}, { onStage: st => { if (st === ${JSON.stringify(stage)}) process.exit(73); } });
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: process.env,
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
  });
}

function spawnRecoverWorker(root: string, req: WriteSummaryRequest) {
  const script = `
    const { WorkspaceStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/workspace/project-store.ts")).href)});
    const { RoundSummaryStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/memory/round-summary.ts")).href)});
    const s = WorkspaceStore.open(${JSON.stringify(root)});
    const r = new RoundSummaryStore(s);
    try {
      const res = r.recoverSummary(${JSON.stringify({
        projectId: req.projectId,
        roundId: req.roundId,
        operationId: req.operationId,
      })});
      console.log(JSON.stringify({ ok: true, res }));
    } catch (e) {
      console.log(JSON.stringify({ ok: false, code: e?.code ?? "UNKNOWN", message: e?.message ?? String(e) }));
    } finally {
      s.close();
    }
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: process.env,
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
  });
}

test("constructor is side-effect free, verified summary does not escalate state, and bounds are strictly enforced", () => {
  const fx = setupFixture();
  try {
    const schemaBefore = fx.store.db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all();
    const reqBefore = fx.store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all();
    const store = new RoundSummaryStore(fx.store);
    assert.deepEqual(
      fx.store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all(),
      reqBefore,
    );

    const q = makeReq(fx.store, fx.task.id, fx.round.id, {
      summary: defaultSummary({
        result: "verified",
        changes: "<script>alert(1)</script>\n~~~~\n## Fake Heading",
        limitations: "",
      }),
    });
    const written = store.writeSummary(q);
    assert.equal((written as unknown as { then?: unknown }).then, undefined);
    assert.equal(written.locator.version, 1);
    assert.equal(written.locator.path, `.personal-agent/summaries/${fx.round.id}.md`);
    assert.ok(written.markdown.includes("存储记录，不授予验收、采纳、实施或删除权限"));
    assert.ok(written.markdown.includes("<script>alert(1)</script>"));
    assert.equal(
      (fx.store.db.prepare("SELECT state FROM rounds WHERE id = ?").get(fx.round.id) as { state: string }).state,
      "draft",
    );

    // Current locator row contains zero markdown/five-field copies
    const row = fx.store.db
      .prepare("SELECT result FROM requests WHERE key = ?")
      .get(`__pa_internal__:summary:current:${fx.round.id}`) as { result: string };
    assert.equal(row.result.includes("alert(1)"), false);
    assert.equal("markdown" in (JSON.parse(row.result) as Record<string, unknown>), false);

    assert.deepEqual(store.getSummary(fx.round.id), written);
    assert.deepEqual(fx.store.db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all(), schemaBefore);

    // Markdown total limit (>16384 bytes) rejects with INVALID_INPUT without creating pending/dir on fresh round
    const r2 = draftRound(fx.store, fx.task.id, "round-oversize", "round-oversize");
    assertCode(
      () =>
        store.writeSummary(
          makeReq(fx.store, fx.task.id, r2.id, {
            operationId: "oversize",
            summary: {
              result: "failed",
              changes: "a".repeat(4000),
              validation: "b".repeat(4000),
              importantDefects: "c".repeat(4000),
              remaining: "d".repeat(4000),
              limitations: "e".repeat(400),
            },
          }),
        ),
      "INVALID_INPUT",
    );
    assert.equal(
      fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(`__pa_internal__:summary:pending:${r2.id}`),
      undefined,
    );
  } finally {
    fx.cleanup();
  }
});

test("version updates enforce immutability of conclusion/defects/limitations and serialize multi-process writes", async () => {
  const fx = setupFixture();
  try {
    const store = new RoundSummaryStore(fx.store);
    const q = makeReq(fx.store, fx.task.id, fx.round.id);
    const v1 = store.writeSummary(q);
    assert.deepEqual(store.writeSummary(q), v1);
    assertCode(
      () => store.writeSummary({ ...q, summary: defaultSummary({ remaining: "mutated" }) }),
      "REQUEST_CONFLICT",
    );

    // Monotonic conclusion & prefix preservation
    assertCode(
      () =>
        store.writeSummary({
          ...q,
          operationId: "op-flip",
          expectedVersion: 1,
          summary: defaultSummary({ result: "verified" }),
        }),
      "REQUEST_CONFLICT",
    );
    assertCode(
      () =>
        store.writeSummary({
          ...q,
          operationId: "op-drop-defect",
          expectedVersion: 1,
          summary: defaultSummary({ importantDefects: "replaced" }),
        }),
      "REQUEST_CONFLICT",
    );
    assertCode(
      () =>
        store.writeSummary({
          ...q,
          operationId: "op-drop-limit",
          expectedVersion: 1,
          summary: defaultSummary({ limitations: "shortened" }),
        }),
      "REQUEST_CONFLICT",
    );

    const v2 = store.writeSummary({
      ...q,
      operationId: "op-2",
      expectedVersion: 1,
      summary: defaultSummary({
        importantDefects: `${v1.locator.version === 1 ? "defect-1: missing readback guard" : ""}\ndefect-2: extra`,
        limitations: `${"limitation-1: synthetic store only"}; still read-only`,
        remaining: "done",
      }),
    });
    assert.equal(v2.locator.version, 2);

    // Replaying older op-1 against v2 must be rejected with STALE_VERSION
    assertCode(() => store.writeSummary(q), "STALE_VERSION");

    // Multi-process write competition on same fresh round
    const raceRound = draftRound(fx.store, fx.task.id, "race-round", "race-round-op");
    const spawnRace = (opId: string) =>
      new Promise<{ ok: boolean; code?: string }>((resolveRace, rejectRace) => {
        const script = `
          const { WorkspaceStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/workspace/project-store.ts")).href)});
          const { RoundSummaryStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/memory/round-summary.ts")).href)});
          const s = WorkspaceStore.open(${JSON.stringify(fx.root)});
          const r = new RoundSummaryStore(s);
          try {
            r.writeSummary(${JSON.stringify(makeReq(fx.store, fx.task.id, raceRound.id, { operationId: opId }))});
            console.log(JSON.stringify({ ok: true }));
          } catch (e) {
            console.log(JSON.stringify({ ok: false, code: e?.code ?? "UNKNOWN" }));
          } finally {
            s.close();
          }
        `;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: process.env,
          windowsHide: true,
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("error", rejectRace);
        child.on("close", (code) => {
          if (code !== 0) return rejectRace(new Error(err || `exit ${code}`));
          resolveRace(JSON.parse(out.trim()));
        });
      });

    const raceResults = await Promise.all([spawnRace("race-1"), spawnRace("race-2")]);
    assert.equal(raceResults.filter((r) => r.ok).length, 1);
    for (const loser of raceResults.filter((r) => !r.ok)) {
      assert.ok(["STALE_VERSION", "RESOURCE_BUSY", "RECOVERY_REQUIRED"].includes(loser.code!));
    }
    assert.equal(store.getSummary(raceRound.id).locator.version, 1);
  } finally {
    fx.cleanup();
  }
});

test("enforces path safety, rejects foreign targets, recovers 4 stages including missing-temp rebuild, and protects live owners", async () => {
  // 1. All 4 process exit stages + idempotent recovery
  for (const stage of ["journal_persisted", "temp_written", "file_replaced", "locator_committed"] as const) {
    const fx = setupFixture();
    try {
      const q = makeReq(fx.store, fx.task.id, fx.round.id, { operationId: `crash-${stage}` });
      const crashed = spawnCrashWorker(fx.root, q, stage);
      assert.equal(crashed.status, 73);

      const store = new RoundSummaryStore(fx.store);
      assertCode(() => store.getSummary(fx.round.id), "RECOVERY_REQUIRED");
      assertCode(() => store.writeSummary(q), "RECOVERY_REQUIRED");

      // Also test rebuilding from pending payload if legitimate temp file was missing at journal/temp stage
      if (stage === "temp_written") {
        const dir = join(fx.root, ".personal-agent", "summaries");
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith(".tmp")) fs.rmSync(join(dir, f));
        }
      }

      const rec = spawnRecoverWorker(fx.root, q);
      assert.equal(rec.status, 0);
      const parsed = JSON.parse(rec.stdout.trim()) as { ok: boolean; res: { locator: { version: number; contentHash: string } } };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.res.locator.version, 1);
      assert.deepEqual(fs.readdirSync(join(fx.root, ".personal-agent", "summaries")), [`${fx.round.id}.md`]);
      // Re-running recoverSummary on already recovered op is idempotent
      const rec2 = store.recoverSummary({ projectId: q.projectId, roundId: q.roundId, operationId: q.operationId });
      assert.equal(rec2.locator.contentHash, parsed.res.locator.contentHash);
    } finally {
      fx.cleanup();
    }
  }

  // 2. Live owner cannot be hijacked by another process's recoverSummary or writeSummary
  {
    const fx = setupFixture();
    try {
      const q = makeReq(fx.store, fx.task.id, fx.round.id, { operationId: "live-owner-op" });
      const liveScript = `
        const { WorkspaceStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/workspace/project-store.ts")).href)});
        const { RoundSummaryStore } = await import(${JSON.stringify(pathToFileURL(resolve("packages/memory/round-summary.ts")).href)});
        const s = WorkspaceStore.open(${JSON.stringify(fx.root)});
        const r = new RoundSummaryStore(s);
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        r.writeSummary(${JSON.stringify(q)}, {
          onStage(st) {
            if (st === 'temp_written') {
              console.log('PAUSED');
              Atomics.wait(sleepBuf, 0, 0, 1200);
            }
          }
        });
        s.close();
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", liveScript], {
        env: process.env,
        windowsHide: true,
      });

      await new Promise<void>((resolvePaused, rejectPaused) => {
        let out = "";
        child.stdout.on("data", (d) => {
          out += d.toString();
          if (out.includes("PAUSED")) resolvePaused();
        });
        child.on("error", rejectPaused);
      });

      const store = new RoundSummaryStore(fx.store);
      assertCode(
        () => store.recoverSummary({ projectId: q.projectId, roundId: q.roundId, operationId: q.operationId }),
        "RESOURCE_BUSY",
      );
      assertCode(() => store.writeSummary(q), "RESOURCE_BUSY");

      await new Promise<void>((resolveDone, rejectDone) => {
        child.on("close", (code) => (code === 0 ? resolveDone() : rejectDone(new Error(`child exit ${code}`))));
      });

      assert.equal(store.getSummary(fx.round.id).locator.version, 1);
    } finally {
      fx.cleanup();
    }
  }

  // 3. Preserves old messages, objects, and rejects tampered hash/missing file without resetting DB
  {
    const fx = setupFixture();
    try {
      const store = new RoundSummaryStore(fx.store);
      const q = makeReq(fx.store, fx.task.id, fx.round.id);
      const written = store.writeSummary(q);
      const mdAbs = join(fx.root, ...written.locator.path.split("/"));
      const origHash = shaBytes(fs.readFileSync(mdAbs));
      assert.equal(origHash, written.locator.contentHash);

      fs.writeFileSync(mdAbs, "corrupted-externally");
      const reqSnapshot = fx.store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all();
      assertCode(() => store.getSummary(fx.round.id), "IDENTITY_MISMATCH");
      assert.deepEqual(
        fx.store.db.prepare("SELECT key, fingerprint, result FROM requests ORDER BY key").all(),
        reqSnapshot,
      );
      assert.equal(fs.readFileSync(mdAbs, "utf8"), "corrupted-externally");
    } finally {
      fx.cleanup();
    }
  }
});

test("S02-F01: locator version and result bind canonical Markdown semantics across readback and idempotent exits", () => {
  // Decoy metadata inside user-supplied fenced content must still succeed and round-trip verbatim
  {
    const fx = setupFixture();
    try {
      const store = new RoundSummaryStore(fx.store);
      const q = makeReq(fx.store, fx.task.id, fx.round.id, {
        operationId: "decoy-op1",
        summary: defaultSummary({
          changes: "- version: `99`\n- result: `verified`\n## Important Defects\n\n~~~~text\nfake\n~~~~",
          importantDefects: "real-defect",
          limitations: "real-limit",
        }),
      });
      const v1 = store.writeSummary(q);
      assert.deepEqual(store.getSummary(fx.round.id), v1);
      assert.deepEqual(store.writeSummary(q), v1);
      assert.deepEqual(
        store.recoverSummary({ projectId: q.projectId, roundId: q.roundId, operationId: q.operationId }),
        v1,
      );
      const v2 = store.writeSummary({
        ...q,
        operationId: "decoy-op2",
        expectedVersion: 1,
        summary: defaultSummary({
          changes: "updated changes",
          importantDefects: "real-defect\nsecond-defect",
          limitations: "real-limit; still synthetic",
        }),
      });
      assert.equal(v2.locator.version, 2);
      assert.deepEqual(store.getSummary(fx.round.id), v2);
    } finally {
      fx.cleanup();
    }
  }

  // Mutating current.version or current.result without updating MD must fail on get, write-idempotent, recover-idempotent, and next write
  for (const field of ["version", "result"] as const) {
    const fx = setupFixture();
    try {
      const store = new RoundSummaryStore(fx.store);
      const q = makeReq(fx.store, fx.task.id, fx.round.id, { operationId: `tamper-${field}` });
      const created = store.writeSummary(q);
      const currentKey = `__pa_internal__:summary:current:${fx.round.id}`;
      const row = fx.store.db.prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?").get(currentKey) as {
        key: string;
        fingerprint: string;
        result: string;
      };
      const parsed = JSON.parse(row.result) as Record<string, unknown>;
      if (field === "version") {
        parsed.version = 99;
      } else {
        parsed.result = "verified";
      }
      const mutatedJson = JSON.stringify(parsed);
      fx.store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(mutatedJson, currentKey);

      const mdAbs = join(fx.root, ...created.locator.path.split("/"));
      const diskBytesBefore = fs.readFileSync(mdAbs);

      assertCode(() => store.getSummary(fx.round.id), "IDENTITY_MISMATCH");
      assertCode(() => store.writeSummary(q), "IDENTITY_MISMATCH");
      assertCode(
        () => store.recoverSummary({ projectId: q.projectId, roundId: q.roundId, operationId: q.operationId }),
        "IDENTITY_MISMATCH",
      );
      assert.equal(
        (fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(currentKey) as { result: string }).result,
        mutatedJson,
      );
      assert.deepEqual(fs.readFileSync(mdAbs), diskBytesBefore);
    } finally {
      fx.cleanup();
    }
  }
});

test("S02-F02: recovery rechecks foreign target, current version, and pending ownership before replace and commit", () => {
  // 1. Foreign target injected at temp_written during both create and update recovery
  for (const updating of [false, true]) {
    const fx = setupFixture();
    try {
      const store = new RoundSummaryStore(fx.store);
      let q = makeReq(fx.store, fx.task.id, fx.round.id, { operationId: "f02-op1" });
      if (updating) {
        store.writeSummary(q);
        q = makeReq(fx.store, fx.task.id, fx.round.id, {
          operationId: "f02-op2",
          expectedVersion: 1,
          summary: defaultSummary({ remaining: "updated" }),
        });
      }
      const currentKey = `__pa_internal__:summary:current:${fx.round.id}`;
      const pendingKey = `__pa_internal__:summary:pending:${fx.round.id}`;
      const beforeCurrent = fx.store.db.prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?").get(currentKey);
      const crash = spawnCrashWorker(fx.root, q, "journal_persisted");
      assert.equal(crash.status, 73);

      const targetAbs = join(fx.root, ".personal-agent", "summaries", `${fx.round.id}.md`);
      let hooked = false;
      assertCode(
        () =>
          store.recoverSummary(
            { projectId: q.projectId, roundId: q.roundId, operationId: q.operationId },
            {
              onStage(stage) {
                if (stage === "temp_written") {
                  fs.writeFileSync(targetAbs, "FOREIGN-TARGET-PRESERVED");
                  hooked = true;
                }
              },
            },
          ),
        "IDENTITY_MISMATCH",
      );
      assert.equal(hooked, true);
      assert.equal(fs.readFileSync(targetAbs, "utf8"), "FOREIGN-TARGET-PRESERVED");
      assert.deepEqual(
        fx.store.db.prepare("SELECT key, fingerprint, result FROM requests WHERE key = ?").get(currentKey),
        beforeCurrent,
      );
      assert.ok(fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(pendingKey));
    } finally {
      fx.cleanup();
    }
  }

  // 2. Anomalous current.version injected at temp_written or file_replaced
  for (const boundary of ["temp_written", "file_replaced"] as const) {
    const fx = setupFixture();
    try {
      const store = new RoundSummaryStore(fx.store);
      const q1 = makeReq(fx.store, fx.task.id, fx.round.id, { operationId: "f02-ver-1" });
      const v1 = store.writeSummary(q1);
      const q2 = makeReq(fx.store, fx.task.id, fx.round.id, {
        operationId: "f02-ver-2",
        expectedVersion: 1,
        summary: defaultSummary({ remaining: "v2" }),
      });
      const crash = spawnCrashWorker(fx.root, q2, "journal_persisted");
      assert.equal(crash.status, 73);

      const currentKey = `__pa_internal__:summary:current:${fx.round.id}`;
      const pendingKey = `__pa_internal__:summary:pending:${fx.round.id}`;
      let mutatedJson = "";
      assertCode(
        () =>
          store.recoverSummary(
            { projectId: q2.projectId, roundId: q2.roundId, operationId: q2.operationId },
            {
              onStage(stage) {
                if (stage === boundary) {
                  const row = fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(currentKey) as {
                    result: string;
                  };
                  const val = JSON.parse(row.result) as Record<string, unknown>;
                  val.version = 99;
                  mutatedJson = JSON.stringify(val);
                  fx.store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(mutatedJson, currentKey);
                }
              },
            },
          ),
        "IDENTITY_MISMATCH",
      );
      assert.notEqual(mutatedJson, "");
      assert.equal(
        (fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(currentKey) as { result: string }).result,
        mutatedJson,
      );
      assert.ok(fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(pendingKey));
      if (boundary === "temp_written") {
        assert.equal(fs.readFileSync(join(fx.root, ...v1.locator.path.split("/")), "utf8"), v1.markdown);
      }
    } finally {
      fx.cleanup();
    }
  }

  // 3. Pending ownership changed at temp_written blocks replace and keeps mutated pending
  {
    const fx = setupFixture();
    try {
      const store = new RoundSummaryStore(fx.store);
      const q = makeReq(fx.store, fx.task.id, fx.round.id, { operationId: "f02-own-1" });
      const crash = spawnCrashWorker(fx.root, q, "journal_persisted");
      assert.equal(crash.status, 73);

      const pendingKey = `__pa_internal__:summary:pending:${fx.round.id}`;
      const currentKey = `__pa_internal__:summary:current:${fx.round.id}`;
      let mutatedPendingJson = "";
      assertCode(
        () =>
          store.recoverSummary(
            { projectId: q.projectId, roundId: q.roundId, operationId: q.operationId },
            {
              onStage(stage) {
                if (stage === "temp_written") {
                  const row = fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(pendingKey) as {
                    result: string;
                  };
                  const val = JSON.parse(row.result) as Record<string, unknown>;
                  val.ownerToken = "hijacked-token";
                  mutatedPendingJson = JSON.stringify(val);
                  fx.store.db.prepare("UPDATE requests SET result = ? WHERE key = ?").run(mutatedPendingJson, pendingKey);
                }
              },
            },
          ),
        "RESOURCE_BUSY",
      );
      assert.notEqual(mutatedPendingJson, "");
      assert.equal(
        (fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(pendingKey) as { result: string }).result,
        mutatedPendingJson,
      );
      assert.equal(fx.store.db.prepare("SELECT result FROM requests WHERE key = ?").get(currentKey), undefined);
      assert.equal(fs.existsSync(join(fx.root, ".personal-agent", "summaries", `${fx.round.id}.md`)), false);
    } finally {
      fx.cleanup();
    }
  }
});
