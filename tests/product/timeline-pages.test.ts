import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { startServer } from "../../apps/local-server/http.ts";
import { CollaborationStore } from "../../packages/collaboration/collaboration-store.ts";
import { chatHistory } from "../../packages/graph/conversation-links.ts";
import { buildProjection, taskTimelineMessageIds } from "../../packages/graph/projection.ts";
import { WorkspaceStore, type Message, type MessagePage } from "../../packages/workspace/project-store.ts";
import { createTempTestDir } from "./test-root.ts";

async function fixture(t: TestContext) {
  const root = createTempTestDir("timeline-pages-");
  const store = WorkspaceStore.initialize(root, "分页", [
    { id: "one", name: "甲", kind: "implementation" },
    { id: "two", name: "乙", kind: "review" },
  ]);
  const token = "timeline-test";
  const server = await startServer({ store, autoDiscoverEnabled: false }, { token });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const get = async (path: string, expected = 200) => {
    const response = await fetch(server.url + path, { headers: { "x-pa-token": token } });
    const json = await response.json();
    assert.equal(response.status, expected, JSON.stringify(json).slice(0, 300));
    return json;
  };
  return { store, get, url: server.url, token };
}

test("handoff replay survives lost responses and reopen without duplicating an existing or new target", async t => {
  const { store, get, url, token } = await fixture(t);
  const binding = (await get("/api/state")).workspaceBinding;
  const submit = async (data: object, expected = 201) => {
    const response = await fetch(url + "/api/conversations/default/handoff", {
      method: "POST", headers: { "x-pa-token": token, origin: url, "content-type": "application/json" },
      body: JSON.stringify({ workspaceBinding: binding, ...data }),
    });
    const json = await response.json();
    assert.equal(response.status, expected, JSON.stringify(json));
    return json;
  };
  const original = store.sendMessage({ requestId: "reused-key", author: "owner", body: "secret", audience: ["one"] });
  const input = { requestId: "reused-key", targetTitle: "手记", content: "private transfer", sourceMessageIds: [original.id] };
  await submit({ ...input, workspaceBinding: { ...binding, epoch: -1 } }, 409);
  await submit({ ...input, requestId: "" }, 400);
  await submit({ ...input, sourceMessageIds: ["absent"] }, 400);
  const [first, replay] = await Promise.all([submit(input), submit(input)]);
  assert.deepEqual(first, replay);
  assert.equal(store.listConversations().length, 2);
  assert.equal(store.listConversationHandoffs().length, 1);
  assert.equal(store.listMessages().length, 2);
  assert.deepEqual(first.message.audience, ["one"]);
  await submit({ ...input, content: "changed" }, 409);
  await submit({ ...input, sourceMessageIds: [] }, 409);
  const existing = { ...input, requestId: "repeat", toConversationId: first.targetConversation.id };
  const second = await submit(existing);
  assert.deepEqual(await submit(existing), second);
  assert.equal(store.listMessages().length, 3);
  const entries = store.db.prepare("SELECT result FROM requests WHERE key GLOB '__pa_internal__:handoff:*'").all();
  assert.deepEqual(entries.map(row => JSON.parse(String(row.result))).sort(), [first.handoff.id, second.handoff.id].sort());
  const reopened = WorkspaceStore.open(store.root);
  try {
    const result = reopened.handoffConversation({ ...input, fromConversationId: "default" });
    assert.equal(result.handoff.id, first.handoff.id);
    assert.equal(result.message.id, first.message.id);
    assert.equal(result.targetConversation.messageCount, 2);
    assert.equal(reopened.listConversationHandoffs().length, 2);
  } finally { reopened.close(); }
  // Unkeyed clients can still intentionally repeat an action.
  await submit({ ...existing, requestId: undefined });
  assert.equal(store.listMessages().length, 4);
  store.deleteConversation(first.targetConversation.id);
  await submit(input, 409);
  assert.equal(store.listConversationHandoffs().length, 3);
});

test("same-millisecond sends follow insertion order per conversation through replay and pagination", async t => {
  const { store } = await fixture(t);
  const other = store.createConversation({ title: "旁注" }).id;
  const wall = Date.parse("2026-01-31T23:59:59.999Z");
  t.mock.timers.enable({ apis: ["Date"], now: wall });
  const question = store.sendMessage({ author: "owner", body: "原文是否保留？" });
  const input = { author: "甲", roleId: "one", body: "已保留。", requestId: "reply-once",
    attachments: [{ name: "原稿.txt", mime: "text/plain", bytes: Buffer.from("原稿") }] };
  const reply = store.sendMessage(input);
  assert.equal(Date.parse(reply.createdAt), wall + 1);
  assert.equal(store.getConversation("default")!.updatedAt, reply.createdAt);
  assert.equal(store.db.prepare("SELECT created_at FROM attachments WHERE message_id=?").get(reply.id)?.created_at,
    reply.createdAt);
  assert.equal(store.sendMessage({ conversationId: other, author: "owner", body: "旁注" }).createdAt, question.createdAt);
  assert.deepEqual(store.sendMessage(input), reply);
  const next = store.sendMessage({ author: "owner", body: "请继续。" });
  assert.equal(Date.parse(next.createdAt), wall + 2);
  const latest = store.listMessagePage({ conversationId: "default", limit: 2 })!;
  assert.deepEqual(latest.messages, [reply, next]);
  assert.deepEqual(store.listMessagePage({ conversationId: "default", limit: 2,
    before: latest.messagePage.before })!.messages, [question]);
  assert.deepEqual(store.listMessagePage({ conversationId: "default", limit: 2, after: reply.id })!.messages, [next]);
  t.mock.timers.tick(20);
  assert.equal(Date.parse(store.sendMessage({ author: "owner", body: "追上时钟" }).createdAt), wall + 20);
});

