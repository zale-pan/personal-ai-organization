import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  applyFrozenCandidatePatch,
  MAX_PATCH_FILE_BYTES,
  parseCandidatePatchProposalJson,
} from "../../packages/workspace/candidate-patch.ts";
import { createTempTestDir } from "./test-root.ts";

function sha256(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

function makeTempDir(prefix: string): string {
  return createTempTestDir(prefix);
}

test("parseCandidatePatchProposalJson rejects markdown fences, duplicate keys, NUL bytes, and size limits", () => {
  assert.throws(() => parseCandidatePatchProposalJson("```json\n{}\n```"), /single JSON object/);
  assert.throws(
    () =>
      parseCandidatePatchProposalJson(
        '{"projectId":"p","roundId":"r","candidateId":"c","manifestHash":"h","requestId":"req","files":[{"path":"a.txt","path":"b.txt","operation":"add","baseSha256":null,"content":"x"}]}',
      ),
    /duplicate JSON key/,
  );
  assert.throws(
    () =>
      parseCandidatePatchProposalJson(
        JSON.stringify({
          projectId: "p",
          roundId: "r",
          candidateId: "c",
          manifestHash: "h",
          requestId: "req",
          files: [{ path: "a.txt", operation: "add", baseSha256: null, content: "a\u0000b" }],
        }),
      ),
    /NUL byte/,
  );
  assert.throws(
    () =>
      parseCandidatePatchProposalJson(
        JSON.stringify({
          projectId: "p",
          roundId: "r",
          candidateId: "c",
          manifestHash: "h",
          requestId: "req",
          files: [{ path: "a.txt", operation: "add", baseSha256: null, content: "x".repeat(MAX_PATCH_FILE_BYTES + 1) }],
        }),
      ),
    /exceeds/,
  );
});

test("applyFrozenCandidatePatch rolls back mid-batch commit failure without leaving partial files", async () => {
  const base = makeTempDir("pa-patch-rollback-");
  try {
    const cand = join(base, "candidate");
    mkdirSync(cand, { recursive: true });
    writeFileSync(join(cand, "input.txt"), "before\r\n", "utf8");
    const trusted = {
      projectId: "p1",
      roundId: "r1",
      candidateId: "c1",
      manifestHash: sha256("m1"),
      requestId: "req1",
      candidateRoot: cand,
      paths: [
        { path: "input.txt", operation: "modify", baseSha256: sha256("before\r\n") },
        { path: "notes.txt", operation: "add", baseSha256: null },
      ],
    };
    const proposal = {
      projectId: "p1",
      roundId: "r1",
      candidateId: "c1",
      manifestHash: trusted.manifestHash,
      requestId: "req1",
      files: [
        { path: "input.txt", operation: "modify" as const, baseSha256: sha256("before\r\n"), content: "after\n" },
        { path: "notes.txt", operation: "add" as const, baseSha256: null, content: "new\n" },
      ],
    };

    let seenFirst = false;
    await assert.rejects(
      () =>
        applyFrozenCandidatePatch(trusted, proposal, {
          onStage: (stage) => {
            if (stage === "after_file_commit" && !seenFirst) {
              seenFirst = true;
              throw new Error("simulated crash after first file");
            }
          },
        }),
      /simulated crash/,
    );
    assert.equal(readFileSync(join(cand, "input.txt"), "utf8"), "before\r\n");
    assert.equal(existsSync(join(cand, "notes.txt")), false);

    // Clean retry succeeds atomically
    const res = await applyFrozenCandidatePatch(trusted, proposal);
    assert.equal(res.files.length, 2);
    assert.equal(readFileSync(join(cand, "input.txt"), "utf8"), "after\n");
    assert.equal(readFileSync(join(cand, "notes.txt"), "utf8"), "new\n");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("DSH-F04: recovers mid-batch process crash atomically on re-entry and rejects mismatched replay", async () => {
  const base = makeTempDir("pa-patch-crash-");
  try {
    const cand = join(base, "candidate");
    mkdirSync(cand, { recursive: true });
    writeFileSync(join(cand, "one.txt"), "v1\n", "utf8");
    const oneSha = sha256(readFileSync(join(cand, "one.txt")));

    const trusted = {
      projectId: "proj-crash",
      roundId: "round-crash",
      candidateId: "cand-crash",
      manifestHash: "manifest-crash",
      requestId: "req-crash-1",
      candidateRoot: cand,
      paths: [
        { path: "one.txt", operation: "modify", baseSha256: oneSha },
        { path: "two.txt", operation: "add", baseSha256: null },
      ],
    };
    const proposal = {
      projectId: "proj-crash",
      roundId: "round-crash",
      candidateId: "cand-crash",
      manifestHash: "manifest-crash",
      requestId: "req-crash-1",
      files: [
        { path: "one.txt", operation: "modify" as const, baseSha256: oneSha, content: "v2\n" },
        { path: "two.txt", operation: "add" as const, baseSha256: null, content: "two\n" },
      ],
    };

    const childScript = `
      import { applyFrozenCandidatePatch } from ${JSON.stringify(pathToFileURL(resolve("packages/workspace/candidate-patch.ts")).href)};
      await applyFrozenCandidatePatch(${JSON.stringify(trusted)}, ${JSON.stringify(proposal)}, {
        onStage: async (stage) => { if (stage === "after_file_commit") process.exit(77); },
      });
      process.exit(90);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], { encoding: "utf8" });
    assert.equal(child.status, 77, `expected crash exit 77, got ${child.status}: ${child.stderr}`);
    assert.equal(readFileSync(join(cand, "one.txt"), "utf8"), "v2\n");
    assert.equal(existsSync(join(cand, "two.txt")), false);

    // Re-entry with identical requestId + proposal recovers and completes batch atomically
    const recovered = await applyFrozenCandidatePatch(trusted, proposal);
    assert.equal(recovered.files.length, 2);
    assert.equal(readFileSync(join(cand, "one.txt"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(cand, "two.txt"), "utf8"), "two\n");
    assert.deepEqual(readdirSync(cand).sort(), ["one.txt", "two.txt"]);

    // Replay with same requestId but different content must be rejected
    const tampered = {
      ...proposal,
      files: [
        { path: "one.txt", operation: "modify" as const, baseSha256: oneSha, content: "tampered\n" },
        { path: "two.txt", operation: "add" as const, baseSha256: null, content: "two\n" },
      ],
    };
    await assert.rejects(() => applyFrozenCandidatePatch(trusted, tampered), /replay rejected/i);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("DSH-F04 round-003: crash recovery rejects occupied add target without overwriting or deleting occupier", async () => {
  const base = makeTempDir("pa-patch-conflict-");
  try {
    const cand = join(base, "candidate");
    mkdirSync(cand, { recursive: true });
    writeFileSync(join(cand, "one.txt"), "v1\n", "utf8");
    const oneSha = sha256(readFileSync(join(cand, "one.txt")));

    const trusted = {
      projectId: "proj-conf",
      roundId: "round-conf",
      candidateId: "cand-conf",
      manifestHash: "manifest-conf",
      requestId: "req-conf-1",
      candidateRoot: cand,
      paths: [
        { path: "one.txt", operation: "modify", baseSha256: oneSha },
        { path: "two.txt", operation: "add", baseSha256: null },
      ],
    };
    const proposal = {
      projectId: "proj-conf",
      roundId: "round-conf",
      candidateId: "cand-conf",
      manifestHash: "manifest-conf",
      requestId: "req-conf-1",
      files: [
        { path: "one.txt", operation: "modify" as const, baseSha256: oneSha, content: "v2\n" },
        { path: "two.txt", operation: "add" as const, baseSha256: null, content: "two\n" },
      ],
    };

    const childScript = `
      import { applyFrozenCandidatePatch } from ${JSON.stringify(pathToFileURL(resolve("packages/workspace/candidate-patch.ts")).href)};
      await applyFrozenCandidatePatch(${JSON.stringify(trusted)}, ${JSON.stringify(proposal)}, {
        onStage: async (stage) => { if (stage === "after_file_commit") process.exit(77); },
      });
      process.exit(90);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], { encoding: "utf8" });
    assert.equal(child.status, 77);
    assert.equal(readFileSync(join(cand, "one.txt"), "utf8"), "v2\n");
    assert.equal(existsSync(join(cand, "two.txt")), false);

    // Independent process occupies pending add path
    writeFileSync(join(cand, "two.txt"), "occupied-by-other\n", "utf8");

    await assert.rejects(() => applyFrozenCandidatePatch(trusted, proposal), /conflict/i);
    assert.equal(readFileSync(join(cand, "one.txt"), "utf8"), "v1\n");
    assert.equal(readFileSync(join(cand, "two.txt"), "utf8"), "occupied-by-other\n");
    assert.deepEqual(readdirSync(cand).sort(), ["one.txt", "two.txt"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("candidate JS preflight checks the whole proposal without executing its contents", async () => {
  const candidateRoot = makeTempDir("pa-proposal-syntax-");
  try {
    const identity = { projectId: "p", roundId: "r", candidateId: "c", manifestHash: "h", requestId: "js" };
    const paths = ["app.js", "main.mjs", "test.cjs"].map(path => ({ path, operation: "add" as const, baseSha256: null }));
    const context = { ...identity, candidateRoot, paths };
    const files = paths.map((rule, i) => ({ ...rule, content:
      ["export const answer = 42", "throw new Error('must not execute')", "const = ;"][i] }));
    await assert.rejects(applyFrozenCandidatePatch(context, { ...identity, files }), /test.cjs.*语法检查/);
    assert.deepEqual(readdirSync(candidateRoot), []);
    files[2].content = "module.exports = 1";
    assert.equal((await applyFrozenCandidatePatch(context, { ...identity, files })).files.length, 3);
  } finally {
    rmSync(candidateRoot, { recursive: true, force: true });
  }
});
