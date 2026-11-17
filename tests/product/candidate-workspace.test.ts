import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  compareCandidate,
  createCandidate,
  getCandidate,
  type CandidateBaseline,
  type CandidateRequest,
} from "../../packages/workspace/candidates.ts";
import { acquireWriteLease, readWriteLease, releaseWriteLease } from "../../packages/workspace/write-lease.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} = fs;

function createSyntheticProject(options: { git?: boolean; prefix?: string } = {}): {
  root: string;
  store: WorkspaceStore;
  task: { id: string; title: string; state: string; synthetic: true };
  round: { id: string; taskId: string; title: string; state: string; synthetic: true };
  request: CandidateRequest;
  cleanup: () => void;
} {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const base = resolve(configured);
  if (base.toLowerCase() === resolve(process.cwd()).toLowerCase()) {
    throw new Error("refusing to use project root as PA_TEST_ROOT");
  }
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, options.prefix ?? "中文 候选工作区-"));
  const store = WorkspaceStore.initialize(root, "Candidate Workspace Test", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
  ]);

  mkdirSync(join(root, "src", "中文 子目录"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "export const version = 1;\n");
  writeFileSync(join(root, "src", "中文 子目录", "helper file.ts"), "export const helper = '初始值';\n");
  writeFileSync(join(root, "src", "untracked.txt"), "未跟踪内容\n");

  if (options.git) {
    const gitExe = process.env.PA_GIT_EXE ?? "C:/Program Files/Git/cmd/git.exe";
    execFileSync(gitExe, ["init", "--quiet", root]);
    execFileSync(gitExe, ["-C", root, "add", "src/main.ts", "src/中文 子目录/helper file.ts"]);
    writeFileSync(join(root, "src", "main.ts"), "export const version = 2; // dirty\n");
  }

  for (const unselected of ["artifacts/history", "node_modules/pkg", "out/build", "docs/notes"]) {
    mkdirSync(join(root, unselected), { recursive: true });
    writeFileSync(join(root, unselected, "canary.txt"), `unselected:${unselected}\n`);
  }

  const task = store.createDraftTask("P1-T01 synthetic task", "task-req-1");
  const round = store.createDraftRound(task.id, "round-001", "round-req-1");

  const request: CandidateRequest = {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "cand-op-001",
    inputs: ["src"],
    exclusions: [],
  };

  return {
    root,
    store,
    task,
    round,
    request,
    cleanup: () => {
      try {
        store.close();
      } catch {
        /* already closed */
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      } catch {
        /* keep scratch on Windows lock */
      }
    },
  };
}