test("a future outlier cannot drag new messages beyond the one-second ordering window", async t => {
  const { store } = await fixture(t);
  const wall = Date.parse("2026-06-01T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: wall });
  const seed = store.db.prepare(
    "INSERT INTO messages(id,conversation_id,author,body,created_at) VALUES (?,?,'owner','旧记录',?)",
  );
  seed.run("old", null, new Date(wall).toISOString());
  seed.run("future", "default", new Date(wall + 86_400_000).toISOString());
  const send = () => Date.parse(store.sendMessage({ author: "owner", body: "新记录" }).createdAt);
  assert.equal(send(), wall + 1);
  seed.run("near-cap", "default", new Date(wall + 999).toISOString());
  assert.equal(send(), wall + 1000);
  assert.equal(send(), wall + 1000);
  assert.equal(Date.parse(store.getMessage("old").createdAt), wall);
  assert.equal(Date.parse(store.getMessage("future").createdAt), wall + 86_400_000);
});

test("100 x 100 timeline reads one visible window, batches attachments and seeks by (created_at, id)", async t => {
  const { store, get } = await fixture(t);
  const db = store.db;
  const insertConversation = db.prepare(
    "INSERT INTO conversations(id, project_id, title, created_at, updated_at) VALUES(?, ?, ?, '2026', '2026')",
  );
  const insertMessage = db.prepare(
    "INSERT INTO messages(id, conversation_id, author, body, audience, created_at) VALUES(?, ?, 'user', ?, ?, '2026')",
  );
  db.exec("BEGIN");
  for (let i = 0; i < 100; i++) {
    const cid = "thread-" + i;
    insertConversation.run(cid, store.projectId, cid);
    for (let j = 0; j < 100; j++) {
      const id = cid + "-" + String(j).padStart(3, "0");
      insertMessage.run(id, cid, j % 10 === 0 ? "PRIVATE-NEEDLE" : j === 1 ? "École _% 巴黎" : id,
        j % 10 === 0 ? "one" : "");
    }
  }
  db.exec("COMMIT");
  const cid = "thread-14";
  const withFile = store.sendMessage({ author: "user", conversationId: cid, body: "with attachments",
    attachments: [{ name: "public.txt", mime: "text/plain", bytes: Buffer.from("public") }] });
  const expected = store.listMessages("two", cid);
  assert.equal(expected.length, 91);
  const before = t.mock.method(store, "listMessages");
  const historyQueries = t.mock.method(db, "prepare");
  assert.deepEqual(chatHistory(store, withFile, ["one", "two"]), expected.slice(-13, -1));
  const reads = historyQueries.mock.calls.map(call => call.arguments[0]);
  historyQueries.mock.restore();
  assert.equal(before.mock.callCount(), 0);
  assert.ok(reads.some(sql => sql.includes("FROM messages WHERE id IN (SELECT id FROM messages WHERE") &&
    sql.includes("ORDER BY created_at DESC, id DESC LIMIT 12")));
  // Imported messages with identical timestamps still use the ID tie break.
  assert.deepEqual(chatHistory(store, expected[25], ["two"]), expected.slice(13, 25));
  const state = await get("/api/state?conversationId=" + cid + "&messages=active&limit=50&roleId=two");
  assert.equal(before.mock.callCount(), 0);
  assert.deepEqual(state.messages, expected.slice(-50));
  assert.equal(state.messages.at(-1).id, withFile.id);
  assert.deepEqual(state.messagePage, {
    hasMore: true, hasNewer: false, before: expected.at(-50)!.id, after: withFile.id,
  });
  const base = "/api/conversations/" + cid + "/messages?roleId=two";
  for (const seen of [0, 15, expected.length - 1, expected.length]) {
    const first = await get(base + "&seen=" + seen);
    assert.equal(first.viewerRoleId, "two");
    assert.equal(first.conversationId, cid);
    assert.equal(first.messageId, expected[seen]?.id ?? null);
  }
  for (const invalid of ["-1", "", "00", "01", "1.5", "NaN", "2147483648", "1&seen=2", "1&taskId=t",
      "1&before=x", "1&around=x", "1&q=x", "1&after=x", "1&outline=1"]) {
    await get(base + "&seen=" + invalid, 400);
  }
  const older: MessagePage = await get(base + "&before=" + state.messagePage.before);
  assert.deepEqual([...older.messages, ...state.messages], expected);
  assert.equal(older.messagePage.hasMore, false);
  assert.equal(older.messagePage.hasNewer, true);
  const newer: MessagePage = await get(base + "&after=" + older.messagePage.after);
  assert.deepEqual(newer.messages, state.messages);
  assert.deepEqual(newer.messagePage, state.messagePage);
  for (const i of [0, 1, 45, 89, 90]) {
    const around: MessagePage = await get(base + "&around=" + expected[i].id + "&limit=5");
    const start = Math.min(Math.max(i - 2, 0), expected.length - 5);
    assert.deepEqual(around.messages, expected.slice(start, start + 5));
    assert.equal(around.messagePage.hasMore, start > 0);
    assert.equal(around.messagePage.hasNewer, start + 5 < expected.length);
  }
  assert.deepEqual((await get(base + "&q=" + encodeURIComponent("éCOLE _%"))).messageIds, [expected[0].id]);
  assert.deepEqual((await get(base + "&q=PRIVATE")).messageIds, []);
  const search = "/api/conversations/messages/search?roleId=two&q=";
  const query = search + encodeURIComponent("éCOLE _%");
  const first = await get(query);
  assert.deepEqual(first.workspaceBinding, state.workspaceBinding);
  assert.equal(first.viewerRoleId, "two");
  assert.equal(first.more, true);
  assert.equal(first.hits.length, 8);
  assert.deepEqual(first.hits[0], { id: "thread-99-001", conversationId: "thread-99", snippet: "École _% 巴黎" });
  const second = await get(query + "&before=" + first.hits.at(-1).id);
  assert.equal(second.hits[0].id, "thread-91-001");
  assert.deepEqual((await get(search + "private")).hits, []);
  assert.deepEqual((await get(query + "&before=thread-99-000")).hits, []);
  await get(search + "q&viewerRoleId=owner", 403);
  await get(search + "q&roleId=unknown", 403);
  for (const invalid of [" ", "a".repeat(257), "a&q=b", "a&before=x&before=y"]) {
    await get(search + invalid, 400);
  }
  assert.deepEqual((await get(base + "&taskId=unknown&limit=6")).messages, []);
  for (const cursor of ["before", "around", "after"]) {
    const missing = await get(base + "&" + cursor + "=missing", 404);
    assert.deepEqual(await get(base + "&" + cursor + "=thread-14-000", 404), missing);
    assert.deepEqual(await get(base + "&" + cursor + "=thread-15-003", 404), missing);
  }
  for (const invalid of ["limit=0", "limit=1001", "limit=2.5", "limit=3&limit=2", "before=x&after=y", "q= "]) {
    await get(base + "&" + invalid, 400);
  }
  await get(base + "&viewerRoleId=owner", 403);
  await get("/api/workbench?roleId=unknown", 403);
  const summary = await get("/api/workbench?roleId=two");
  for (const key of Object.keys(summary)) assert.deepEqual(summary[key], state[key], key);
  for (const key of ["messages", "graph", "handoffs", "collaboration", "agentApprovals"]) {
    assert.equal(key in summary, false);
  }
  assert.equal(before.mock.callCount(), 0);
  before.mock.restore();
  const legacy = await get("/api/state?messages=active&roleId=two&conversationId=" + cid);
  assert.deepEqual(legacy.messages, expected);
  assert.equal("messagePage" in legacy, false);
  const probes = t.mock.method(db, "prepare");
  store.listMessagePage({ limit: 50, roleId: "two", conversationId: cid });
  const queries = probes.mock.calls.map(call => call.arguments[0]);
  probes.mock.restore();
  assert.equal(queries.length, 3);
  assert.match(queries[0], /SELECT id FROM messages .*audience.* ORDER BY created_at DESC, id DESC LIMIT \?/);
  assert.match(queries[1], /FROM messages WHERE id IN/);
  assert.match(queries[2], /FROM attachments/);
});

test("private automatic titles stay private across public transfers, nested digests, search and restored history", async t => {
  const { store, get } = await fixture(t);
  const secret = "PRIVATE_TITLE_71";
  const source = store.createConversation({ title: "新对话" });
  const hidden = store.sendMessage({ conversationId: source.id, author: "owner", body: secret + "\n内部详情", audience: ["one"] });
  const publicMessage = store.sendMessage({ conversationId: source.id, author: "owner", body: "公开内容" });
  const send = (message: Message, targetTitle?: string, toConversationId?: string) =>
    store.handoffConversation({
      fromConversationId: message.conversationId, content: message.body, targetTitle, toConversationId,
      sourceMessageIds: [message.id],
    });
  const forwarded = send(hidden, secret + "（续）");
  const first = send(publicMessage, secret + "（续）");
  const second = send(first.message);
  const third = send(second.message, "公开说明");
  const blank = store.createConversation({ title: "新对话" });
  send(publicMessage, undefined, blank.id);
  // Old labels in envelopes should not become public after a manual rename.
  store.renameConversation(source.id, "现在的名称");
  const scope = "/api/conversations/" + third.targetConversation.id + "/messages?";
  const message = store.sendMessage({ author: "owner", conversationId: third.targetConversation.id, body: "继续" });
  const mixed = chatHistory(store, message, ["one", "two"]);
  assert.doesNotMatch(JSON.stringify(mixed), /PRIVATE_TITLE_71/);
  const visible = await get(scope + "roleId=two");
  assert.match(visible.messages[0].body, /公开内容/);
  assert.deepEqual((await get(scope + "q=PRIVATE_TITLE_71&roleId=two")).messageIds, []);
  assert.deepEqual((await get(scope + "q=公开内容&roleId=two")).messageIds, [third.message.id]);
  assert.deepEqual((await get(scope + "q=PRIVATE_TITLE_71&roleId=one")).messageIds, [third.message.id]);
  const search = "/api/conversations/messages/search?q=";
  assert.deepEqual((await get(search + secret + "&roleId=two")).hits, []);
  assert.doesNotMatch(JSON.stringify(await get(search + "会话流转&roleId=two")), /PRIVATE_TITLE_71|内部详情/);
  assert.match(JSON.stringify(await get(search + secret + "&roleId=one")), /PRIVATE_TITLE_71/);
  assert.match(JSON.stringify(await get(search + secret)), /PRIVATE_TITLE_71/);
  assert.deepEqual(store.listMessages("two", forwarded.targetConversation.id), []);
  for (const path of ["/api/state?roleId=two", "/api/conversations?viewerRoleId=two", "/api/workbench?roleId=two"]) {
    const other = await get(path);
    assert.doesNotMatch(JSON.stringify(other), /PRIVATE_TITLE_71|内部详情/);
    assert.match(JSON.stringify(other.conversations), /公开说明/);
    assert.match(JSON.stringify(other.conversations), /现在的名称/);
  }
  for (const c of [first, second, third, forwarded]) {
    const id = c.targetConversation.id;
    const other = await get("/api/state?messages=active&limit=50&roleId=two&conversationId=" + id);
    assert.doesNotMatch(JSON.stringify(other), /PRIVATE_TITLE_71|内部详情/);
    assert.match(JSON.stringify((await get("/api/state?roleId=one&conversationId=" + id)).messages), /PRIVATE_TITLE_71/);
  }
  assert.deepEqual((await get(scope + "limit=1&around=" + third.message.id)).messages, [third.message]);
  // Older projects may have gained the optional column without values.
  store.db.exec("UPDATE conversation_handoffs SET target_message_id = NULL");
  const restored = WorkspaceStore.open(store.root, { readOnly: true });
  try {
    assert.doesNotMatch(JSON.stringify(restored.listMessages("two")), /PRIVATE_TITLE_71/);
    assert.doesNotMatch(JSON.stringify(restored.listConversations("two")), /PRIVATE_TITLE_71/);
    assert.match(JSON.stringify(restored.listMessages("one")), /PRIVATE_TITLE_71/);
    assert.deepEqual(restored.searchProjectMessages(secret, "two").hits, []);
    assert.equal(restored.searchProjectMessages("公开内容", "two").hits.length, 5);
  } finally { restored.close(); }
});

test("filename search is message-scoped, deduplicated, and private even in restored projects without the attachment index", async t => {
  const { store, get } = await fixture(t);
  const attachment = (name: string) => ({ name, mime: "test/x-hidden-mime", bytes: Buffer.from("do not read file contents") });
  const first = store.sendMessage({ author: "owner", body: "", attachments: [
    attachment("D:\\PRIVATE_FOLDER\\湖边两日.PNG"), attachment("湖边两日.备份.png"),
  ] });
  const body = store.sendMessage({ author: "owner", body: "正文 湖边两日.png", attachments: [attachment("湖边两日.png")] });
  const hidden = store.sendMessage({ author: "owner", body: "私有", audience: ["one"], attachments: [attachment("湖边两日.png")] });
  const thread = store.createConversation({ title: "已删除" });
  store.sendMessage({ author: "owner", conversationId: thread.id, body: "", attachments: [attachment("湖边两日.png")] });
  store.deleteConversation(thread.id);
  const search = "/api/conversations/messages/search?roleId=two&q=";
  const query = encodeURIComponent("湖边两日");
  const project = await get(search + query);
  assert.deepEqual(project.hits, [
    { id: body.id, conversationId: "default", snippet: "正文 湖边两日.png" },
    { id: first.id, conversationId: "default", snippet: "附件 · 湖边两日.PNG" },
  ]);
  assert.deepEqual((await get(search + query + "&before=" + body.id)).hits, project.hits.slice(1));
  assert.deepEqual((await get(search + query + "&before=" + hidden.id)).hits, []);
  assert.equal(store.searchProjectMessages("湖边两日.png", "one").hits.length, 3);
  const base = "/api/conversations/default/messages?roleId=two&q=";
  const expected = store.listMessages("two", "default").map(m => m.id);
  assert.deepEqual((await get(base + query + ".png")).messageIds, expected);
  assert.deepEqual(store.searchMessageIds(thread.id, "湖边两日"), []);
  assert.equal(store.getMessage(first.id).attachments[0].name, "湖边两日.PNG");
  for (const privateField of ["PRIVATE_FOLDER", "do not read", first.attachments[0].sha256, "x-hidden-mime"]) {
    assert.deepEqual((await get(search + encodeURIComponent(privateField))).hits, []);
    assert.deepEqual((await get(base + encodeURIComponent(privateField))).messageIds, []);
  }
  store.db.exec("DROP INDEX IF EXISTS attachments_by_message_time");
  const restored = WorkspaceStore.open(store.root, { readOnly: true });
  try {
    const prepared = t.mock.method(restored.db, "prepare");
    assert.deepEqual(restored.searchProjectMessages("湖边两日", "two").hits, project.hits);
    assert.deepEqual(restored.searchMessageIds("default", "湖边两日.png", "two"), expected);
    const selects = prepared.mock.calls.map(call => call.arguments[0]).filter(sql => /FROM attachments/.test(sql));
    prepared.mock.restore();
    assert.equal(selects.length, 2);
    assert.ok(selects.every(sql => !/object_sha|mime/.test(sql)));
  } finally { restored.close(); }
});

function taskWithPlan(store: WorkspaceStore, name: string, source: Message, visibility: string[] = []) {
  const task = store.createDraftTask(name);
  const round = store.createDraftRound(task.id, name);
  store.db.prepare(
    "INSERT INTO collaboration_plans(plan_id,version,project_id,request_id,task_id,round_id,candidate_id,title,body," +
    "paths_json,inputs_json,acceptance_json,budget_json,visibility_json,state,fingerprint,source_message_id,created_at,updated_at) " +
    "VALUES (?,1,?,?,?,?,'candidate',?,'not searchable','[]','[]','[]','{}',?,'approved','fp',?,'2026','2026')",
  ).run(name, store.projectId, name, task.id, round.id, name, JSON.stringify(visibility), source.id);
  return { taskId: task.id, roundId: round.id };
}

test("task query paginates visible matches only, including Unicode filenames and redacted handoffs", async t => {
  const { store, get } = await fixture(t);
  const thread = store.createConversation({ title: "新对话" }).id;
  const send = (body: string, workTaskId?: string, audience?: string[]) =>
    store.sendMessage({ author: "user", conversationId: thread, body, workTaskId, audience });
  send("PRIVATE_TITLE_71\n内部", undefined, ["one"]);
  const shared = send("共同要求");
  const alpha = taskWithPlan(store, "A", shared).taskId;
  const beta = taskWithPlan(store, "B", shared).taskId;
  const ordinary = send("École _% ordinary");
  const different = send("École _% other", beta);
  const hidden = send("École _% hidden", alpha, ["one"]);
  const unrelated = send("no match", alpha);
  const body = send("ÉCOLE _% body", alpha);
  const file = store.sendMessage({ author: "user", conversationId: thread, body: "", workTaskId: alpha,
    attachments: ["École _% 1.PNG", "École _% 2.PNG"].map(name => ({
      name: "D:\\private-folder\\" + name, mime: "text/plain", bytes: Buffer.from("file contents"),
    })) });
  const last = send("école _% last", alpha);
  const transfer = store.handoffConversation({ fromConversationId: thread, taskId: alpha,
    sourceMessageIds: [shared.id], content: "École _% transferred" });
  const target = transfer.targetConversation.id;
  store.db.prepare("UPDATE messages SET created_at='2026' WHERE conversation_id=?").run(thread);
  const expected = [body.id, file.id, last.id].sort();
  const endpoint = "/api/conversations/" + thread + "/messages?roleId=two&";
  const base = endpoint + "taskId=" + alpha + "&";
  const filter = "taskQuery=" + encodeURIComponent("  éCOLE _%  ") + "&limit=2";
  const first = await get(base + filter);
  assert.deepEqual(first.messages.map((m: Message) => m.id), expected.slice(-2));
  assert.equal("messageIds" in first, false);
  assert.deepEqual(first.messagePage, { before: expected[1], after: expected[2], hasMore: true, hasNewer: false });
  const next = await get(base + filter + "&before=" + first.messagePage.before);
  assert.deepEqual(next.messages.map((m: Message) => m.id), expected.slice(0, 1));
  assert.deepEqual(next.messagePage, { before: expected[0], after: expected[0], hasMore: false, hasNewer: true });
  for (const cursor of [ordinary, different, hidden, unrelated, transfer.message]) {
    await get(base + filter + "&before=" + cursor.id, 404);
  }
  for (const term of ["file contents", "private-folder", "not searchable", "transferred", "a".repeat(256)]) {
    assert.deepEqual((await get(base + "taskQuery=" + encodeURIComponent(term))).messages, []);
  }
  const transferred = "/api/conversations/" + target + "/messages?taskId=" + alpha + "&roleId=two&taskQuery=";
  assert.deepEqual((await get(transferred + "PRIVATE_TITLE_71")).messages, []);
  const visible = await get(transferred + "transferred");
  assert.equal(visible.messages[0].id, transfer.message.id);
  assert.doesNotMatch(visible.messages[0].body, /PRIVATE_TITLE_71/);
  assert.deepEqual((await get(endpoint + "taskId=unknown&" + filter)).messages, []);
  await get(endpoint + filter, 400);
  for (const invalid of ["", "%20", "%00", "a".repeat(257), "x&taskQuery=y", "x&q=y", "x&seen=0",
    "x&after=id", "x&around=id", "x&question=y", "x&outline=1&before=id"]) {
    await get(base + "taskQuery=" + invalid, 400);
  }
  assert.deepEqual((await get(endpoint + "q=ordinary")).messageIds, [ordinary.id]);
});

test("task timeline matches the original graph and plan source filter without loading round details", async t => {
  const { store, get } = await fixture(t);
  const shared = store.sendMessage({ author: "user", body: "shared" });
  const alpha = taskWithPlan(store, "A", shared);
  const beta = taskWithPlan(store, "B", shared, ["one"]);
  const privateSource = store.sendMessage({ author: "owner", body: "private build", audience: ["one"] });
  const privateBuild = taskWithPlan(store, "private", privateSource, ["one"]);
  store.db.prepare("INSERT INTO direct_builds(id,project_id,conversation_id,message_id,role_id,candidate_id,task_id," +
    "round_id,state,created_at,updated_at) VALUES('private',?,'default',?,'one','candidate',?,?,'ready','2026','2026')")
    .run(store.projectId, privateSource.id, privateBuild.taskId, privateBuild.roundId);
  store.sendMessage({ author: "user", body: "visible", workTaskId: alpha.taskId });
  store.sendMessage({ author: "user", body: "restricted", workTaskId: beta.taskId });
  const old = store.sendMessage({ author: "user", body: "legacy review" });
  store.db.prepare("INSERT INTO development_rounds(id,project_id,plan_id,plan_version,plan_fingerprint,task_id,round_id," +
    "candidate_id,state,request_id,manifest_hash,manifest_json,created_at,updated_at) " +
    "VALUES ('id',?,'A',1,'fp',?,?,'candidate','verified','request','hash',?,'2026','2026')")
    .run(store.projectId, alpha.taskId, alpha.roundId, JSON.stringify({ reviewResultMessageId: old.id }));
  const reply = store.sendMessage({ author: "one", roleId: "one", body: "ambiguous answer" });
  const system = store.createDraftTask("system").id;
  store.db.prepare("UPDATE tasks SET container_kind='system_project_discussion' WHERE id=?").run(system);
  const round = store.createDraftRound(system, "discussion");
  store.db.prepare("INSERT INTO collaboration_discussions(id,project_id,request_id,trigger_message_id,task_id,round_id," +
    "candidate_id,participant_role_ids_json,visibility_json,max_turns,timeout_ms,total_time_ms,state,created_at,updated_at) " +
    "VALUES ('chat',?,?,?,?,?,'candidate','[]','[]',1,100,100,'completed','2026','2026')")
    .run(store.projectId, "chat-mention-disc:" + shared.id, shared.id, system, round.id);
  store.db.prepare("INSERT INTO collaboration_steps(id,discussion_id,project_id,step_index,role_id,role_kind,purpose,mode," +
    "request_id,result_message_id,state,created_at,updated_at) VALUES ('step','chat',?,0,'one','implementation','planning'," +
    "'start','chat-step',?,'succeeded','2026','2026')").run(store.projectId, reply.id);
  for (const roleId of [undefined, "one", "two"]) {
    const graph = buildProjection(store, { viewerRoleId: roleId });
    const plans = new CollaborationStore(store).listPlans(roleId);
    for (const taskId of [alpha.taskId, beta.taskId, privateBuild.taskId, "unknown"]) {
      const ids = Object.keys(graph.messageBindings).filter(id => graph.messageBindings[id].taskId === taskId);
      for (const plan of plans) if (plan.taskId === taskId && plan.sourceMessageId) ids.push(plan.sourceMessageId);
      const expected = store.listMessagePage({ conversationId: "default", roleId, messageIds: ids, limit: 16 });
      const scoped = taskTimelineMessageIds(store, taskId, "default", roleId);
      assert.deepEqual(store.listMessagePage({ conversationId: "default", roleId, messageIds: scoped, limit: 16 }), expected);
      assert.ok(!scoped.includes(reply.id));
      if (taskId === alpha.taskId) assert.ok(scoped.includes(old.id) && scoped.includes(shared.id));
      if (taskId !== alpha.taskId && roleId === "two") assert.deepEqual(scoped, []);
    }
  }
  const base = "/api/conversations/default/messages?taskId=" + alpha.taskId + "&roleId=two&taskQuery=";
  assert.deepEqual((await get(base + "ambiguous")).messages, []);
  assert.equal((await get(base + "legacy")).messages[0].id, old.id);
  // Exercise the shared-source branch both before and after adding rounds.
  taskWithPlan(store, "extra", shared);
  const queries = t.mock.method(store.db, "prepare");
  const count = () => {
    queries.mock.resetCalls();
    taskTimelineMessageIds(store, alpha.taskId, "default", "two");
    return queries.mock.callCount();
  };
  const before = count();
  for (let i = 0; i < 12; i++) taskWithPlan(store, "extra-" + i, shared);
  assert.equal(count(), before);
  queries.mock.restore();
  store.db.exec("DROP TABLE message_work_tasks");
  const restored = WorkspaceStore.open(store.root, { readOnly: true });
  try {
    const ids = taskTimelineMessageIds(restored, alpha.taskId, "default", "two");
    assert.deepEqual(restored.searchMessageIds("default", "legacy", "two", ids), [old.id]);
  } finally { restored.close(); }
});

test("project search keeps snippets short, orders by insertion and never returns archived threads", async t => {
  const { store, get } = await fixture(t);
  const search = "/api/conversations/messages/search?q=clip";
  const thread = store.createConversation({ title: "昨天" });
  const initial = store.sendMessage({ author: "owner", body: "İ".repeat(200) + "📝clip " + "🖼".repeat(100) });
  const dead = store.sendMessage({ author: "owner", body: "clip 归档内容", conversationId: thread.id });
  assert.equal((await get(search)).hits[0].id, dead.id);
  store.deleteConversation(thread.id);
  const data = await get(search);
  assert.equal(data.hits.length, 1);
  assert.equal(data.hits[0].id, initial.id);
  assert.match(data.hits[0].snippet, /^…İİİİ📝clip 🖼+…$/u);
  assert.ok(data.hits[0].snippet.length < 130);
  assert.equal(data.more, false);
  assert.deepEqual((await get(search + "&before=" + dead.id)).hits, []);
});

test("conversation outline only returns visible requests and uses the same cursor order as history", async t => {
  const { store, get } = await fixture(t);
  const prompts = Array.from({ length: 34 }, (_, i) =>
    store.sendMessage({ author: i % 2 ? "user" : "owner", body: "第" + i + "个问题" }));
  const quote = store.sendMessage({ author: "owner", body: "> 编者的原文\n> 第二行\n\n实际的问题" });
  const hidden = store.sendMessage({ author: "owner", body: "限制内容", audience: ["one"] });
  store.sendMessage({ author: "system", body: "系统通知" });
  store.sendMessage({ author: "user", body: "[方案评审] 附录 (v1)\n审核要求" });
  store.sendMessage({ author: "owner", body: "【来自「前言」的会话流转】\n摘要" });
  const last = store.sendMessage({ roleId: "two", author: "two", body: "独立审核意见" });
  const other = store.createConversation({ title: "其他" });
  const foreign = store.sendMessage({ conversationId: other.id, author: "owner", body: "其他提问" });
  // The database order of ties must match the timeline's (created_at, id).
  store.db.prepare("UPDATE messages SET created_at='2024' WHERE id IN (SELECT value FROM json_each(?))")
    .run(JSON.stringify(prompts.map(m => m.id)));
  store.db.prepare("UPDATE messages SET created_at='2030' WHERE id=?").run(last.id);
  const route = "/api/conversations/default/messages?outline=1&roleId=two&before=";
  const page = await get(route + last.id);
  assert.equal(page.more, true);
  assert.equal(page.questions.length, 24);
  assert.deepEqual(page.questions.at(-1), { id: quote.id, label: "实际的问题", private: false });
  const earlier = await get(route + page.questions[0].id);
  assert.equal(earlier.more, false);
  assert.deepEqual([...earlier.questions, ...page.questions].map(q => q.id),
    [...prompts.map(m => m.id).sort(), quote.id]);
  const owner = await get("/api/conversations/default/messages?outline=1&before=" + last.id);
  assert.ok(owner.questions.some((q: { id: string; private: boolean }) => q.id === hidden.id && q.private));
  for (const cursor of [hidden.id, foreign.id, "absent"]) await get(route + cursor, 404);
  await get(route + last.id + "&viewerRoleId=owner", 403);
  await get(route + last.id + "&taskId=second", 400);
  await get(route + last.id + "&q=secret", 400);
  const restored = WorkspaceStore.open(store.root, { readOnly: true });
  try {
    assert.deepEqual(restored.earlierQuestions("default", last.id, "two")?.questions, page.questions);
  } finally { restored.close(); }
});

test("question filter searches only accessible requests, with bounded pages and strict filters", async t => {
  const { store, get } = await fixture(t);
  const search = "/api/conversations/default/messages?outline=1&roleId=two&question=";
  const requests = Array.from({ length: 25 }, (_, i) =>
    store.sendMessage({ author: i % 2 ? "owner" : "user", body: "主题 ALPha " + i }));
  const late = store.sendMessage({ author: "owner", body: "İ".repeat(400) + "📝alpha " + "🖼".repeat(100) });
  const short = store.sendMessage({ author: "user", body: "第17节 · 离线时能不能保留琥珀色批注？" });
  const hidden = store.sendMessage({ author: "owner", body: "alpha 私密", audience: ["one"] });
  const other = store.createConversation({ title: "另一个对话" });
  const foreign = store.sendMessage({ conversationId: other.id, author: "owner", body: "alpha 其他" });
  store.sendMessage({ author: "system", body: "alpha 系统提示" });
  store.sendMessage({ author: "owner", body: "> alpha 引用\n\n新的问题" });
  store.sendMessage({ author: "owner", body: "[方案评审] 附录 (v4)\nalpha" });
  store.sendMessage({ author: "owner", body: "【来自「alpha」的会话流转】\n摘要" });
  store.sendMessage({ roleId: "two", author: "two", body: "alpha 回答" });
  store.db.prepare("UPDATE messages SET created_at='2030' WHERE id=?").run(late.id);
  const first = await get(search + "alpha");
  assert.equal(first.questions.length, 24);
  assert.equal(first.more, true);
  assert.equal(first.questions.at(-1).id, late.id);
  assert.match(first.questions.at(-1).label, /^…İİİİ📝alpha 🖼+…$/u);
  const next = await get(search + "ALPHA&before=" + first.questions[0].id);
  assert.equal(next.more, false);
  assert.deepEqual([...next.questions, ...first.questions].map(q => q.id).sort(),
    [...requests.map(m => m.id), late.id].sort());
  for (const item of first.questions) assert.deepEqual(Object.keys(item).sort(), ["id", "label", "private"]);
  assert.deepEqual((await get(search + "nothing")).questions, []);
  assert.deepEqual((await get(search + encodeURIComponent("琥珀色"))).questions,
    [{ id: short.id, label: short.body, private: false }]);
  assert.deepEqual((await get(search + encodeURIComponent("新的问题"))).questions.map((q: { label: string }) => q.label), ["新的问题"]);
  assert.deepEqual((await get(search.replace("roleId=two&", "") + encodeURIComponent("私密"))).questions,
    [{ id: hidden.id, label: "alpha 私密", private: true }]);
  for (const id of [foreign.id, hidden.id, "absent"]) await get(search + "alpha&before=" + id, 404);
  for (const bad of ["", "%00", "%20", "a".repeat(257), "a&question=b", "a&taskId=123", "a&q=b", "a&after=x",
    "a&around=x", "a&seen=0", "a&limit=1", "a&before=1&around=2"]) await get(search + bad, 400);
  await get(search.replace("outline=1&", "") + "alpha", 400);
  await get(search.replace("outline=1", "outline=0") + "alpha", 400);
  await get(search + "alpha&viewerRoleId=owner", 403);
});

test("read-only legacy default outline tolerates missing conversation and agent columns", async t => {
  const { store } = await fixture(t);
  const start = store.sendMessage({ author: "user", body: "最初的问题" });
  const end = store.sendMessage({ author: "system", body: "结束" });
  store.db.prepare("UPDATE messages SET created_at='2024' WHERE id=?").run(start.id);
  store.db.exec("DROP INDEX messages_by_conversation_time; ALTER TABLE messages DROP COLUMN conversation_id;");
  store.db.exec("ALTER TABLE messages DROP COLUMN agent_session_id; ALTER TABLE messages DROP COLUMN agent_turn_id;");
  const legacy = WorkspaceStore.open(store.root, { readOnly: true });
  try {
    assert.deepEqual(legacy.earlierQuestions("default", end.id)?.questions,
      [{ id: start.id, label: "最初的问题", private: false }]);
    assert.equal(legacy.earlierQuestions("other", end.id), null);
    assert.deepEqual(legacy.earlierQuestions("default", undefined, undefined, "问题")?.questions,
      [{ id: start.id, label: "最初的问题", private: false }]);
    assert.equal(legacy.listMessagePage({ conversationId: "default", around: start.id, limit: 8 })?.messages[0].id, start.id);
  } finally { legacy.close(); }
});
