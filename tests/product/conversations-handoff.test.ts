import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import {
  DEFAULT_CONVERSATION_ID,
  WorkspaceStore,
  type ConversationHandoffRecord,
  type ConversationRecord,
  type Message,
} from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

function root(): string {
  return createTempTestDir("conversations-");
}

function cleanup(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* disposable scratch */
  }
}

test("conversations CRUD, fallback on deleting last conversation, and title validation", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "ConvCRUD", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, { token: "conv-token" });
  const headers = {
    "content-type": "application/json",
    "x-pa-token": "conv-token",
    origin: server.url,
  };

  try {
    // Default conversation exists automatically on initialize/open
    const listRes0 = await fetch(`${server.url}/api/conversations`, {
      headers: { "x-pa-token": "conv-token" },
    });
    assert.equal(listRes0.status, 200);
    const list0 = (await listRes0.json()) as { conversations: ConversationRecord[] };
    assert.equal(list0.conversations.length, 1);
    assert.equal(list0.conversations[0].id, DEFAULT_CONVERSATION_ID);
    assert.equal(list0.conversations[0].title, "默认对话");
    assert.equal(list0.conversations[0].mode, "plan");

    // Create a new conversation
    const createRes = await fetch(`${server.url}/api/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "架构讨论", mode: "plan" }),
    });
    assert.equal(createRes.status, 201);
    const created = ((await createRes.json()) as { conversation: ConversationRecord }).conversation;
    assert.equal(created.title, "架构讨论");
    assert.equal(created.mode, "plan");
    assert.equal(created.messageCount, 0);

    // Rename validation: empty title and >120 chars rejected
    const emptyRename = await fetch(`${server.url}/api/conversations/${created.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "   " }),
    });
    assert.equal(emptyRename.status, 400);

    const longRename = await fetch(`${server.url}/api/conversations/${created.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "x".repeat(121) }),
    });
    assert.equal(longRename.status, 400);

    // Valid rename
    const renameRes = await fetch(`${server.url}/api/conversations/${created.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ title: "  核心架构讨论  " }),
    });
    assert.equal(renameRes.status, 200);
    const renamed = ((await renameRes.json()) as { conversation: ConversationRecord }).conversation;
    assert.equal(renamed.title, "核心架构讨论");

    // Delete the created conversation -> fallback is default
    const delRes1 = await fetch(`${server.url}/api/conversations/${created.id}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delRes1.status, 200);
    const del1 = (await delRes1.json()) as {
      deleted: boolean;
      conversationId: string;
      fallbackConversationId: string;
    };
    assert.equal(del1.deleted, true);
    assert.equal(del1.conversationId, created.id);
    assert.equal(del1.fallbackConversationId, DEFAULT_CONVERSATION_ID);

    // Delete the last remaining conversation ("default") -> creates a fresh fallback "新对话"
    const delRes2 = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delRes2.status, 200);
    const del2 = (await delRes2.json()) as {
      deleted: boolean;
      conversationId: string;
      fallbackConversationId: string;
    };
    assert.equal(del2.deleted, true);
    assert.notEqual(del2.fallbackConversationId, DEFAULT_CONVERSATION_ID);

    const listResFinal = await fetch(`${server.url}/api/conversations`, {
      headers: { "x-pa-token": "conv-token" },
    });
    const listFinal = (await listResFinal.json()) as { conversations: ConversationRecord[] };
    assert.equal(listFinal.conversations.length, 1);
    assert.equal(listFinal.conversations[0].id, del2.fallbackConversationId);
    assert.equal(listFinal.conversations[0].title, "新对话");
  } finally {
    await server.close();
    store.close();
    cleanup(path);
  }
});

// Wait for the server to admit the write, not just for the client to flush
// bytes. A workspace switch must be rejected while the body is outstanding.
async function writeDuringSwitch(
  url: string, headers: Record<string, string>, method: string, data: object, target: string,
) {
  const body = JSON.stringify(data);
  const pending = request(url, {
    method, headers: { ...headers, expect: "100-continue", "content-length": Buffer.byteLength(body) },
  });
  try {
    const ready = once(pending, "continue");
    pending.flushHeaders();
    await ready;
    const blocked = await fetch(headers.origin + "/api/workspace", {
      method: "POST", headers, body: JSON.stringify({ path: target }),
    });
    const done = once(pending, "response");
    pending.end(body);
    const [reply] = await done as [IncomingMessage];
    let raw = "";
    reply.setEncoding("utf8");
    for await (const chunk of reply) raw += chunk;
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, "RESOURCE_BUSY");
    assert.equal(reply.statusCode, method === "POST" ? 201 : 200, raw);
  } finally { pending.destroy(); }
}

test("conversation PATCH and DELETE exclude switches and reject stale bindings for the same default ID", async () => {
  const base = root();
  const host: WorkspaceHost = { store: null, autoDiscoverEnabled: false };
  const server = await startServer(host, { token: "conv-changing" });
  const headers = { "content-type": "application/json", "x-pa-token": "conv-changing", origin: server.url };
  const url = server.url + "/api/conversations/default";
  const bind = async (dir: string) => {
    const response = await fetch(server.url + "/api/workspace", {
      method: "POST", headers, body: JSON.stringify({ path: join(base, dir) }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).workspaceBinding;
  };
  try {
    for (const method of ["PATCH", "DELETE"]) {
      const original = await bind("A");
      const writer = await bind("B");
      // Even a legacy request without a binding can change only B's default.
      await writeDuringSwitch(url, headers, method, { title: "only B", mode: "build" }, join(base, "A"));
      const written = host.store!.getConversation("default");
      if (method === "PATCH") {
        assert.equal(written?.title, "only B");
        assert.equal(written?.mode, "build");
      } else assert.equal(written, null);
      const current = await bind("A");
      assert.equal(current.projectId, original.projectId);
      assert.notEqual(current.instanceId, original.instanceId);
      for (const workspaceBinding of [writer, original, { ...current, root: base }, null]) {
        const stale = await fetch(url, {
          method, headers, body: JSON.stringify({ title: "wrong project", mode: "build", workspaceBinding }),
        });
        assert.equal(stale.status, 409);
        assert.equal((await stale.json()).code, "WORKSPACE_CHANGED");
      }
      assert.equal(host.store!.getConversation("default")?.title, "默认对话");
      assert.equal(host.store!.getConversation("default")?.mode, "plan");
      await bind("B");
      assert.deepEqual(host.store!.getConversation("default"), written);
    }
    const workspaceBinding = await bind("A");
    const edited = await fetch(url, { method: "PATCH", headers, body: JSON.stringify({ workspaceBinding, mode: "build", title: "修改" }) });
    assert.equal(edited.status, 200);
    assert.equal(host.store!.getConversation("default")?.mode, "build");
    const deleted = await fetch(url, { method: "DELETE", headers, body: JSON.stringify({ workspaceBinding }) });
    assert.equal(deleted.status, 200);
    assert.equal(host.store!.getConversation("default"), null);
  } finally {
    await server.close();
    host.store?.close();
    cleanup(base);
  }
});

test("delayed conversation creation cannot cross projects or reuse a binding after reopening the same path", async () => {
  const base = root();
  const host: WorkspaceHost = { store: null, autoDiscoverEnabled: false };
  const server = await startServer(host, { token: "conv-binding" });
  const headers = { "content-type": "application/json", "x-pa-token": "conv-binding", origin: server.url };
  const post = (route: string, data: object) => fetch(server.url + route, {
    method: "POST", headers, body: JSON.stringify(data),
  });
  const bind = async (dir: string) => {
    const response = await post("/api/workspace", { path: join(base, dir) });
    assert.equal(response.status, 201);
    return (await response.json()).workspaceBinding;
  };
  const titles = () => host.store!.listConversations().map(c => c.title).sort();
  try {
    const original = await bind("A");
    const payload = { title: "delayed", workspaceBinding: original };
    await writeDuringSwitch(server.url + "/api/conversations", headers, "POST", payload, join(base, "B"));
    assert.deepEqual(titles(), ["delayed", "默认对话"]);
    await bind("B");
    const replay = await post("/api/conversations", payload);
    assert.equal(replay.status, 409);
    assert.equal((await replay.json()).code, "WORKSPACE_CHANGED");
    assert.deepEqual(titles(), ["默认对话"]);
    const current = await bind("A");
    assert.equal(current.projectId, original.projectId);
    assert.notEqual(current.instanceId, original.instanceId);
    for (const workspaceBinding of [original, { ...current, epoch: original.epoch }, null]) {
      const stale = await post("/api/conversations", { title: "stale", workspaceBinding });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).code, "WORKSPACE_CHANGED");
    }
    assert.deepEqual(titles(), ["delayed", "默认对话"]);
    assert.equal((await post("/api/conversations", { title: "current", workspaceBinding: current })).status, 201);
    assert.equal((await post("/api/conversations", { title: "legacy" })).status, 201);
    assert.deepEqual(titles(), ["current", "delayed", "legacy", "默认对话"]);
    await bind("B");
    assert.deepEqual(titles(), ["默认对话"]);
  } finally {
    await server.close();
    host.store?.close();
    cleanup(base);
  }
});

test("auto-titles use the first sentence and only leading mentions selected in the composer", () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "Titles", [
    { id: "impl", name: "知行", kind: "implementation" },
    { id: "audit1", name: "审阅", kind: "review" },
    { id: "audit2", name: "审阅", kind: "review" },
  ]);
  try {
    const title = (body: string, mentions: string[] = [], original = "新对话") => {
      const { id } = store.createConversation({ title: original });
      store.sendMessage({ author: "user", body, mentions, conversationId: id });
      return store.getConversation(id)?.title;
    };
    const request = "@知行 给阅读列表增加未读计数。只改 labels.cjs";
    assert.equal(title(request, ["impl"]), "给阅读列表增加未读计数");
    assert.equal(title(request), "@知行 给阅读列表增加未读计数");
    assert.equal(title("@知行同学 请联系 @知行。", ["impl"]), "@知行同学 请联系 @知行");
    assert.equal(title("@知行 @审阅#audit1：\n改 labels.cjs！然后检查", ["audit1", "impl"]), "改 labels.cjs");
    assert.equal(title("@审阅 读一下", ["audit1"]), "@审阅 读一下");
    assert.equal(title("@知行 .env 有问题吗？再看日志", ["impl"]), ".env 有问题吗");
    assert.equal(title("Fix labels.cjs in v1.0. Then test."), "Fix labels.cjs in v1.0");
    assert.equal(title("检查应用侧栏交互和消息的恢复能力与 labels.cjs 文件"), "检查应用侧栏交互和消息的恢复能力与…");
    assert.equal(title("测".repeat(26) + "👩‍💻测试"), "测".repeat(26) + "👩‍💻…");
    assert.equal(title(request, ["impl"], "我的标题。保留 @知行"), "我的标题。保留 @知行");
  } finally {
    store.close();
    cleanup(path);
  }
});

test("auto-titles from private mentions and legacy first lines stay hidden after renaming and transfer", () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "Private titles", [
    { id: "impl", name: "知 行", kind: "implementation" },
    { id: "review", name: "审核", kind: "review" },
  ]);
  try {
    const secret = "私密内容不应进入新的公开会话流转记录和标题";
    const body = "@知 行 " + secret + "。只改 labels.cjs";
    const send = (conversationId: string) => store.sendMessage({
      author: "owner", body, audience: ["impl"], mentions: ["impl"], conversationId,
    });
    send("default");
    assert.equal(store.getConversation("default")?.title, secret);
    const legacy = store.createConversation({ title: "新对话" });
    send(legacy.id);
    store.db.prepare("UPDATE conversations SET title=? WHERE id=?").run(body.slice(0, 28), legacy.id);
    const publicMessage = store.sendMessage({ author: "owner", conversationId: "default", body: "公开摘要" });
    const blank = store.createConversation({ title: "新对话" });
    store.handoffConversation({ fromConversationId: "default", toConversationId: blank.id,
      content: publicMessage.body, sourceMessageIds: [publicMessage.id] });
    store.db.prepare("UPDATE roles SET name=? WHERE id=?").run("新名字", "impl");
    assert.doesNotMatch(JSON.stringify(store.listConversations("review")), /私密内容/);
    assert.match(JSON.stringify(store.listConversations("impl")), /私密内容/);
    assert.equal(store.getConversation(legacy.id)?.title, body.slice(0, 28));
    store.renameConversation("default", "公开名称");
    assert.doesNotMatch(JSON.stringify(store.listMessages("review", blank.id)), /私密内容/);
    assert.match(JSON.stringify(store.listConversations("review")), /公开名称/);
    assert.match(JSON.stringify(store.listMessages("impl", blank.id)), /私密内容/);
  } finally {
    store.close();
    cleanup(path);
  }
});

test("message isolation between conversations and auto-titling from first owner message", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "ConvIsolation", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, { token: "iso-token" });
  const headers = {
    "content-type": "application/json",
    "x-pa-token": "iso-token",
    origin: server.url,
  };

  try {
    // Create a second conversation with default title "新对话"
    const convBRes = await fetch(`${server.url}/api/conversations`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(convBRes.status, 201);
    const convB = ((await convBRes.json()) as { conversation: ConversationRecord }).conversation;
    assert.equal(convB.title, "新对话");

    // Send first owner message to default conversation (long first line + second line) -> auto-titled to 28 chars
    const longFirstLine = "实现多会话隔离与会话流转功能需求梳理以及边界条件分析1234567890";
    const m1Res = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        roleId: "impl",
        author: "owner",
        body: `${longFirstLine}\n第二行不应该出现在标题里`,
        conversationId: DEFAULT_CONVERSATION_ID,
      }),
    });
    assert.equal(m1Res.status, 201);
    const m1 = (await m1Res.json()) as Message;
    assert.equal(m1.conversationId, DEFAULT_CONVERSATION_ID);

    const defaultConvAfter1 = store.getConversation(DEFAULT_CONVERSATION_ID);
    const expectedTitle = "实现多会话隔离与会话流转功能需求梳理以及边界条件分析…";
    assert.equal(defaultConvAfter1?.title, expectedTitle);
    assert.equal(defaultConvAfter1?.messageCount, 1);

    // Second owner message must NOT overwrite the title
    const m2Res = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        roleId: "impl",
        author: "owner",
        body: "这是第二条消息",
        conversationId: DEFAULT_CONVERSATION_ID,
      }),
    });
    assert.equal(m2Res.status, 201);
    assert.equal(store.getConversation(DEFAULT_CONVERSATION_ID)?.title, expectedTitle);

    // Send a message to convB
    const mBRes = await fetch(`${server.url}/api/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        roleId: "impl",
        author: "owner",
        body: "修复登录超时 Bug",
        conversationId: convB.id,
      }),
    });
    assert.equal(mBRes.status, 201);
    const mB = (await mBRes.json()) as Message;
    assert.equal(mB.conversationId, convB.id);
    assert.equal(store.getConversation(convB.id)?.title, "修复登录超时 Bug");

    // GET /api/state?conversationId=default returns only default messages
    const stateDefault = (await (
      await fetch(`${server.url}/api/state?conversationId=${DEFAULT_CONVERSATION_ID}`, {
        headers: { "x-pa-token": "iso-token" },
      })
    ).json()) as {
      activeConversationId: string;
      conversations: ConversationRecord[];
      messages: Message[];
    };
    assert.equal(stateDefault.activeConversationId, DEFAULT_CONVERSATION_ID);
    assert.equal(stateDefault.messages.length, 2);
    assert.ok(stateDefault.messages.every((m) => m.conversationId === DEFAULT_CONVERSATION_ID));

    // GET /api/state?conversationId=convB returns only convB messages
    const stateB = (await (
      await fetch(`${server.url}/api/state?conversationId=${convB.id}`, {
        headers: { "x-pa-token": "iso-token" },
      })
    ).json()) as {
      activeConversationId: string;
      messages: Message[];
    };
    assert.equal(stateB.activeConversationId, convB.id);
    assert.equal(stateB.messages.length, 1);
    assert.equal(stateB.messages[0].body, "修复登录超时 Bug");

    // GET /api/state without conversationId returns ALL messages (backward compatibility)
    const stateAll = (await (
      await fetch(`${server.url}/api/state`, {
        headers: { "x-pa-token": "iso-token" },
      })
    ).json()) as {
      conversations: ConversationRecord[];
      messages: Message[];
    };
    assert.equal(stateAll.conversations.length, 2);
    assert.equal(stateAll.messages.length, 3);
  } finally {
    await server.close();
    store.close();
    cleanup(path);
  }
});

