import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { attachText, postMessage, visibleMessages } from "../../packages/memory/messages.ts";
import { draftRound, draftTask, listDrafts } from "../../packages/collaboration/drafts.ts";
import { buildProjection } from "../../packages/graph/projection.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

function root(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  return mkdtempSync(join(resolve(configured), "messages-"));
}

test("messages persist attachments and filter by role", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Messages", [
      { id: "impl", name: "Implementation", kind: "implementation" },
      { id: "review", name: "Review", kind: "review" },
    ]);
    const message = postMessage(store, {
      roleId: "impl", author: "user", body: "hello", audience: ["review"],
      attachments: [attachText("note.txt", "evidence")], requestId: "request-1",
    });
    assert.equal(message.attachments[0].sha256.length, 64);
    assert.throws(() => postMessage(store, {
      roleId: "impl", author: "different", body: "hello", audience: ["review"],
      attachments: [attachText("note.txt", "evidence")], requestId: "request-1",
    }), /different content/);
    assert.throws(() => postMessage(store, {
      roleId: "impl", author: "user", body: "hello", audience: ["review"],
      attachments: [{ name: "note.txt", mime: "application/json", bytes: new TextEncoder().encode("evidence") }],
      requestId: "request-1",
    }), /different content/);
    assert.equal(postMessage(store, {
      roleId: "impl", author: "user", body: "hello", audience: ["review"],
      attachments: [attachText("note.txt", "evidence")], requestId: "request-1",
    }).id, message.id);
    assert.equal(visibleMessages(store, "review").length, 1);
    assert.equal(visibleMessages(store, "impl").length, 0);
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* disposable scratch */ }
  }
});

test("audience uses complete role ids and task requests are idempotent", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Isolation", [
      { id: "review", name: "Review", kind: "review" },
      { id: "review-private", name: "Review private", kind: "review" },
    ]);
    postMessage(store, {
      roleId: "review", author: "user", body: "private", audience: ["review-private"],
    });
    assert.equal(visibleMessages(store, "review").length, 0);
    assert.equal(visibleMessages(store, "review-private").length, 1);
    const first = draftTask(store, "Idempotent", "task-request");
    const second = draftTask(store, "Idempotent", "task-request");
    assert.equal(first.id, second.id);
    assert.throws(() => draftTask(store, "Different", "task-request"), /different content/);
    assert.equal(store.listTasks().length, 1);
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("draft tasks and rounds are synthetic and project consistently", () => {
  const path = root();
  try {
    const store = WorkspaceStore.initialize(path, "Drafts");
    const task = draftTask(store, "Draft task");
    const round = draftRound(store, task.id, "Draft round");
    assert.equal(task.synthetic, true);
    assert.equal(round.state, "draft");
    const drafts = listDrafts(store);
    assert.equal(drafts.tasks.length, 1);
    assert.equal(drafts.rounds.length, 1);
    const graph = buildProjection(store);
    assert.equal(graph.nodes.length, 2);
    assert.deepEqual(graph.edges, [{ from: task.id, to: round.id, kind: "contains" }]);
    assert.equal(graph.nodes.every((node) => node.synthetic), true);
    store.close();
  } finally {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* disposable scratch */ }
  }
});


