import assert from "node:assert/strict";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "../../apps/local-server/http.ts";
import { buildCandidateDiffPreview } from "../../packages/workspace/candidate-diff.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

function setupNonGitWorkspace(prefix: string) {
  const root = createTempTestDir(prefix);
  const store = WorkspaceStore.initialize(root, "Candidate Diff Test", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
  ]);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "src", "keep.ts"),
    ["line 1", "line 2", "line 3", "line 4", "line 5", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, "src", "remove-me.txt"),
    ["old line A", "old line B", ""].join("\n"),
    "utf8",
  );
  const task = store.createDraftTask("Diff Preview Task", "task-diff-1");
  const round = store.createDraftRound(task.id, "round-diff-1", "round-diff-1");

  return {
    root,
    store,
    task,
    round,
    cleanup: () => {
      try {
        store.close();
      } catch {
        /* already closed */
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      } catch {
        /* ignore Windows lock */
      }
    },
  };
}

test("buildCandidateDiffPreview produces accurate unified diff hunks for added, modified, and deleted text files in a non-Git workspace", async () => {
  const ctx = setupNonGitWorkspace("pa-cand-diff-text-");
  try {
    const candidate = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      operationId: "diff-op-text",
      inputs: ["src"],
      exclusions: [],
    });

    // Empty diff initially
    const initial = await buildCandidateDiffPreview(ctx.store, candidate.candidateId);
    assert.equal(initial.candidateId, candidate.candidateId);
    assert.deepEqual(initial.summary, { added: 0, modified: 0, deleted: 0 });
    assert.equal(initial.truncated, false);
    assert.deepEqual(initial.files, []);

    // Add, modify, delete in candidate workspace
    writeFileSync(join(candidate.sourcePath, "src", "added.ts"), "export const added = true;\nexport const n = 42;\n", "utf8");
    writeFileSync(
      join(candidate.sourcePath, "src", "keep.ts"),
      ["line 1", "line 2", "line 3 updated", "line 4", "line 5", "line 6", ""].join("\n"),
      "utf8",
    );
    unlinkSync(join(candidate.sourcePath, "src", "remove-me.txt"));

    const preview = await buildCandidateDiffPreview(ctx.store, candidate.candidateId);
    assert.equal(preview.candidateId, candidate.candidateId);
    assert.deepEqual(preview.summary, { added: 1, modified: 1, deleted: 1 });
    assert.equal(preview.truncated, false);
    assert.equal(preview.files.length, 3);

    const addedFile = preview.files.find((f) => f.path === "src/added.ts");
    assert.ok(addedFile);
    assert.equal(addedFile.status, "added");
    assert.equal(addedFile.binary, false);
    assert.equal(addedFile.truncated, false);
    assert.match(addedFile.diff, /^--- \/dev\/null\n\+\+\+ b\/src\/added\.ts\n@@ -0,0 \+1,2 @@/);
    assert.ok(addedFile.diff.includes("+export const added = true;"));
    assert.ok(addedFile.diff.includes("+export const n = 42;"));

    const modifiedFile = preview.files.find((f) => f.path === "src/keep.ts");
    assert.ok(modifiedFile);
    assert.equal(modifiedFile.status, "modified");
    assert.equal(modifiedFile.binary, false);
    assert.match(modifiedFile.diff, /^--- a\/src\/keep\.ts\n\+\+\+ b\/src\/keep\.ts\n@@ -1,5 \+1,6 @@/);
    assert.ok(modifiedFile.diff.includes("-line 3"));
    assert.ok(modifiedFile.diff.includes("+line 3 updated"));
    assert.ok(modifiedFile.diff.includes("+line 6"));

    const deletedFile = preview.files.find((f) => f.path === "src/remove-me.txt");
    assert.ok(deletedFile);
    assert.equal(deletedFile.status, "deleted");
    assert.equal(deletedFile.binary, false);
    assert.match(deletedFile.diff, /^--- a\/src\/remove-me\.txt\n\+\+\+ \/dev\/null\n@@ -1,2 \+0,0 @@/);
    assert.ok(deletedFile.diff.includes("-old line A"));
    assert.ok(deletedFile.diff.includes("-old line B"));
  } finally {
    ctx.cleanup();
  }
});

