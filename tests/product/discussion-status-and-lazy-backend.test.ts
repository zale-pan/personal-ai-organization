import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discussionStateLabel, formatDiscussionError, manualQueueBlocker } from "../../apps/web/src/discussion-status.ts";
import type { State } from "../../apps/web/src/types.ts";
import { configureHostBackends, type WorkspaceHost } from "../../apps/local-server/http.ts";
import {
  isAutoDiscoveryEnabled,
  syncHostBackendsToRuntime,
} from "../../apps/local-server/routes/backends.ts";
import type { CodexBackend } from "../../packages/execution/codex-backend.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

test("discussionStateLabel returns clean Chinese labels without raw English states", () => {
  assert.equal(discussionStateLabel("failed"), "失败");
  assert.equal(discussionStateLabel("blocked"), "已暂停");
  assert.equal(discussionStateLabel("paused"), "已暂停");
  assert.equal(discussionStateLabel("unknown"), "已中断");
  assert.equal(discussionStateLabel("running"), "进行中");
  assert.equal(discussionStateLabel("prepared"), "待开始");
  assert.equal(discussionStateLabel("completed"), "已完成");
  assert.equal(discussionStateLabel("cancelled"), "已取消");
  assert.equal(discussionStateLabel("unexpected_raw_state"), "已中断");
});

test("formatDiscussionError produces human-readable Chinese messages and strips UUIDs", () => {
  assert.equal(
    formatDiscussionError("unacknowledged unknown queue job 'private-id' blocks execution"),
    "请先核对上次中断的任务",
  );
  assert.equal(
    formatDiscussionError("unrelated job at queue head blocked collaboration step"),
    "请先处理排在前面的任务，再重试",
  );
  assert.equal(
    formatDiscussionError("queue job '123e4567-e89b-12d3-a456-426614174000' is currently running"),
    "当前有其他任务正在执行，请稍候片刻后重试",
  );
  assert.equal(
    formatDiscussionError("codex backend is not configured"),
    "Codex 尚未就绪，请在「设置 → 成员与模型」中点击探测",
  );
  assert.equal(
    formatDiscussionError("agy backend is not configured"),
    "Antigravity (AGY) 尚未就绪，请在「设置 → 成员与模型」中点击探测",
  );
  const stripped = formatDiscussionError("step 123e4567-e89b-12d3-a456-426614174000 failed unexpectedly");
  assert.equal(stripped.includes("123e4567-e89b-12d3-a456-426614174000"), false);
  assert.equal(stripped, "step failed unexpectedly");
});

test("manual queue assistance is scoped to the writable owner and an actual blocker", () => {
  const state = {
    bound: true, workspace: { projectId: "p" }, workspaceBinding: { projectId: "p", workspaceMode: "read-write" },
    queue: [
      { id: "waiting", projectId: "p", state: "queued", sequence: 2, backend: "openai-api", agentRequestId: "req" },
      { id: "first", projectId: "p", state: "queued", sequence: 1, backend: "local-diagnostic", agentRequestId: null },
    ],
  } as unknown as State;
  assert.equal(manualQueueBlocker(state, "owner")?.id, "first");
  assert.equal(manualQueueBlocker(state, "member"), undefined);
  assert.equal(manualQueueBlocker({ ...state, workspaceMode: "restored-read-only" }, "owner"), undefined);
  assert.equal(manualQueueBlocker({ ...state, workspaceBinding: null }, "owner"), undefined);
  const [waiting, first] = state.queue!;
  assert.equal(manualQueueBlocker({ ...state, queue: [first] }, "owner"), undefined);
  assert.equal(manualQueueBlocker({ ...state, queue: [waiting, { ...first, projectId: "other" }] }, "owner"), undefined);
  assert.equal(manualQueueBlocker({ ...state, queue: [waiting, { ...first, state: "running" }] }, "owner"), undefined);
  assert.equal(manualQueueBlocker({ ...state, queue: [waiting, { ...first, agentRequestId: "req2" }] }, "owner"), undefined);
});

test("syncHostBackendsToRuntime attaches lazily initialized codex backend to orchestrator and developmentLoop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-lazy-sync-"));
  const store = WorkspaceStore.initialize(dir, "lazy-sync-test", []);
  try {
    const host: WorkspaceHost = { store, codexConfig: null, autoDiscoverEnabled: false };
    configureHostBackends(host);
    assert.ok(host.orchestrator);
    assert.ok(host.developmentLoop);
    assert.equal(host.orchestrator.codexBackend, null);
    assert.equal(host.developmentLoop.codexBackend, null);

    const fakeCodex = {
      id: "codex-app-server",
      version: "1.0.0",
      getStatus: () => ({ status: "ready", checkedAt: new Date().toISOString() }),
    } as unknown as CodexBackend;
    host.codex = fakeCodex;
    syncHostBackendsToRuntime(host);

    assert.equal(host.orchestrator.codexBackend, fakeCodex);
    assert.equal(host.developmentLoop.codexBackend, fakeCodex);
  } finally {
    await hostCleanup(store, dir);
  }
});

test("isAutoDiscoveryEnabled respects PA_DISABLE_AUTO_DISCOVERY and host flag", () => {
  const prevDisable = process.env.PA_DISABLE_AUTO_DISCOVERY;
  const prevEnable = process.env.PA_AUTO_DISCOVER_BACKENDS;
  try {
    delete process.env.PA_DISABLE_AUTO_DISCOVERY;
    delete process.env.PA_AUTO_DISCOVER_BACKENDS;
    assert.equal(isAutoDiscoveryEnabled({ store: null, autoDiscoverEnabled: false }), false);
    assert.equal(isAutoDiscoveryEnabled({ store: null, autoDiscoverEnabled: true }), true);

    process.env.PA_DISABLE_AUTO_DISCOVERY = "1";
    assert.equal(isAutoDiscoveryEnabled({ store: null, autoDiscoverEnabled: true }), false);
  } finally {
    if (prevDisable === undefined) delete process.env.PA_DISABLE_AUTO_DISCOVERY;
    else process.env.PA_DISABLE_AUTO_DISCOVERY = prevDisable;
    if (prevEnable === undefined) delete process.env.PA_AUTO_DISCOVER_BACKENDS;
    else process.env.PA_AUTO_DISCOVER_BACKENDS = prevEnable;
  }
});

async function hostCleanup(store: WorkspaceStore, dir: string): Promise<void> {
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