test("public handoff selection rechecks each source, keeps the legacy scope and binds retries to the selection mode", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "交接", [{ id: "editor", name: "编者", kind: "implementation" }]);
  const server = await startServer({ store, autoDiscoverEnabled: false }, { token: "public-selection" });
  const headers = { "content-type": "application/json", "x-pa-token": "public-selection", origin: server.url };
  const submit = async (payload: object, expected: number) => {
    const response = await fetch(server.url + "/api/conversations/default/handoff", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  };
  try {
    const visible = store.sendMessage({ author: "owner", body: "行程" });
    const restricted = store.sendMessage({ author: "owner", audience: ["editor"], body: "仅编者可见" });
    const internal = store.sendMessage({ author: "system", body: "内部记录" });
    const prompt = store.sendMessage({ author: "user", body: "[方案评审] 旧版审核 (v2)\n请求" });
    const submission = store.sendMessage({ author: "editor", roleId: "editor", body: '{"files":[{"path":"a","content":"b"}]}' });
    const payload = { requestId: "selection", content: "交接内容已修改", publicSelection: true, sourceMessageIds: [visible.id] };
    for (const source of [restricted, internal, prompt, submission]) {
      await submit({ ...payload, sourceMessageIds: [visible.id, source.id] }, 403);
    }
    await submit({ ...payload, taskId: "unrelated" }, 400);
    assert.equal(store.listConversationHandoffs().length, 0);
    assert.equal(store.listConversations().length, 1);
    const first = await submit(payload, 201);
    assert.deepEqual(await submit(payload, 201), first);
    await submit({ ...payload, publicSelection: undefined }, 409);
    const legacy = await submit({ ...payload, publicSelection: undefined, requestId: "single",
      sourceMessageIds: [restricted.id] }, 201);
    assert.deepEqual(legacy.message.audience, ["editor"]);
    assert.equal(store.listConversationHandoffs().length, 2);
  } finally {
    await server.close();
    store.close();
    cleanup(path);
  }
});