for (const useGit of [false, true]) {
  test(`W01/W03 (${useGit ? "Git dirty + untracked" : "non-Git"}): creates isolated candidate with Chinese/space paths, baseline, and zero unselected directory scans`, async () => {
    const ctx = createSyntheticProject({ git: useGit });
    try {
      mkdirSync(join(ctx.root, "src", "excluded-sub"), { recursive: true });
      writeFileSync(join(ctx.root, "src", "excluded-sub", "skip.txt"), "should not be read or copied\n");

      const originalMain = readFileSync(join(ctx.root, "src", "main.ts"));
      const originalHelper = readFileSync(join(ctx.root, "src", "中文 子目录", "helper file.ts"));

      const readdirCalls: string[] = [];
      const lstatCalls: string[] = [];
      const readFileCalls: string[] = [];

      const origReaddirSync = fs.readdirSync;
      const origLstatSync = fs.lstatSync;
      const origReadFileSync = fs.readFileSync;

      fs.readdirSync = ((pathArg: fs.PathLike, ...rest: unknown[]) => {
        readdirCalls.push(resolve(String(pathArg)));
        return (origReaddirSync as (...args: unknown[]) => unknown)(pathArg, ...rest);
      }) as typeof fs.readdirSync;
      fs.lstatSync = ((pathArg: fs.PathLike, ...rest: unknown[]) => {
        lstatCalls.push(resolve(String(pathArg)));
        return (origLstatSync as (...args: unknown[]) => unknown)(pathArg, ...rest);
      }) as typeof fs.lstatSync;
      fs.readFileSync = ((pathArg: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (typeof pathArg === "string" || Buffer.isBuffer(pathArg) || pathArg instanceof URL) {
          readFileCalls.push(resolve(String(pathArg)));
        }
        return (origReadFileSync as (...args: unknown[]) => unknown)(pathArg, ...rest);
      }) as typeof fs.readFileSync;

      let candidate;
      try {
        candidate = await createCandidate(ctx.store, {
          ...ctx.request,
          exclusions: ["src/excluded-sub"],
        });
      } finally {
        fs.readdirSync = origReaddirSync;
        fs.lstatSync = origLstatSync;
        fs.readFileSync = origReadFileSync;
      }

      assert.equal(candidate.state, "ready");
      assert.equal(candidate.projectId, ctx.store.projectId);
      assert.equal(candidate.taskId, ctx.task.id);
      assert.equal(candidate.roundId, ctx.round.id);
      assert.equal(candidate.operationId, ctx.request.operationId);
      assert.equal(
        candidate.sourcePath,
        join(ctx.root, ".personal-agent", "workspaces", candidate.candidateId, "source"),
      );
      assert.equal(
        candidate.metadataPath,
        join(ctx.root, ".personal-agent", "workspaces", candidate.candidateId, "metadata.json"),
      );
      assert.equal(
        candidate.baselinePath,
        join(ctx.root, ".personal-agent", "workspaces", candidate.candidateId, "baseline.json"),
      );

      // W03: Verify via intercepted filesystem access counts that unselected directories and excluded subtrees were NEVER scanned or read.
      const forbiddenPrefixes = [
        join(ctx.root, "artifacts"),
        join(ctx.root, "node_modules"),
        join(ctx.root, "out"),
        join(ctx.root, "docs"),
        join(ctx.root, ".git"),
        join(ctx.root, "src", "excluded-sub"),
      ].map((p) => resolve(p).toLowerCase());

      const allSourceTouches = [...readdirCalls, ...lstatCalls, ...readFileCalls];
      assert.ok(
        allSourceTouches.some((p) => p.toLowerCase().startsWith(resolve(join(ctx.root, "src")).toLowerCase())),
        "expected selected input src to be accessed",
      );
      for (const prefix of forbiddenPrefixes) {
        const hits = allSourceTouches.filter((p) => p === prefix || p.startsWith(`${prefix}\\`));
        assert.deepEqual(hits, [], `unselected/excluded prefix must have 0 fs accesses: ${prefix}`);
      }

      // Verify copied contents and absence of unselected/excluded directories in candidate/source.
      assert.deepEqual(readFileSync(join(candidate.sourcePath, "src", "main.ts")), originalMain);
      assert.deepEqual(
        readFileSync(join(candidate.sourcePath, "src", "中文 子目录", "helper file.ts")),
        originalHelper,
      );
      assert.equal(readFileSync(join(candidate.sourcePath, "src", "untracked.txt"), "utf8"), "未跟踪内容\n");
      for (const rel of [".git", ".personal-agent", "artifacts", "node_modules", "out", "docs", "src/excluded-sub"]) {
        assert.equal(existsSync(join(candidate.sourcePath, rel)), false, `must not exist in candidate: ${rel}`);
      }

      // Verify baseline structure.
      const baseline = JSON.parse(readFileSync(candidate.baselinePath, "utf8")) as CandidateBaseline;
      assert.equal(baseline.projectId, ctx.store.projectId);
      assert.equal(baseline.candidateId, candidate.candidateId);
      assert.equal(baseline.taskId, ctx.task.id);
      assert.equal(baseline.roundId, ctx.round.id);
      assert.deepEqual(baseline.inputs, ["src"]);
      assert.deepEqual(baseline.exclusions, ["src/excluded-sub"]);
      assert.deepEqual(baseline.directories, ["src", "src/中文 子目录"]);
      assert.deepEqual(
        baseline.entries.map((e) => e.path),
        ["src/main.ts", "src/untracked.txt", "src/中文 子目录/helper file.ts"],
      );
      assert.ok(
        baseline.entries.every(
          (e) => e.type === "file" && Number.isInteger(e.bytes) && /^[0-9a-f]{64}$/.test(e.sha256),
        ),
      );

      // Mutating candidate/source does not pollute original source.
      writeFileSync(join(candidate.sourcePath, "src", "main.ts"), "export const version = 999;\n");
      writeFileSync(join(candidate.sourcePath, "src", "cand-only.ts"), "export const extra = true;\n");
      unlinkSync(join(candidate.sourcePath, "src", "untracked.txt"));
      assert.deepEqual(readFileSync(join(ctx.root, "src", "main.ts")), originalMain);
      assert.equal(existsSync(join(ctx.root, "src", "cand-only.ts")), false);
      assert.equal(readFileSync(join(ctx.root, "src", "untracked.txt"), "utf8"), "未跟踪内容\n");

      const diff = await compareCandidate(ctx.store, candidate.candidateId);
      assert.deepEqual(diff.sourceChanges, []);
      assert.deepEqual(diff.candidateChanges, [
        { path: "src/cand-only.ts", operation: "add" },
        { path: "src/main.ts", operation: "modify" },
        { path: "src/untracked.txt", operation: "delete" },
      ]);
    } finally {
      ctx.cleanup();
    }
  });
}