test("buildCandidateDiffPreview safely marks binary files without dumping raw binary bytes and enforces size caps", async () => {
  const ctx = setupNonGitWorkspace("pa-cand-diff-bin-");
  try {
    const candidate = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      operationId: "diff-op-bin",
      inputs: ["src"],
      exclusions: [],
    });

    // Write a binary file with NUL bytes and PNG-like header
    const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    writeFileSync(join(candidate.sourcePath, "src", "image.png"), binaryPayload);

    // Also write a large text file to exercise truncation caps
    const manyLines = Array.from({ length: 120 }, (_, i) => `const item_${i} = "${"x".repeat(40)}";`).join("\n") + "\n";
    writeFileSync(join(candidate.sourcePath, "src", "large.ts"), manyLines, "utf8");

    const preview = await buildCandidateDiffPreview(ctx.store, candidate.candidateId, {
      maxFileLines: 20,
      maxFileBytes: 1024,
      maxTotalBytes: 2048,
    });

    assert.deepEqual(preview.summary, { added: 2, modified: 0, deleted: 0 });
    assert.equal(preview.truncated, true);

    const binFile = preview.files.find((f) => f.path === "src/image.png");
    assert.ok(binFile);
    assert.equal(binFile.status, "added");
    assert.equal(binFile.binary, true);
    assert.equal(binFile.diff, "");
    assert.ok(!binFile.diff.includes("IHDR"));

    const largeFile = preview.files.find((f) => f.path === "src/large.ts");
    assert.ok(largeFile);
    assert.equal(largeFile.binary, false);
    assert.equal(largeFile.truncated, true);
    assert.ok(largeFile.diff.includes("... (diff truncated)"));
    assert.ok(Buffer.byteLength(largeFile.diff, "utf8") <= 1024);
  } finally {
    ctx.cleanup();
  }
});

test("GET /api/candidates/:id/diff enforces x-pa-token, returns 404 for unknown candidate, and returns 200 with diff preview for a real candidate", async () => {
  const ctx = setupNonGitWorkspace("pa-cand-diff-http-");
  const server = await startServer({ store: ctx.store }, { token: "tok-diff-secret" });
  try {
    const candidate = await createCandidate(ctx.store, {
      projectId: ctx.store.projectId,
      taskId: ctx.task.id,
      roundId: ctx.round.id,
      operationId: "diff-op-http",
      inputs: ["src"],
      exclusions: [],
    });

    writeFileSync(join(candidate.sourcePath, "src", "keep.ts"), "line 1\nline 2 changed\nline 3\nline 4\nline 5\n", "utf8");

    // 1. Missing token -> 401
    const noTokenRes = await fetch(`${server.url}/api/candidates/${candidate.candidateId}/diff`);
    assert.equal(noTokenRes.status, 401);

    // 2. Wrong token -> 401
    const badTokenRes = await fetch(`${server.url}/api/candidates/${candidate.candidateId}/diff`, {
      headers: { "x-pa-token": "wrong-token" },
    });
    assert.equal(badTokenRes.status, 401);

    // 3. Foreign origin -> 403
    const foreignOriginRes = await fetch(`${server.url}/api/candidates/${candidate.candidateId}/diff`, {
      headers: { "x-pa-token": "tok-diff-secret", origin: "http://evil.example" },
    });
    assert.equal(foreignOriginRes.status, 403);

    // 4. Unknown candidate -> 404
    const missingRes = await fetch(`${server.url}/api/candidates/nonexistent-candidate-id/diff`, {
      headers: { "x-pa-token": "tok-diff-secret" },
    });
    assert.equal(missingRes.status, 404);
    const missingBody = (await missingRes.json()) as { code?: string };
    assert.equal(missingBody.code, "NOT_FOUND");

    // 5. Real candidate -> 200 with structured diff preview
    const okRes = await fetch(`${server.url}/api/candidates/${candidate.candidateId}/diff`, {
      headers: { "x-pa-token": "tok-diff-secret" },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      candidateId: string;
      summary: { added: number; modified: number; deleted: number };
      truncated: boolean;
      files: Array<{ path: string; status: string; binary: boolean; truncated: boolean; diff: string }>;
      sourceChanges: Array<{ path: string; operation: string }>;
      candidateChanges: Array<{ path: string; operation: string }>;
    };
    assert.equal(body.candidateId, candidate.candidateId);
    assert.deepEqual(body.summary, { added: 0, modified: 1, deleted: 0 });
    assert.equal(body.truncated, false);
    assert.equal(body.files.length, 1);
    assert.equal(body.files[0].path, "src/keep.ts");
    assert.equal(body.files[0].status, "modified");
    assert.equal(body.files[0].binary, false);
    assert.ok(body.files[0].diff.includes("-line 2"));
    assert.ok(body.files[0].diff.includes("+line 2 changed"));
    assert.deepEqual(body.sourceChanges, []);
    assert.deepEqual(body.candidateChanges, [{ path: "src/keep.ts", operation: "modify" }]);
  } finally {
    await server.close();
    ctx.cleanup();
  }
});