test("conversation handoff to new Build conversation and to existing conversation without polluting source", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "ConvHandoff", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, { token: "ho-token" });
  const headers = {
    "content-type": "application/json",
    "x-pa-token": "ho-token",
    origin: server.url,
  };

  try {
    // Seed a source Plan conversation with a message
    const planConv = store.createConversation({ title: "支付模块方案", mode: "plan" });
    const srcMsg = store.sendMessage({
      roleId: "impl",
      author: "owner",
      body: "我们需要支持微信和支付宝回调幂等性",
      conversationId: planConv.id,
    });

    // 1. Handoff to a NEW Build conversation
    const hoNewRes = await fetch(`${server.url}/api/conversations/${planConv.id}/handoff`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        content: "请按幂等表设计实现回调处理与单元测试",
        sourceMessageIds: [srcMsg.id],
      }),
    });
    assert.equal(hoNewRes.status, 201);
    const hoNew = (await hoNewRes.json()) as {
      handoff: ConversationHandoffRecord;
      targetConversation: ConversationRecord;
      message: Message;
    };
    assert.equal(hoNew.targetConversation.title, "开发：支付模块方案");
    assert.equal(hoNew.targetConversation.mode, "build");
    assert.equal(hoNew.targetConversation.sourceConversationId, planConv.id);
    assert.equal(hoNew.targetConversation.messageCount, 1);
    assert.equal(hoNew.handoff.fromConversationId, planConv.id);
    assert.equal(hoNew.handoff.toConversationId, hoNew.targetConversation.id);
    assert.deepEqual(hoNew.handoff.sourceMessageIds, [srcMsg.id]);
    assert.equal(hoNew.message.conversationId, hoNew.targetConversation.id);
    assert.equal(
      hoNew.message.body,
      "【来自「支付模块方案」的会话流转】\n\n请按幂等表设计实现回调处理与单元测试",
    );

    // Source conversation must NOT be polluted
    const srcMessagesAfter1 = store.listMessages(undefined, planConv.id);
    assert.equal(srcMessagesAfter1.length, 1);
    assert.equal(srcMessagesAfter1[0].id, srcMsg.id);

    // 2. Handoff to an EXISTING conversation
    const existingBuild = store.createConversation({ title: "已有开发会话", mode: "build" });
    const hoExistRes = await fetch(`${server.url}/api/conversations/${planConv.id}/handoff`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toConversationId: existingBuild.id,
        content: "补充：需要记录回调验签失败日志",
        mode: "build",
      }),
    });
    assert.equal(hoExistRes.status, 201);
    const hoExist = (await hoExistRes.json()) as {
      handoff: ConversationHandoffRecord;
      targetConversation: ConversationRecord;
      message: Message;
    };
    assert.equal(hoExist.targetConversation.id, existingBuild.id);
    assert.equal(hoExist.targetConversation.title, "已有开发会话");
    assert.equal(hoExist.targetConversation.messageCount, 1);
    assert.equal(
      hoExist.message.body,
      "【来自「支付模块方案」的会话流转】\n\n补充：需要记录回调验签失败日志",
    );

    // Source still has only its original 1 message
    assert.equal(store.listMessages(undefined, planConv.id).length, 1);

    // /api/state?conversationId=... returns handoffs for both source and target
    const stateTarget = (await (
      await fetch(`${server.url}/api/state?conversationId=${existingBuild.id}`, {
        headers: { "x-pa-token": "ho-token" },
      })
    ).json()) as { handoffs: ConversationHandoffRecord[] };
    assert.equal(stateTarget.handoffs.length, 1);
    assert.equal(stateTarget.handoffs[0].id, hoExist.handoff.id);
  } finally {
    await server.close();
    store.close();
    cleanup(path);
  }
});