test("W02: idempotency, operationId conflict, source drift before commit, incomplete recovery across reopen, and post-ready source drift diff", async () => {
  const ctx = createSyntheticProject();
  try {
    // 1. Source drift during creation (via beforeCommit) throws SOURCE_CHANGED and marks incomplete.
    await assert.rejects(
      async () =>
        createCandidate(ctx.store, ctx.request, {
          beforeCommit: () => {
            writeFileSync(join(ctx.root, "src", "drifted.ts"), "export const drifted = 1;\n");
          },
        }),
      (err: unknown) => (err as { code?: string }).code === "SOURCE_CHANGED",
    );

    const workspaceDirs = readdirSync(join(ctx.root, ".personal-agent", "workspaces"));
    assert.equal(workspaceDirs.length, 1);
    const incompleteCandidateId = workspaceDirs[0];
    const incompleteMeta = JSON.parse(
      readFileSync(join(ctx.root, ".personal-agent", "workspaces", incompleteCandidateId, "metadata.json"), "utf8"),
    ) as { candidateId: string; state: string };
    assert.equal(incompleteMeta.state, "incomplete");

    // Incomplete candidate cannot be retrieved as ready or leased.
    await assert.rejects(
      async () => getCandidate(ctx.store, incompleteCandidateId),
      (err: unknown) => (err as { code?: string }).code === "INCOMPLETE",
    );
    await assert.rejects(
      async () =>
        acquireWriteLease(ctx.store, {
          candidateId: incompleteCandidateId,
          ownerId: "owner-1",
          operationId: "lease-op-incomplete",
        }),
      (err: unknown) => (err as { code?: string }).code === "INCOMPLETE",
    );

    // 2. Retrying the same request under the same operationId rebuilds under the same candidateId and verifies.
    const recovered = await createCandidate(ctx.store, ctx.request);
    assert.equal(recovered.candidateId, incompleteCandidateId);
    assert.equal(recovered.state, "ready");
    assert.equal(existsSync(join(recovered.sourcePath, "src", "drifted.ts")), true);

    // 3. Idempotent retry returns the exact same candidate even after source later changes.
    writeFileSync(join(ctx.root, "src", "main.ts"), "export const version = 3;\n");
    unlinkSync(join(ctx.root, "src", "untracked.txt"));
    writeFileSync(join(ctx.root, "src", "after-ready.txt"), "new in source\n");

    const retrySame = await createCandidate(ctx.store, ctx.request);
    assert.equal(retrySame.candidateId, recovered.candidateId);
    assert.equal(existsSync(join(retrySame.sourcePath, "src", "after-ready.txt")), false);

    // Same operationId with different request throws REQUEST_CONFLICT.
    await assert.rejects(
      async () => createCandidate(ctx.store, { ...ctx.request, inputs: ["src/main.ts"] }),
      (err: unknown) => (err as { code?: string }).code === "REQUEST_CONFLICT",
    );

    // compareCandidate reports sorted sourceChanges against baseline.
    const comparison = await compareCandidate(ctx.store, recovered.candidateId);
    assert.deepEqual(comparison.sourceChanges, [
      { path: "src/after-ready.txt", operation: "add" },
      { path: "src/main.ts", operation: "modify" },
      { path: "src/untracked.txt", operation: "delete" },
    ]);
    assert.deepEqual(comparison.candidateChanges, []);

    // 4. Interruption at commit boundary followed by store reopen does not treat residue as ready, and retry recovers.
    const secondReq: CandidateRequest = {
      ...ctx.request,
      operationId: "cand-op-interrupted",
    };
    await assert.rejects(
      async () =>
        createCandidate(ctx.store, secondReq, {
          beforeCommit: () => {
            throw new Error("simulated crash before commit");
          },
        }),
      (err: unknown) => (err as { code?: string }).code === "INCOMPLETE",
    );
    const secondDirs = readdirSync(join(ctx.root, ".personal-agent", "workspaces")).filter(
      (id) => id !== recovered.candidateId,
    );
    assert.equal(secondDirs.length, 1);
    const interruptedCandidateId = secondDirs[0];
    const interruptedMeta = JSON.parse(
      readFileSync(join(ctx.root, ".personal-agent", "workspaces", interruptedCandidateId, "metadata.json"), "utf8"),
    ) as { candidateId: string; state: string };
    assert.equal(interruptedMeta.state, "incomplete");

    ctx.store.close();
    const reopened = WorkspaceStore.open(ctx.root);
    try {
      await assert.rejects(
        async () => getCandidate(reopened, interruptedCandidateId),
        (err: unknown) => (err as { code?: string }).code === "INCOMPLETE",
      );
      const rebuilt = await createCandidate(reopened, secondReq);
      assert.equal(rebuilt.candidateId, interruptedCandidateId);
      assert.equal(rebuilt.state, "ready");
    } finally {
      reopened.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test("W04: rejects invalid types, overlapping/duplicate/conflicting paths, root escapes, junctions, wrong identities, and tampered metadata/baseline", async () => {
  const ctx = createSyntheticProject();
  const outside = createSyntheticProject({ prefix: "outside-" });
  try {
    // Type validation: numbers are never coerced to strings; extra fields rejected.
    await assert.rejects(
      async () =>
        createCandidate(ctx.store, {
          ...ctx.request,
          operationId: 12345 as unknown as string,
        }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    );
    await assert.rejects(
      async () =>
        createCandidate(ctx.store, {
          ...ctx.request,
          extraField: true,
        } as unknown as CandidateRequest),
      (err: unknown) => (err as { code?: string }).code === "INVALID_INPUT",
    );

    // Path & input rules: duplicates, case conflicts, parent-child overlap, exclusion == input, exclusion outside input, missing path, reserved dirs, traversal.
    const invalidInputCases: Array<{ inputs: string[]; exclusions?: string[]; expectedCode: string }> = [
      { inputs: [], expectedCode: "INVALID_INPUT" },
      { inputs: ["src", "src"], expectedCode: "INVALID_INPUT" },
      { inputs: ["src/main.ts", "SRC/MAIN.TS"], expectedCode: "INVALID_INPUT" },
      { inputs: ["src", "src/main.ts"], expectedCode: "INVALID_INPUT" },
      { inputs: ["src"], exclusions: ["src"], expectedCode: "INVALID_INPUT" },
      { inputs: ["src"], exclusions: ["docs/notes"], expectedCode: "INVALID_INPUT" },
      { inputs: ["missing-dir"], expectedCode: "INVALID_INPUT" },
      { inputs: ["../escape"], expectedCode: "PATH_UNSAFE" },
      { inputs: [ctx.root], expectedCode: "PATH_UNSAFE" },
      { inputs: [".personal-agent"], expectedCode: "PATH_UNSAFE" },
      { inputs: [".git"], expectedCode: "PATH_UNSAFE" },
      { inputs: ["node_modules"], expectedCode: "PATH_UNSAFE" },
      { inputs: ["src/CON.txt"], expectedCode: "PATH_UNSAFE" },
      { inputs: ["src/bad*name.ts"], expectedCode: "PATH_UNSAFE" },
    ];

    for (const item of invalidInputCases) {
      await assert.rejects(
        async () =>
          createCandidate(ctx.store, {
            ...ctx.request,
            inputs: item.inputs,
            exclusions: item.exclusions ?? [],
          }),
        (err: unknown) => (err as { code?: string }).code === item.expectedCode,
        `expected ${item.expectedCode} for inputs=${JSON.stringify(item.inputs)}`,
      );
    }

    // Wrong projectId / taskId / roundId -> IDENTITY_MISMATCH
    await assert.rejects(
      async () => createCandidate(ctx.store, { ...ctx.request, projectId: "wrong-project" }),
      (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
    );
    await assert.rejects(
      async () => createCandidate(ctx.store, { ...ctx.request, taskId: "wrong-task" }),
      (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
    );
    await assert.rejects(
      async () => createCandidate(ctx.store, { ...ctx.request, roundId: "wrong-round" }),
      (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
    );

    // Directory junction inside inputs is rejected and outside directory is untouched.
    const junctionPath = join(ctx.root, "src", "linked-outside");
    symlinkSync(outside.root, junctionPath, "junction");
    await assert.rejects(
      async () => createCandidate(ctx.store, ctx.request),
      (err: unknown) => (err as { code?: string }).code === "PATH_UNSAFE",
    );
    rmSync(junctionPath, { recursive: true, force: true });

    // Valid candidate creation, then test tamper detection on metadata.json, baseline.json, and source dir.
    const valid = await createCandidate(ctx.store, ctx.request);
    assert.equal((await getCandidate(ctx.store, valid.candidateId)).candidateId, valid.candidateId);

    await assert.rejects(
      async () => getCandidate(ctx.store, "../outside"),
      (err: unknown) => (err as { code?: string }).code === "PATH_UNSAFE",
    );
    await assert.rejects(
      async () => getCandidate(ctx.store, "non-existent-candidate"),
      (err: unknown) => (err as { code?: string }).code === "NOT_FOUND",
    );

    // Tamper baseline.json
    const origBaseline = readFileSync(valid.baselinePath, "utf8");
    const tamperedBaseline = JSON.parse(origBaseline) as Record<string, unknown>;
    tamperedBaseline.entries = [];
    writeFileSync(valid.baselinePath, JSON.stringify(tamperedBaseline, null, 2));
    await assert.rejects(
      async () => getCandidate(ctx.store, valid.candidateId),
      (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
    );
    await assert.rejects(
      async () => compareCandidate(ctx.store, valid.candidateId),
      (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
    );
    writeFileSync(valid.baselinePath, origBaseline);
    assert.equal((await getCandidate(ctx.store, valid.candidateId)).state, "ready");

    // Tamper metadata.json
    const origMeta = readFileSync(valid.metadataPath, "utf8");
    const tamperedMeta = JSON.parse(origMeta) as Record<string, unknown>;
    tamperedMeta.projectId = "forged-project";
    writeFileSync(valid.metadataPath, JSON.stringify(tamperedMeta, null, 2));
    await assert.rejects(
      async () => getCandidate(ctx.store, valid.candidateId),
      (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
    );
    writeFileSync(valid.metadataPath, origMeta);

    // Replace candidate source directory with a junction.
    rmSync(valid.sourcePath, { recursive: true, force: true });
    symlinkSync(outside.root, valid.sourcePath, "junction");
    await assert.rejects(
      async () => getCandidate(ctx.store, valid.candidateId),
      (err: unknown) => (err as { code?: string }).code === "PATH_UNSAFE",
    );
  } finally {
    ctx.cleanup();
    outside.cleanup();
  }
});

test("T01-F01 / T01-F02 / T01-F03: preserves sqlite_schema, recovers real child exit after ready metadata, and isolates stale beforeCommit attempts from ready leased candidates", async () => {
  const ctx = createSyntheticProject({ prefix: "f01-f02-f03-" });
  try {
    // T01-F01: Record original sqlite_schema and user_version before any candidate or lease operations.
    const schemaBefore = ctx.store.db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const versionBefore = ctx.store.db.prepare("PRAGMA user_version").get();

    // T01-F02: Real child process exiting with code 73 inside afterReadyMetadata hook.
    ctx.store.close();
    const storeUrl = pathToFileURL(resolve("packages/workspace/project-store.ts")).href;
    const candidatesUrl = pathToFileURL(resolve("packages/workspace/candidates.ts")).href;
    const childScript = `
      import { readdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const { WorkspaceStore } = await import(${JSON.stringify(storeUrl)});
      const C = await import(${JSON.stringify(candidatesUrl)});
      const s = WorkspaceStore.open(${JSON.stringify(ctx.root)});
      await C.createCandidate(s, ${JSON.stringify(ctx.request)}, {
        afterReadyMetadata: () => {
          const ids = readdirSync(join(${JSON.stringify(ctx.root)}, ".personal-agent", "workspaces"));
          writeFileSync(join(${JSON.stringify(ctx.root)}, "interrupted-id.txt"), ids[0] ?? "", "utf8");
          process.exit(73);
        },
      });
    `;
    const crashRun = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
      env: process.env,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(crashRun.status, 73, crashRun.stderr || crashRun.stdout);
    const interruptedId = readFileSync(join(ctx.root, "interrupted-id.txt"), "utf8").trim();
    assert.ok(interruptedId.length > 0);

    const reopened = WorkspaceStore.open(ctx.root);
    ctx.store = reopened;

    // Both getCandidate and same-operationId createCandidate recover the exact same ready candidateId.
    const recoveredViaGet = await getCandidate(reopened, interruptedId);
    assert.equal(recoveredViaGet.state, "ready");
    assert.equal(recoveredViaGet.candidateId, interruptedId);

    const recoveredViaCreate = await createCandidate(reopened, ctx.request);
    assert.equal(recoveredViaCreate.state, "ready");
    assert.equal(recoveredViaCreate.candidateId, interruptedId);

    // Genuine external tampering of metadata.json is still rejected with IDENTITY_MISMATCH.
    const validMetaBytes = readFileSync(recoveredViaCreate.metadataPath, "utf8");
    writeFileSync(recoveredViaCreate.metadataPath, `${validMetaBytes} `, "utf8");
    await assert.rejects(
      async () => getCandidate(reopened, recoveredViaCreate.candidateId),
      (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
    );
    writeFileSync(recoveredViaCreate.metadataPath, validMetaBytes, "utf8");
    assert.equal((await getCandidate(reopened, recoveredViaCreate.candidateId)).state, "ready");

    // T01-F03: Stale attempt paused at beforeCommit cannot delete or downgrade a newer ready leased candidate.
    const concurrentReq: CandidateRequest = {
      ...ctx.request,
      operationId: "cand-op-reentrant",
    };
    let enteredBeforeCommit!: () => void;
    let releaseBeforeCommit!: () => void;
    const pausedAtHook = new Promise<void>((resolveHook) => {
      enteredBeforeCommit = resolveHook;
    });
    const resumeHook = new Promise<void>((resolveResume) => {
      releaseBeforeCommit = resolveResume;
    });

    const staleAttempt = createCandidate(reopened, concurrentReq, {
      beforeCommit: async () => {
        enteredBeforeCommit();
        await resumeHook;
      },
    });
    await pausedAtHook;

    writeFileSync(join(ctx.root, "src", "main.ts"), "export const version = 42; // newer attempt\n", "utf8");
    const newerCandidate = await createCandidate(reopened, concurrentReq);
    assert.equal(newerCandidate.state, "ready");
    const heldLease = await acquireWriteLease(reopened, {
      candidateId: newerCandidate.candidateId,
      ownerId: "owner-f03",
      operationId: "lease-op-f03",
    });
    assert.equal(heldLease.state, "held");

    releaseBeforeCommit();
    await staleAttempt.catch(() => {});

    const verifiedAfterStale = await getCandidate(reopened, newerCandidate.candidateId);
    assert.equal(verifiedAfterStale.state, "ready");
    assert.equal(existsSync(verifiedAfterStale.sourcePath), true);
    assert.equal(
      readFileSync(join(verifiedAfterStale.sourcePath, "src", "main.ts"), "utf8"),
      "export const version = 42; // newer attempt\n",
    );
    assert.deepEqual(await readWriteLease(reopened), heldLease);
    assert.deepEqual(await releaseWriteLease(reopened, heldLease), { released: true });

    // T01-F01: Verify sqlite_schema and user_version are completely unchanged.
    const schemaAfter = reopened.db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const versionAfter = reopened.db.prepare("PRAGMA user_version").get();
    assert.deepEqual(schemaAfter, schemaBefore);
    assert.deepEqual(versionAfter, versionBefore);
  } finally {
    ctx.cleanup();
  }
});

test("T01-F02-A / T01-F02-B: real child exits at initial candidate_op index and at retry-pending metadata rename recover safely with unique ready candidate, preserved identity/data/schema, and tamper rejection", async () => {
  for (const mode of ["initial-index", "retry-pending"] as const) {
    const ctx = createSyntheticProject({ prefix: `f02-${mode}-` });
    try {
      ctx.store.sendMessage({
        roleId: "impl",
        author: "user",
        body: `message before ${mode}`,
        requestId: `msg-${mode}`,
        attachments: [
          {
            name: "doc.txt",
            mime: "text/plain",
            bytes: new Uint8Array(Buffer.from(`attachment-${mode}`)),
          },
        ],
      });
      const schemaBefore = ctx.store.db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name")
        .all();
      const versionBefore = ctx.store.db.prepare("PRAGMA user_version").get();
      const messagesBefore = ctx.store.listMessages();
      const sourceBefore = readFileSync(join(ctx.root, "src", "main.ts"));

      let expectedId: string | null = null;
      if (mode === "retry-pending") {
        await assert.rejects(
          async () =>
            createCandidate(ctx.store, ctx.request, {
              beforeCommit: () => {
                throw new Error("synthetic interruption before commit");
              },
            }),
          (err: unknown) => (err as { code?: string }).code === "INCOMPLETE",
        );
        const opRow = ctx.store.db
          .prepare("SELECT result FROM requests WHERE key = ?")
          .get(`__pa_internal__:candidate_op:${ctx.request.operationId}`) as { result: string } | undefined;
        assert.ok(opRow);
        expectedId = (JSON.parse(opRow.result) as { candidateId: string }).candidateId;
      }

      ctx.store.close();
      const storeUrl = pathToFileURL(resolve("packages/workspace/project-store.ts")).href;
      const candidatesUrl = pathToFileURL(resolve("packages/workspace/candidates.ts")).href;
      const childScript = `
        import fs from "node:fs";
        import { join, resolve, sep } from "node:path";
        const mode = ${JSON.stringify(mode)};
        const root = ${JSON.stringify(ctx.root)};
        const request = ${JSON.stringify(ctx.request)};
        const marker = join(root, "crash-observed.json");
        if (mode === "retry-pending") {
          const origRename = fs.renameSync.bind(fs);
          fs.renameSync = (from, to) => {
            let meta = null;
            if (resolve(String(to)).startsWith(resolve(root, ".personal-agent", "workspaces") + sep) && String(to).endsWith("metadata.json")) {
              try { meta = JSON.parse(fs.readFileSync(from, "utf8")); } catch {}
            }
            const res = origRename(from, to);
            if (meta && meta.state === "pending" && meta.operationId === request.operationId) {
              fs.writeFileSync(marker, JSON.stringify({ seam: mode, candidateId: meta.candidateId }), "utf8");
              process.exit(73);
            }
            return res;
          };
        }
        const { WorkspaceStore } = await import(${JSON.stringify(storeUrl)});
        const C = await import(${JSON.stringify(candidatesUrl)});
        const s = WorkspaceStore.open(root);
        if (mode === "initial-index") {
          const origPrepare = s.db.prepare.bind(s.db);
          s.db.prepare = (sql) => {
            const stmt = origPrepare(sql);
            if (/^\\s*(INSERT|UPDATE)/i.test(sql)) {
              const origRun = stmt.run.bind(stmt);
              stmt.run = (...args) => {
                const res = origRun(...args);
                if (args.some((v) => v === "__pa_internal__:candidate_op:" + request.operationId)) {
                  const row = origPrepare("SELECT result FROM requests WHERE key = ?")
                    .get("__pa_internal__:candidate_op:" + request.operationId);
                  const parsed = JSON.parse(row.result);
                  fs.writeFileSync(marker, JSON.stringify({ seam: mode, candidateId: parsed.candidateId }), "utf8");
                  process.exit(73);
                }
                return res;
              };
            }
            return stmt;
          };
        }
        await C.createCandidate(s, request);
        process.exit(1);
      `;

      const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
        env: process.env,
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
      });
      assert.equal(child.status, 73, child.stderr || child.stdout);
      const observed = JSON.parse(readFileSync(join(ctx.root, "crash-observed.json"), "utf8")) as {
        seam: string;
        candidateId: string;
      };
      assert.equal(observed.seam, mode);
      assert.ok(observed.candidateId.length > 0);

      const reopened = WorkspaceStore.open(ctx.root);
      ctx.store = reopened;

      const committedOpRow = reopened.db
        .prepare("SELECT result FROM requests WHERE key = ?")
        .get(`__pa_internal__:candidate_op:${ctx.request.operationId}`) as { result: string } | undefined;
      const committedId = committedOpRow
        ? (JSON.parse(committedOpRow.result) as { candidateId: string }).candidateId
        : null;
      if (expectedId) {
        assert.equal(observed.candidateId, expectedId);
      }
      if (committedId) {
        assert.equal(committedId, observed.candidateId);
      }

      const recovered = await createCandidate(reopened, ctx.request);
      assert.equal(recovered.state, "ready");
      if (expectedId || committedId) {
        assert.equal(recovered.candidateId, expectedId ?? committedId);
      }
      assert.equal((await createCandidate(reopened, ctx.request)).candidateId, recovered.candidateId);
      assert.equal((await getCandidate(reopened, recovered.candidateId)).candidateId, recovered.candidateId);
      assert.deepEqual(readFileSync(join(recovered.sourcePath, "src", "main.ts")), sourceBefore);
      assert.deepEqual(readFileSync(join(ctx.root, "src", "main.ts")), sourceBefore);
      assert.deepEqual(reopened.listMessages(), messagesBefore);
      assert.equal(
        Buffer.from(reopened.readAttachment(reopened.listMessages()[0].attachments[0].sha256)).toString("utf8"),
        `attachment-${mode}`,
      );
      assert.deepEqual(
        reopened.db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(),
        schemaBefore,
      );
      assert.deepEqual(reopened.db.prepare("PRAGMA user_version").get(), versionBefore);

      const readyIds = readdirSync(join(ctx.root, ".personal-agent", "workspaces")).flatMap((id) => {
        const metaFile = join(ctx.root, ".personal-agent", "workspaces", id, "metadata.json");
        if (!existsSync(metaFile)) return [];
        const m = JSON.parse(readFileSync(metaFile, "utf8")) as {
          operationId: string;
          state: string;
          candidateId: string;
        };
        return m.operationId === ctx.request.operationId && m.state === "ready" ? [m.candidateId] : [];
      });
      assert.deepEqual(readyIds, [recovered.candidateId]);

      const origMeta = readFileSync(recovered.metadataPath, "utf8");
      writeFileSync(recovered.metadataPath, `${origMeta} `, "utf8");
      await assert.rejects(
        async () => createCandidate(reopened, ctx.request),
        (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
      );
      await assert.rejects(
        async () => getCandidate(reopened, recovered.candidateId),
        (err: unknown) => (err as { code?: string }).code === "IDENTITY_MISMATCH",
      );
    } finally {
      ctx.cleanup();
    }
  }
});