test("HTTP auth/origin/unbound enforcement and legacy read-only restored DB compatibility", async () => {
  const path = root();
  const unboundServer = await startServer({ store: null }, { token: "unbound-tok" });
  try {
    // Unbound workspace returns 409
    assert.equal(
      (await fetch(`${unboundServer.url}/api/conversations`, { headers: { "x-pa-token": "unbound-tok" } })).status,
      409,
    );
    assert.equal(
      (
        await fetch(`${unboundServer.url}/api/conversations`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-pa-token": "unbound-tok",
            origin: unboundServer.url,
          },
          body: JSON.stringify({ title: "Should fail" }),
        })
      ).status,
      409,
    );
  } finally {
    await unboundServer.close();
  }

  // Create a workspace with a message, drop conversation tables to simulate a legacy DB,
  // then back up and restore it as a real restored-read-only workspace.
  const srcRoot = join(path, "src");
  const backupDest = join(path, "backups");
  const restoreTarget = join(path, "restored");
  mkdirSync(backupDest, { recursive: true });
  const writableStore = WorkspaceStore.initialize(srcRoot, "LegacyRO", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  writableStore.sendMessage({ roleId: "impl", author: "user", body: "legacy message" });
  writableStore.db.exec("DROP TABLE conversation_handoffs");
  writableStore.db.exec("DROP TABLE conversations");
  const backup = await createBackup(writableStore, {
    projectId: writableStore.projectId,
    operationId: "bk-legacy-conv",
    destinationRoot: backupDest,
    includeProjectPaths: [],
  });
  const projectId = writableStore.projectId;
  writableStore.close();

  await restoreBackup({
    backupPath: backup.backupPath,
    expectedManifestHash: backup.manifestHash,
    expectedProjectId: projectId,
    operationId: "restore-legacy-conv",
    targetRoot: restoreTarget,
  });

  const dbPath = join(restoreTarget, ".personal-agent", "state.sqlite");
  const beforeSha = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
  const roStore = WorkspaceStore.open(restoreTarget);
  assert.equal(roStore.workspaceMode, "restored-read-only");
  const server = await startServer({ store: roStore }, { token: "ro-tok" });

  try {
    // Auth & Origin enforcement
    assert.equal((await fetch(`${server.url}/api/conversations`)).status, 401);
    assert.equal(
      (
        await fetch(`${server.url}/api/conversations`, {
          headers: { "x-pa-token": "ro-tok", origin: "http://evil.example" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${server.url}/api/conversations`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-pa-token": "ro-tok", origin: "http://evil.example" },
          body: JSON.stringify({ title: "Bad origin" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-pa-token": "ro-tok", origin: "http://evil.example" },
          body: JSON.stringify({ title: "Bad origin" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
          method: "DELETE",
          headers: { "x-pa-token": "ro-tok", origin: "http://evil.example" },
        })
      ).status,
      403,
    );

    // Read-only legacy DB synthesizes default conversation without writing
    const convRes = await fetch(`${server.url}/api/conversations`, {
      headers: { "x-pa-token": "ro-tok" },
    });
    assert.equal(convRes.status, 200);
    const convPayload = (await convRes.json()) as { conversations: ConversationRecord[] };
    assert.equal(convPayload.conversations.length, 1);
    assert.equal(convPayload.conversations[0].id, DEFAULT_CONVERSATION_ID);
    assert.equal(convPayload.conversations[0].title, "默认对话");
    assert.equal(convPayload.conversations[0].messageCount, 1);

    const stateRes = await fetch(`${server.url}/api/state?conversationId=${DEFAULT_CONVERSATION_ID}`, {
      headers: { "x-pa-token": "ro-tok" },
    });
    assert.equal(stateRes.status, 200);
    const statePayload = (await stateRes.json()) as {
      conversations: ConversationRecord[];
      activeConversationId: string;
      handoffs: ConversationHandoffRecord[];
      messages: Message[];
    };
    assert.equal(statePayload.activeConversationId, DEFAULT_CONVERSATION_ID);
    assert.equal(statePayload.conversations.length, 1);
    assert.deepEqual(statePayload.handoffs, []);
    assert.equal(statePayload.messages.length, 1);
    assert.equal(statePayload.messages[0].body, "legacy message");

    // Mutations on restored-read-only return 403 READ_ONLY_RESTORE
    const roHeaders = {
      "content-type": "application/json",
      "x-pa-token": "ro-tok",
      origin: server.url,
    };
    const roCreate = await fetch(`${server.url}/api/conversations`, {
      method: "POST",
      headers: roHeaders,
      body: JSON.stringify({ title: "Nope" }),
    });
    assert.equal(roCreate.status, 403);
    assert.equal(((await roCreate.json()) as { code: string }).code, "READ_ONLY_RESTORE");

    const roPatch = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
      method: "PATCH",
      headers: roHeaders,
      body: JSON.stringify({ title: "Nope" }),
    });
    assert.equal(roPatch.status, 403);

    const roDelete = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
      method: "DELETE",
      headers: roHeaders,
    });
    assert.equal(roDelete.status, 403);

    const roHandoff = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}/handoff`, {
      method: "POST",
      headers: roHeaders,
      body: JSON.stringify({ content: "Nope" }),
    });
    assert.equal(roHandoff.status, 403);
  } finally {
    await server.close();
    roStore.close();
    const afterSha = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    assert.equal(afterSha, beforeSha, "read-only legacy database must remain byte-for-byte untouched");
    cleanup(path);
  }
});

test("PATCH /api/conversations/:id updates mode (plan -> build -> plan), persists across GET /api/state, and handoff respects existing mode choice", async () => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "ConvModeSync", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const server = await startServer({ store }, { token: "mode-token" });
  const headers = {
    "content-type": "application/json",
    "x-pa-token": "mode-token",
    origin: server.url,
  };

  try {
    // Reject empty PATCH body and invalid mode
    const emptyPatch = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(emptyPatch.status, 400);

    const badModePatch = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ mode: "invalid" }),
    });
    assert.equal(badModePatch.status, 400);

    // Default conversation starts in plan mode
    const state0 = (await (
      await fetch(`${server.url}/api/state?conversationId=${DEFAULT_CONVERSATION_ID}`, {
        headers: { "x-pa-token": "mode-token" },
      })
    ).json()) as { conversations: ConversationRecord[] };
    assert.equal(state0.conversations[0].mode, "plan");

    // Toggle plan -> build
    const toBuildRes = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ mode: "build" }),
    });
    assert.equal(toBuildRes.status, 200);
    const toBuild = ((await toBuildRes.json()) as { conversation: ConversationRecord }).conversation;
    assert.equal(toBuild.mode, "build");
    assert.equal(toBuild.title, "默认对话");

    const state1 = (await (
      await fetch(`${server.url}/api/state?conversationId=${DEFAULT_CONVERSATION_ID}`, {
        headers: { "x-pa-token": "mode-token" },
      })
    ).json()) as { conversations: ConversationRecord[] };
    assert.equal(state1.conversations.find((c) => c.id === DEFAULT_CONVERSATION_ID)?.mode, "build");

    // Toggle build -> plan
    const toPlanRes = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ mode: "plan" }),
    });
    assert.equal(toPlanRes.status, 200);
    const toPlan = ((await toPlanRes.json()) as { conversation: ConversationRecord }).conversation;
    assert.equal(toPlan.mode, "plan");

    const state2 = (await (
      await fetch(`${server.url}/api/state?conversationId=${DEFAULT_CONVERSATION_ID}`, {
        headers: { "x-pa-token": "mode-token" },
      })
    ).json()) as { conversations: ConversationRecord[] };
    assert.equal(state2.conversations.find((c) => c.id === DEFAULT_CONVERSATION_ID)?.mode, "plan");

    // Handoff to an existing conversation: omitting mode preserves target's mode, explicit mode switches it
    const existingPlan = store.createConversation({ title: "已有讨论", mode: "plan" });
    const hoKeepRes = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}/handoff`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toConversationId: existingPlan.id,
        content: "保留目标原模式（plan）",
      }),
    });
    assert.equal(hoKeepRes.status, 201);
    const hoKeep = (await hoKeepRes.json()) as {
      handoff: ConversationHandoffRecord;
      targetConversation: ConversationRecord;
    };
    assert.equal(hoKeep.targetConversation.mode, "plan");
    assert.equal(hoKeep.handoff.mode, "plan");

    const hoSwitchRes = await fetch(`${server.url}/api/conversations/${DEFAULT_CONVERSATION_ID}/handoff`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        toConversationId: existingPlan.id,
        mode: "build",
        content: "切换到 build 模式继续实施",
      }),
    });
    assert.equal(hoSwitchRes.status, 201);
    const hoSwitch = (await hoSwitchRes.json()) as {
      handoff: ConversationHandoffRecord;
      targetConversation: ConversationRecord;
    };
    assert.equal(hoSwitch.targetConversation.mode, "build");
    assert.equal(hoSwitch.handoff.mode, "build");
    assert.equal(store.getConversation(existingPlan.id)?.mode, "build");
  } finally {
    await server.close();
    store.close();
    cleanup(path);
  }
});

test("batched conversations and messages retain ordering, source, attachments and viewer scope", async t => {
  const path = root();
  const store = WorkspaceStore.initialize(path, "Batched messages", [
    { id: "dev", name: "Developer", kind: "implementation" },
    { id: "review", name: "Reviewer", kind: "review" },
  ]);
  const token = "batch-reader";
  const server = await startServer({ store, autoDiscoverEnabled: false }, { token });
  const headers = { "x-pa-token": token };
  try {
    const second = store.createConversation({ title: "已有标题" });
    const empty = store.createConversation({ title: "空对话" });
    const hidden = store.sendMessage({
      author: "owner", body: "  \n  私人项目首行  \n详情", audience: ["dev"], mentions: ["dev"],
      attachments: [{ name: "隐藏.txt", mime: "text/plain", bytes: Buffer.from("secret") }],
    });
    const visible = store.sendMessage({
      author: "owner", body: "公开", mentions: ["review", "dev"],
      attachments: [
        { name: "B.txt", mime: "text/plain", bytes: Buffer.from("second") },
        { name: "A.txt", mime: "text/plain", bytes: Buffer.from("first") },
      ],
    });
    store.sendMessage({
      author: "开发", roleId: "dev", body: "回复", conversationId: second.id, audience: ["dev", "review"],
      source: { sessionId: "session", turnId: "turn", itemId: "item", attempt: 2 },
    });
    store.sendMessage({ author: "owner", body: "另一个私密请求", audience: ["dev"], conversationId: second.id });
    store.db.prepare("UPDATE messages SET conversation_id=NULL WHERE id=?").run(visible.id);
    store.db.exec("UPDATE messages SET created_at='2026-12-18T00:00:00Z'");
    const all = store.db.prepare("SELECT id FROM messages ORDER BY created_at, id").all()
      .map(row => store.getMessage(String(row.id)));
    assert.deepEqual(all.find(message => message.id === visible.id)?.attachments, visible.attachments);
    assert.equal(all.find(message => message.id === hidden.id)?.audience?.[0], "dev");
    for (const roleId of [undefined, "dev", "review"]) {
      const expected = all.filter(message => !roleId || !message.audience?.length || message.audience.includes(roleId));
      const conversations = store.listConversations(roleId);
      assert.deepEqual(store.listMessages(roleId), expected);
      for (const conversation of conversations) {
        const messages = expected.filter(message => message.conversationId === conversation.id);
        assert.equal(conversation.messageCount, messages.length);
        assert.deepEqual(store.listMessages(roleId, conversation.id), messages);
      }
      assert.equal(conversations.find(c => c.id === empty.id)?.messageCount, 0);
      assert.equal(conversations.find(c => c.id === second.id)?.title, "已有标题");
      assert.equal(conversations.find(c => c.id === DEFAULT_CONVERSATION_ID)?.title,
        roleId === "review" ? "默认对话" : "私人项目首行");
    }
    const list = await (await fetch(server.url + "/api/conversations?roleId=review", { headers })).json();
    assert.deepEqual(list.conversations, store.listConversations("review"));
    const state = await (await fetch(server.url + "/api/state?roleId=review&messages=active&conversationId=default", { headers })).json();
    assert.deepEqual(state.conversations, list.conversations);
    assert.deepEqual(state.messages, [store.getMessage(visible.id)]);
    assert.doesNotMatch(JSON.stringify(state), /私人项目首行|隐藏\.txt|另一个私密请求/);
    assert.equal((await fetch(server.url + "/api/conversations?roleId=unknown", { headers })).status, 403);

    // Keep the number of queries independent of the conversation/message count.
    const prepare = t.mock.method(store.db, "prepare");
    store.listConversations("review");
    assert.ok(prepare.mock.callCount() <= 5);
    prepare.mock.resetCalls();
    store.listMessages("review");
    assert.equal(prepare.mock.callCount(), 2);
    prepare.mock.restore();
  } finally {
    await server.close();
    store.close();
    cleanup(path);
  }
});

test("read-only pre-conversation databases retain default-only messages and private counts without migration", () => {
  const path = root();
  let store = WorkspaceStore.initialize(path, "Legacy messages", [
    { id: "one", name: "First", kind: "implementation" },
    { id: "two", name: "Second", kind: "review" },
  ]);
  try {
    store.sendMessage({ author: "owner", body: "私有", audience: ["one"] });
    const visible = store.sendMessage({ author: "owner", body: "公开" });
    store.db.exec("DROP INDEX messages_by_conversation_time; ALTER TABLE messages DROP COLUMN conversation_id; ALTER TABLE messages DROP COLUMN mentions;");
    store.close();
    const dbPath = join(path, ".personal-agent", "state.sqlite");
    const beforeSha = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    store = WorkspaceStore.open(path, { readOnly: true });
    assert.deepEqual(store.listMessages("two", "default"), [visible]);
    assert.deepEqual(store.listMessages("two", "other"), []);
    assert.equal(store.listConversations()[0].messageCount, 2);
    assert.equal(store.listConversations("two")[0].messageCount, 1);
    assert.equal(store.listConversations("two")[0].title, "默认对话");
    assert.equal(createHash("sha256").update(readFileSync(dbPath)).digest("hex"), beforeSha);
  } finally {
    if (store.db.isOpen) store.close();
    cleanup(path);
  }
});
