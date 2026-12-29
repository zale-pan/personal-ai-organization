import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { conversationTaskChoices } from "../../apps/web/src/components/TaskChoice.tsx";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1350, height: 830 } });

async function withWorkspace(page: Page, run: () => Promise<void>, mixedMembers = false, seed?: (store: WorkspaceStore) => void) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "composer-"));
  const store = WorkspaceStore.initialize(root, "Composer Demo", []);
  store.addRole({ id: "impl", name: "Implementation", kind: "implementation", agentConfig: "none", backend: "none" });
  store.addRole({ id: "review", name: "校对员", kind: "review", agentConfig: "none", backend: "none" });
  if (mixedMembers) {
    store.addRole({ id: "api", name: "云端", kind: "review", backend: "deepseek-api",
      provider: "deepseek-official", model: "deepseek-flash" });
    store.addRole({ id: "local", name: "本地", kind: "review", backend: "codex-app-server" });
  }
  store.createConversation({ title: "其他对话" });
  seed?.(store);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "composer-synthetic";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await expect(page.getByTestId("message-body")).toBeEnabled();
    await run();
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

function seedTaskChat(store: WorkspaceStore) {
  writeFileSync(join(store.root, "index.ts"), "const x = 1;");
  store.renameConversation("default", "阅读列表");
  store.sendMessage({ conversationId: "default", author: "owner", body: "检查可用性" });
}

async function addTask(page: Page, title: string) {
  const cards = page.getByTestId("plan-card");
  const count = await cards.count();
  await page.locator(".msg-action-bar").getByRole("button", { name: "整理为方案", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "整理为方案" });
  if (count) await editor.getByLabel("归属任务").selectOption("");
  await editor.getByLabel("目标", { exact: true }).fill(title);
  await editor.getByLabel("文件路径 1").fill("index.ts");
  await editor.getByLabel("验收条件", { exact: true }).fill("保留已有内容");
  await editor.getByRole("button", { name: "保存方案", exact: true }).click();
  await expect(cards).toHaveCount(count + 1);
  const choice = page.getByLabel("当前任务", { exact: true });
  return (await choice.locator("option").filter({ hasText: title }).getAttribute("value"))!;
}

test("composer task targets stay pinned as links change, and missing targets block send and plan", async ({ page }) => {
  test.setTimeout(60_000);
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const picker = page.getByLabel("当前任务", { exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("阅读列表", { exact: true }).click();
    await field.fill("没有归属的原稿");
    const first = await addTask(page, "主屏排版");
    await expect(picker).toHaveValue("");
    await picker.selectOption(first);
    await picker.selectOption("");
    await field.fill("继续作为普通消息");
    await field.blur();
    await expect.poll(async () => page.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith("pa_composer_draft:"))
      .some(key => JSON.parse(localStorage.getItem(key)!).workTaskId === ""))).toBeTruthy();
    await page.reload();
    await nav.getByText("阅读列表", { exact: true }).click();
    await expect(field).toHaveValue("继续作为普通消息");
    await expect(picker).toHaveValue("");
    await field.fill("");
    await expect(picker).toHaveValue("");
    await field.blur();
    await expect.poll(async () => page.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith("pa_composer_draft:")).length)).toBe(0);
    await page.reload();
    await nav.getByText("阅读列表", { exact: true }).click();
    await expect(picker).toHaveValue(first);
    await field.fill("这条只发给主屏排版");
    const second = await addTask(page, "无障碍设计");
    await expect(picker).toHaveValue(first);
    await expect(page.locator(".studio-inspector .at-summary")).toContainText("主屏排版");
    await expect(page.locator('[data-current-work="true"]')).toContainText("主屏排版");
    await page.reload();
    await nav.getByText("阅读列表", { exact: true }).click();
    await expect(picker).toHaveValue(first);
    await expect(field).toHaveValue("这条只发给主屏排版");
    await field.fill("");
    await expect(picker).toHaveValue(first);
    await field.fill("这条只发给主屏排版");
    await button("更多操作").click();
    await page.locator(".composer-plan").click();
    const plan = page.getByRole("dialog", { name: "整理为方案" });
    await expect(plan.getByLabel("归属任务")).toHaveValue(first);
    await page.route("**/api/state*", async route => {
      const response = await route.fetch();
      const state = await response.json();
      if (state.graph?.taskConversations) delete state.graph.taskConversations[first];
      await route.fulfill({ response, json: state });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(plan.getByRole("alert")).toContainText("这个任务已不可用");
    await expect(plan.getByRole("button", { name: "保存方案" })).toBeDisabled();
    await plan.getByLabel("归属任务").selectOption(second);
    await expect(plan.getByRole("button", { name: "保存方案" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(field).toHaveValue("这条只发给主屏排版");
    await expect(page.getByRole("alert").filter({ hasText: "草稿原来的任务已不可用" })).toBeVisible();
    await expect(send).toBeDisabled();
    // Parking is still safe even though creating a plan is blocked.
    await button("更多操作").click();
    await expect(button("暂存草稿")).toBeEnabled();
    await expect(page.locator(".composer-plan")).toHaveCount(0);
    await page.keyboard.press("Escape");
    const calls: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/messages")) calls.push(request.postDataJSON().workTaskId);
    });
    await field.press("Enter");
    await picker.selectOption(second);
    await expect(field).toHaveValue("这条只发给主屏排版");
    // The post-send refresh should reach the actual server. Do not leave a
    // route.fetch in flight while this isolated workspace is closing.
    await page.unrouteAll({ behavior: "wait" });
    const saved = page.waitForResponse(response => response.url().endsWith("/api/messages") && response.request().method() === "POST");
    await send.click();
    expect((await saved).ok()).toBeTruthy();
    await expect.poll(() => calls).toEqual([second]);
  }, false, seedTaskChat);
});

test("parked drafts isolate a side message from the sole task, quote, mention and file across swaps and reload", async ({ page }) => {
  await withWorkspace(page, async () => {
    const nav = page.getByLabel("对话列表", { exact: true });
    const visit = (title: string) => nav.getByText(title, { exact: true }).click();
    const field = page.getByTestId("message-body");
    const picker = page.getByLabel("当前任务", { exact: true });
    const quote = page.getByLabel("引用内容", { exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const file = { name: "outline.md", mimeType: "text/plain", buffer: Buffer.from("private-bytes") };
    await visit("阅读列表");
    const task = await addTask(page, "整理章节");
    await expect(picker).toHaveValue(task);
    await field.fill("请看大纲 @校");
    await field.press("Enter");
    await expect(field).toHaveValue("请看大纲 @校对员 ");
    await button("引用").first().click();
    await expect(quote).toHaveValue("检查可用性");
    await page.getByLabel("attachment", { exact: true }).setInputFiles(file);
    await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 4, "backward"));
    await field.dispatchEvent("keydown", { key: "s", ctrlKey: true, isComposing: true });
    await field.dispatchEvent("keydown", { key: "s", ctrlKey: true, repeat: true });
    await expect(field).toHaveValue("请看大纲 @校对员 ");
    await button("更多操作").click();
    await button("暂存草稿").click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("");
    await expect(picker).toHaveValue("");
    await expect(quote).toHaveCount(0);
    await expect(button("移除 校对员")).toHaveCount(0);
    await expect(button("移除附件 outline.md")).toHaveCount(0);
    await field.fill("几点开会？");
    await visit("其他对话");
    await expect(button("切换草稿")).toHaveCount(0);
    await visit("阅读列表");
    await expect(field).toHaveValue("几点开会？");
    await button("切换草稿").click();
    await expect(button("移除附件 outline.md")).toBeVisible();
    await expect(picker).toHaveValue(task);
    await expect(quote).toHaveValue("检查可用性");
    const caret = () => field.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.selectionDirection]);
    expect(await caret()).toEqual([1, 4, "backward"]);
    await field.press("Control+s");
    await expect(field).toHaveValue("几点开会？");
    const post = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/api/messages"));
    await field.press("Enter");
    const payload = (await post).postDataJSON();
    expect(payload).toMatchObject({ body: "几点开会？", mentions: [], attachments: [], mode: "plan" });
    expect(payload.workTaskId).toBeUndefined();
    await expect(button("继续草稿")).toBeVisible();
    await expect(picker).toHaveValue("");
    await expect(page.locator(".msg-user-body").filter({ hasText: "几点开会？" })).toBeVisible();
    await page.reload();
    await visit("阅读列表");
    await expect(picker).toHaveValue("");
    await button("继续草稿").click();
    await expect(field).toHaveValue("请看大纲 @校对员 ");
    expect(await caret()).toEqual([1, 4, "backward"]);
    await expect(picker).toHaveValue(task);
    await expect(quote).toHaveValue("检查可用性");
    await expect(button("移除 校对员")).toBeVisible();
    await expect(page.locator(".draft-attachments")).toContainText("outline.md");
    await expect(button("发送")).toBeDisabled();
    await page.getByLabel("attachment", { exact: true }).setInputFiles(file);
    await expect(button("发送")).toBeEnabled();
    await expect(button("移除附件 outline.md")).toBeVisible();
  }, false, seedTaskChat);
});

test("parked drafts require an explicit mode choice and Ctrl+. only changes the active draft", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const mode = page.getByRole("radiogroup", { name: "工作模式切换" });
    const hint = page.locator(".composer-mode-check");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const sent: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/messages")) sent.push(request.postDataJSON().mode);
    });
    await field.fill("先讨论设计");
    await field.press("Control+s");
    await field.fill("临时修改");
    await field.press("Control+.");
    await expect(mode.getByRole("radio", { name: "快速修改" })).toBeChecked();
    await expect(mode).toHaveAttribute("aria-busy", "false");
    await expect(hint).toHaveCount(0);
    await field.press("Control+s");
    await expect(field).toHaveValue("先讨论设计");
    await expect(hint).toContainText("请先选择「讨论」或「快速修改」");
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await field.press("Control+.");
    await expect(send).toBeEnabled();
    await field.press("Control+s");
    await expect(field).toHaveValue("临时修改");
    await expect(hint).toContainText("请先选择「讨论」或「快速修改」");
    await expect(send).toBeDisabled();
    await mode.getByRole("radio", { name: "讨论" }).click();
    await expect(send).toBeEnabled();
    expect(sent).toEqual([]);
  });
});

test("task search switches only on confirmation and cancels stale attachment reads", async ({ page }, info) => {
  test.setTimeout(60_000);
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const picker = page.getByLabel("当前任务", { exact: true });
    const search = page.getByRole("combobox", { name: "搜索当前对话的任务" });
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("阅读列表", { exact: true }).click();
    const first = await addTask(page, "主屏排版");
    const second = await addTask(page, "无障碍设计");
    const third = await addTask(page, "书签同步");
    await expect(picker).toHaveValue("");
    const enterFromBoard = async (title: string) => {
      await page.getByRole("button", { name: "项目任务", exact: true }).click();
      const row = page.locator("article[data-work-id]").filter({ hasText: title }).first();
      await row.locator(".at-title button").click();
      await row.locator("[data-board-chat]").click();
      await expect(field).toBeEnabled();
    };
    await picker.selectOption(first);
    await enterFromBoard("无障碍设计");
    await expect(picker).toHaveValue(second);
    await expect(page.locator(".studio-inspector .at-summary")).toContainText("无障碍设计");
    await picker.selectOption(third);
    await expect(page.locator(".studio-inspector .at-summary")).toContainText("书签同步");
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(picker).toHaveCount(0);
    await nav.getByText("阅读列表", { exact: true }).click();
    await expect(picker).toHaveValue(third);
    await field.fill("书签同步的草稿");
    await enterFromBoard("无障碍设计");
    await expect(field).toHaveValue("书签同步的草稿");
    await expect(picker).toHaveValue(third);
    await field.fill("");
    await expect(picker).toHaveValue(third);
    await enterFromBoard("主屏排版");
    await expect(picker).toHaveValue(first);
    await field.fill("保持这份稿件");
    await field.press("Alt+j");
    await expect(page.locator(".task-chooser-status")).toHaveCount(0);
    await search.fill("无障碍");
    await search.press("Escape");
    await expect(field).toBeFocused();
    await expect(picker).toHaveValue(first);
    await field.press("Alt+j");
    await search.fill("无障碍");
    await search.press("Enter");
    await expect(picker).toHaveValue(second);
    await expect(field).toBeFocused();
    await field.dispatchEvent("keydown", { key: "Enter", repeat: true, bubbles: true });
    await expect(field).toHaveValue("保持这份稿件");
    await expect(page.locator(".studio-inspector .at-summary")).toContainText("无障碍设计");
    await expect(page.locator('[data-current-work="true"]')).toContainText("无障碍设计");
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(field).toHaveValue("");
    await expect(picker).toHaveCount(0);
    await nav.getByText("阅读列表", { exact: true }).click();
    await expect(picker).toHaveValue(second);
    const calls: string[] = [];
    page.on("request", r => { if (r.url().endsWith("/api/messages")) calls.push(r.url()); });
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("draft")
    });
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function() {
        await new Promise<void>(resolve => window.addEventListener("resume", () => resolve(), { once: true }));
        return read.call(this);
      };
    });
    await field.press("Enter");
    await picker.selectOption(first);
    await picker.selectOption(second);
    await page.evaluate(() => window.dispatchEvent(new Event("resume")));
    await expect(page.locator(".composer-status-row")).toContainText("原消息未发送");
    await expect(page.getByRole("button", { name: "移除附件 draft.txt" })).toBeVisible();
    await expect(field).toHaveValue("保持这份稿件");
    expect(calls).toEqual([]);
    await page.getByRole("button", { name: "搜索并切换任务" }).click();
    await expect(search).toBeFocused();
    await page.screenshot({ path: info.outputPath("task-search.png") });
    await page.setViewportSize({ width: 320, height: 620 });
    const dialog = page.getByRole("dialog", { name: "切换当前任务" });
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await search.fill("找不到");
    await search.press("Enter");
    await expect(dialog).toBeVisible();
    await search.fill("主屏");
    await search.press("Enter");
    await expect(picker).toHaveValue(first);
    expect(await page.locator(".composer-task-choice").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(calls).toEqual([]);
  }, false, seedTaskChat);
});

test("task choices shorten only generated titles before disambiguating, keeping the original task and search text", () => {
  const raw = "Direct Build: 导出标题去掉首尾空白 只改 title.cjs";
  const nodes = [
    { kind: "task", id: "same01", label: raw },
    { kind: "task", id: "same02", label: "导出标题去掉首尾空白" },
    { kind: "task", id: "manual", label: "Direct Build: 手写任务名" },
    { kind: "task", id: "private", label: "私密快速修改" },
  ];
  const work = [{ kind: "direct" as const, id: "quick", taskId: "same01", title: "阅读列表",
    group: "done" as const, label: "已转返修", detail: "", conversations: ["default"], updatedAt: "" }];
  const build = { id: "quick", taskId: "same01", conversationId: "default", messageId: "source", supersededByPlanId: "p",
    projectId: "test", roleId: "dev", roleName: "实施", candidateId: "c", roundId: "r", jobId: null, state: "ready" as const,
    summaryMessageId: null, errorMessage: null, changedFilesCount: 0, files: [], createdAt: "", updatedAt: "" };
  const choices = (conversationId?: string) => conversationTaskChoices(
    nodes, [...work, { ...work[0], id: "hidden", taskId: "private" }], new Map([["quick", "manual"]]), {
      graph: { nodes, edges: [] }, directBuilds: [build, { ...build, id: "hidden", taskId: "private" }],
      messages: conversationId ? [{ id: "source", conversationId, author: "owner", roleId: null, attachments: [],
        body: "导出标题去掉首尾空白\n只改 title.cjs\n不应扩展到标题之外" }] : [],
    });
  const options = choices("default");
  expect(options.map(t => [t.id, t.label])).toEqual([
    ["same01", "导出标题去掉首尾空白 · same01"], ["same02", "导出标题去掉首尾空白 · same02"],
    ["manual", "Direct Build: 手写任务名"], ["private", "私密快速修改"],
  ]);
  expect(options[0].searchText).toBe(raw);
  expect(options[2].status).toBe("已转返修");
  expect(options[3].searchText).toBeUndefined();
  expect(choices()[0].label).toBe("导出标题去掉首尾空白 只改 title.cjs");
  expect(choices("another")[0].label).toBe("导出标题去掉首尾空白 只改 title.cjs");
  expect(nodes[0].label).toBe(raw);
});

test("task lookup uses conversation names and the same priorities as the inspector", async ({ page }, info) => {
  await withWorkspace(page, async () => {
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("阅读列表", { exact: true }).click();
    const first = await addTask(page, "阅读进度同步");
    // Keep one real draft and simulate the other visible status projections.
    await page.route("**/api/state*", async route => {
      const response = await route.fetch();
      const state = await response.json();
      const graph = state.graph;
      const source = graph.nodes.find((task: {id: string}) => task.id === first);
      const item = state.workSummary.find((work: {taskId: string}) => work.taskId === first);
      for (const [id, label, status] of [
        ["outside", "阅读进度同步", ""], ["aaaa01", "同名任务", "审核方案中"],
        ["aaaa02", "同名任务", "待批准"], ["local", "标题 · abcdef", "待验收"],
        ["test", "导出笔记", "待实施"], ["book", "导入书籍", "已驳回或放弃"],
        ["view", "尝试新主题", "待修正"], ["unknown", "恢复上次退出位置", ""],
      ]) {
        graph.nodes.push({ ...source, id, label });
        graph.taskConversations[id] = id === "outside" ? ["other"] : graph.taskConversations[first];
        if (status) state.workSummary.push({ ...item, id, taskId: id, title: label, label: status });
      }
      state.workSummary.push({ ...item, id: "older", label: "已采纳" });
      await route.fulfill({ response, json: state });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const picker = page.getByLabel("当前任务", { exact: true });
    await expect(picker.locator("option")).toHaveCount(9);
    await page.getByRole("button", { name: "搜索并切换任务" }).click();
    const popup = page.getByRole("dialog", { name: "切换当前任务" });
    const rows = popup.getByRole("option");
    await expect(rows).toHaveCount(9);
    await expect(rows.nth(1)).toHaveAccessibleName("阅读进度同步 方案草稿");
    await expect(rows.nth(2)).toHaveAccessibleName("同名任务 · aaaa01 审核方案中");
    await expect(rows.nth(3)).toHaveAccessibleName("同名任务 · aaaa02 待批准");
    await expect(rows.nth(4)).toHaveAccessibleName("标题 · abcdef 待验收");
    await expect(rows.last()).toHaveAccessibleName("恢复上次退出位置");
    await expect(rows.last()).toBeInViewport({ ratio: 1 });
    expect(await rows.first().locator("span").evaluate(el => getComputedStyle(el).fontWeight)).toBe("400");
    await page.screenshot({ path: info.outputPath("task-states.png") });
    await popup.getByRole("combobox").fill("同名");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(picker).toHaveValue("aaaa02");
    await expect(page.locator(".studio-inspector .at-summary")).toContainText("待批准");
    await page.unrouteAll({ behavior: "wait" });
  }, false, seedTaskChat);
});

test("task messages keep adjacent replies distinct, page back and preserve the current draft", async ({ page }, info) => {
  let db!: WorkspaceStore;
  await withWorkspace(page, async () => {
    const chat = page.getByLabel("对话列表", { exact: true }).getByText("阅读列表", { exact: true });
    await chat.click();
    const a = await addTask(page, "书签同步");
    const b = await addTask(page, "无障碍设计");
    const reply = (workTaskId: string, body: string) => db.sendMessage({
      author: "impl", roleId: "impl", conversationId: "default", workTaskId, body,
    }).id;
    db.sendMessage({ author: "owner", conversationId: "default", workTaskId: a, body: "书签怎么合并？" });
    const early = reply(a, "先保留本地书签");
    reply(a, "# 标题截断｜白鹭三号\n**测试规则**：`count ** 2`，保留 #12");
    db.sendMessage({ author: "owner", conversationId: "default", workTaskId: a, body: "# 原文 **不改写**" });
    for (let i = 0; i < 16; ++i) reply(a, "检查同步记录 " + i);
    for (let i = 0; i < 130; ++i) db.sendMessage({ author: "owner", conversationId: "default", body: "往来 " + i });
    const lastA = reply(a, "同步完成");
    const firstB = reply(b, "开始检查键盘操作");
    const lastB = reply(b, "键盘测试通过");
    const back = reply(a, "本地书签已保留");
    for (let i = 0; i < 12; ++i) db.sendMessage({ author: "owner", conversationId: "default", body: "其他消息 " + i });
    const row = (id: string) => page.locator('[data-entry-id="msg:' + id + '"]');
    await page.reload();
    await chat.click();
    await expect(row(lastA).locator(".message-task-name")).toHaveText("书签同步");
    await expect(row(firstB).locator(".message-task-name")).toHaveText("无障碍设计");
    await expect(row(lastB).locator(".is-grouped")).toHaveCount(1);
    await expect(row(lastB).locator(".message-task-name")).toHaveCount(0);
    await expect(row(early)).toHaveCount(0);
    const picker = page.getByLabel("当前任务", { exact: true });
    const field = page.getByTestId("message-body");
    await picker.selectOption(b);
    await field.fill("继续检查焦点");
    await row(back).evaluate(el => el.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: info.outputPath("task-breaks.png") });
    await row(back).locator(".message-task-name").click();
    const dialog = page.getByRole("dialog", { name: "本任务消息 · 书签同步" });
    await expect(dialog.getByText("本地书签已保留")).toBeVisible();
    await expect(dialog.getByText("键盘测试通过")).toHaveCount(0);
    await dialog.getByRole("button", { name: "更早" }).click();
    await expect(dialog.getByText("书签怎么合并？")).toBeVisible();
    await expect(dialog.getByText("标题截断｜白鹭三号 测试规则：count ** 2，保留 #12", { exact: true })).toBeVisible();
    await expect(dialog.getByText("# 原文 **不改写**", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("task-messages.png") });
    await dialog.getByText("先保留本地书签").click();
    await expect(row(early)).toBeInViewport();
    await expect(picker).toHaveValue(b);
    await expect(field).toHaveValue("继续检查焦点");
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect(row(back)).toBeInViewport();
    await page.setViewportSize({ width: 360, height: 720 });
    await page.getByRole("button", { name: "本任务消息", exact: true }).click();
    const other = page.getByRole("dialog", { name: "本任务消息 · 无障碍设计" });
    const latest = other.getByRole("button").filter({ hasText: "键盘测试通过" });
    await expect(latest).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(latest).toBeFocused();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await page.screenshot({ path: info.outputPath("task-messages-narrow.png") });
    await page.keyboard.press("Escape");
    await expect(other).toHaveCount(0);
    await expect(field).toHaveValue("继续检查焦点");
  }, false, store => { db = store; seedTaskChat(store); });
});

test("task message search filters the whole task, locates deep matches and keeps draft and keyboard focus local", async ({ page }, info) => {
  let db!: WorkspaceStore;
  await withWorkspace(page, async () => {
    const chat = page.getByLabel("对话列表", { exact: true }).getByText("阅读列表", { exact: true });
    await chat.click();
    const a = await addTask(page, "书签同步");
    const b = await addTask(page, "无障碍设计");
    const reply = (workTaskId: string, body: string) => db.sendMessage({
      author: "impl", roleId: "impl", conversationId: "default", workTaskId, body,
    });
    const old = reply(a, "合并记录。\n\n".repeat(42) + "仅在 **Merge(42)** 时更新。\n\n" + "后续记录。\n\n".repeat(42));
    reply(a, "检查上一段冲突。\n\n本项签收代号为**栖湖白鹭**。最后检查标题顺序。\n\n### 14 · 下一段");
    reply(a, "### 15 · 蓝色书签\n\n确认这一段的记录。");
    reply(a, "~~~txt\n### 示例代码 **保留**\n~~~");
    db.sendMessage({ author: "owner", workTaskId: a, conversationId: "default", body: "# 用户原文 **保留**" });
    db.sendMessage({ author: "user", workTaskId: a, conversationId: "default", body: "[方案评审] 已发送 (v1)\n内部生成指令" });
    const file = db.sendMessage({ author: "owner", workTaskId: a, conversationId: "default", body: "查看附件",
      attachments: [{ name: "备份".repeat(19) + "归档(8).TXT", mime: "text/plain", bytes: Buffer.from("附件正文不可查") }] });
    for (let i = 0; i < 18; ++i) reply(a, "回查批次 " + i);
    for (let i = 0; i < 110; ++i) db.sendMessage({ author: "owner", conversationId: "default", body: "其他记录 " + i });
    reply(b, "无障碍设计中也有 Merge(42) 和回查批次");
    const near = reply(a, "等我核对后再开始");
    for (let i = 0; i < 10; ++i) db.sendMessage({ author: "owner", conversationId: "default", body: "其他项目描述 " + i });
    await page.reload();
    await chat.click();
    const picker = page.getByLabel("当前任务", { exact: true });
    const field = page.getByTestId("message-body");
    const row = (id: string) => page.locator('[data-entry-id="msg:' + id + '"]');
    await picker.selectOption(a);
    await field.fill("这条草稿暂时不发");
    await row(near.id).evaluate(el => el.scrollIntoView({ block: "center" }));
    await expect(row(old.id)).toHaveCount(0);
    const open = page.getByRole("button", { name: "本任务消息", exact: true });
    const dialog = page.getByRole("dialog", { name: "本任务消息 · 书签同步" });
    const input = dialog.getByRole("searchbox", { name: "搜索本任务消息" });
    const items = dialog.locator(".task-message");
    const requests: string[] = [];
    const unexpected: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let fail = true;
    page.on("request", request => {
      const { pathname, searchParams } = new URL(request.url());
      const query = searchParams.get("taskQuery");
      if (query) requests.push(query);
      if (pathname.includes("/api/objects/") || (request.method() === "POST" && pathname.endsWith("/messages"))) {
        unexpected.push(pathname);
      }
    });
    await page.route("**/api/conversations/default/messages?*", async route => {
      const query = new URL(route.request().url()).searchParams.get("taskQuery");
      if (query === "核对") await gate;
      if (query === "等我" && fail) {
        fail = false;
        await route.fulfill({ status: 503, json: { error: "offline" } });
      } else await route.continue();
    });
    await open.click();
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("maxlength", "256");
    await expect(items).toHaveCount(16);
    await input.dispatchEvent("compositionstart");
    await input.fill("hui");
    await input.press("Enter");
    await page.waitForTimeout(220);
    expect(requests).toEqual([]);
    await input.fill("回查批次");
    await input.dispatchEvent("compositionend");
    await expect(items.locator("mark")).toHaveCount(16);
    await expect(items.first()).toContainText("回查批次 17");
    await dialog.getByRole("button", { name: "更早" }).click();
    await expect(items).toHaveCount(2);
    await expect(items.last()).toContainText("回查批次 0");
    await expect(input).toHaveValue("回查批次");
    await input.press("ArrowDown");
    await expect(items.first()).toBeFocused();
    await page.keyboard.press("Control+f");
    await expect(input).toBeFocused();
    expect(await input.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart!, el.selectionEnd!))).toBe("回查批次");
    await input.fill("附件正文不可查");
    await expect(dialog.getByText("没有匹配的消息")).toBeVisible();
    await expect(dialog.getByText("较新")).toHaveCount(0);
    await input.fill("等我");
    await dialog.getByRole("button", { name: "重试" }).click();
    await expect(items).toHaveCount(1);
    await input.fill("栖湖白鹭");
    await expect(items.locator("mark")).toHaveText("栖湖白鹭");
    await expect(items.first().locator(":scope > span:last-child")).toHaveText("本项签收代号为栖湖白鹭。最后检查标题顺序。");
    await input.fill("蓝色书签");
    await expect(items.locator("mark")).toHaveText("蓝色书签");
    await expect(items.first()).not.toContainText("###");
    await input.fill("示例代码");
    await expect(items.first()).toContainText("### 示例代码 **保留**");
    await input.fill("用户原文");
    await expect(items.first()).toContainText("# 用户原文 **保留**");
    await input.fill("内部生成指令");
    await expect(items.first()).toContainText("已发送");
    await expect(items.first()).not.toContainText("内部生成指令");
    const pending = page.waitForRequest(r => new URL(r.url()).searchParams.get("taskQuery") === "核对");
    await input.fill("核对");
    await input.press("Enter");
    await pending;
    await input.fill("merge(42)");
    release();
    await expect(items).toHaveCount(1);
    await expect(items.locator("mark")).toHaveText("Merge(42)");
    await expect(items.first()).toContainText("仅在");
    const contrast = () => items.locator("mark").first().evaluate(el => {
      const { color, backgroundColor } = getComputedStyle(el);
      const luminance = (rgb: string) => rgb.match(/\d+/g)!.slice(0, 3).reduce((sum, channel, index) => {
        const n = Number(channel) / 255;
        return sum + [0.2126, 0.7152, 0.0722][index] * (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
      }, 0);
      const light = luminance(color), dark = luminance(backgroundColor);
      return (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
    });
    expect(await contrast()).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: info.outputPath("task-search.png") });
    await input.press("Escape");
    await expect(input).toHaveValue("");
    await input.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".at-search")).toHaveCount(0);
    await open.click();
    await input.fill("merge(42)");
    await input.press("Enter");
    await expect(row(old.id)).toHaveClass(/at-highlighted/);
    await expect.poll(() => page.evaluate(() => {
      const hit = CSS.highlights.get("atelier-message")?.values().next().value;
      const box = document.querySelector(".stream-scroll")!.getBoundingClientRect();
      const rect = (hit as Range | undefined)?.getBoundingClientRect();
      return rect && rect.top >= box.top && rect.bottom <= box.bottom ? hit?.toString() : "";
    })).toBe("Merge(42)");
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect(row(near.id)).toBeInViewport();
    await expect.poll(() => page.evaluate(() => CSS.highlights.has("atelier-message"))).toBe(false);
    await page.getByTitle("切换到浅色主题").click();
    await page.setViewportSize({ width: 360, height: 720 });
    await open.click();
    await input.fill("归档(8).txt");
    await expect(items.locator("mark")).toHaveText("归档(8).TXT");
    await expect(items.locator("mark")).toBeInViewport();
    expect(await contrast()).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: info.outputPath("task-search-file.png") });
    await input.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(row(file.id).locator(".attachment-name.at-file-match")).toBeInViewport();
    await expect(picker).toHaveValue(a);
    await expect(field).toHaveValue("这条草稿暂时不发");
    expect(unexpected).toEqual([]);
    await picker.selectOption(b);
    await open.click();
    await expect(page.getByRole("searchbox", { name: "搜索本任务消息" })).toHaveValue("");
    await expect(page.locator(".task-message").first()).toContainText("无障碍设计中也有");
    await page.keyboard.press("Escape");
    await page.unrouteAll({ behavior: "wait" });
  }, false, store => { db = store; seedTaskChat(store); });
});

test("task message search releases its hit on chapter, outline and same-page latest jumps", async ({ page }) => {
  let db!: WorkspaceStore;
  await withWorkspace(page, async () => {
    const chat = page.getByLabel("对话列表", { exact: true }).getByText("阅读列表", { exact: true });
    await chat.click();
    const workTaskId = await addTask(page, "整理章节");
    const code = "~~~txt\n" + "坐标记录\n".repeat(30) + "栖云坐标\n~~~";
    const body = Array.from({ length: 18 }, (_, i) =>
      "## 第" + (i + 1) + "节\n\n" + "这段是章节内容。\n\n".repeat(5) + (i === 10 ? code : "")).join("\n\n");
    db.sendMessage({ author: "impl", roleId: "impl", conversationId: "default", workTaskId, body });
    await page.reload();
    await chat.click();
    await page.getByLabel("当前任务", { exact: true }).selectOption(workTaskId);
    const stream = page.locator(".stream-scroll");
    const heading = (n: number) => stream.getByRole("heading", { name: "第" + n + "节", exact: true });
    const trigger = page.getByRole("button", { name: /跳转回复章节/ });
    const codeToggle = stream.locator(".message-code button[aria-expanded]");
    const highlighted = () => page.evaluate(() => CSS.highlights.has("atelier-message"));
    const search = async () => {
      await page.getByRole("button", { name: "本任务消息", exact: true }).click();
      const input = page.getByRole("searchbox", { name: "搜索本任务消息" });
      await input.fill("栖云坐标");
      await input.press("Enter");
      await expect(stream.locator(".at-found.at-highlighted")).toHaveCount(1);
      await expect(codeToggle).toHaveAttribute("aria-expanded", "true");
      await expect.poll(highlighted).toBe(true);
    };
    const released = async () => {
      await expect(stream.locator(".at-found, .at-highlighted")).toHaveCount(0);
      await expect(codeToggle).toHaveAttribute("aria-expanded", "false");
      await expect.poll(highlighted).toBe(false);
    };
    await heading(13).evaluate(el => el.scrollIntoView({ block: "start" }));
    await expect(trigger).toHaveAccessibleName(/第13节/);
    await search();
    await trigger.click();
    await page.getByRole("menuitem", { name: "第1节", exact: true }).click();
    await released();
    await expect(heading(1)).toBeInViewport();
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect(trigger).toHaveAccessibleName(/第13节/);

    await search();
    const outline = stream.locator(".timeline-outline");
    await outline.locator("summary").click();
    expect(await highlighted()).toBe(true);
    await outline.getByRole("button", { name: "第14节", exact: true }).click();
    await released();
    await expect(heading(14)).toBeInViewport();

    await search();
    await page.getByTitle("跳转到最新消息").click();
    await released();
    await expect(stream.locator(".md-reading > p").last()).toBeInViewport();
  }, false, store => { db = store; seedTaskChat(store); });
});

test("bound quick changes keep their execution ID and follow the visible source across pages", async ({ page }) => {
  let db!: WorkspaceStore;
  await withWorkspace(page, async () => {
    const chat = page.getByLabel("对话列表", { exact: true }).getByText("阅读列表", { exact: true });
    await chat.click();
    const a = await addTask(page, "书签同步");
    const b = await addTask(page, "无障碍设计");
    const source = db.sendMessage({ conversationId: "default", author: "owner", workTaskId: a, body: "调整书签样式" });
    for (let i = 0; i < 130; ++i) db.sendMessage({ author: "owner", conversationId: "default", body: "往来 " + i });
    let hidden = false;
    await page.route("**/api/state*", async route => {
      const response = await route.fetch();
      const state = await response.json();
      if (!state.graph?.taskConversations?.[a]?.includes("default")) return route.fulfill({ response });
      const createdAt = new Date().toISOString();
      const execution = { id: "quick-visible", taskId: "internal", roundId: "internal-round" };
      if (hidden) delete state.graph.messageBindings[source.id];
      for (const task of state.graph.nodes) if (task.id === a || task.id === b) task.label = "同名任务";
      state.directBuilds = [{ ...execution, messageId: source.id, conversationId: "default", roleId: "impl",
        roleName: "Implementation", state: "ready", changedFilesCount: 1, createdAt, updatedAt: createdAt,
        files: [{ path: "index.ts", status: "modified", additions: 1, deletions: 1 }] }];
      state.workSummary.unshift({ ...execution, kind: "direct", title: "调整书签样式", label: "待采纳",
        detail: "", conversations: ["default"], group: "attention", review: true, updatedAt: createdAt });
      await route.fulfill({ response, json: state });
    });
    await page.reload();
    await chat.click();
    const picker = page.getByLabel("当前任务", { exact: true });
    await expect(picker.locator("option").filter({ hasText: "同名任务" })).toHaveCount(2);
    await expect(page.locator('[data-entry-id="msg:' + source.id + '"]')).toHaveCount(0);
    await picker.selectOption(a);
    const focus = page.getByTitle("定位到当前任务", { exact: true });
    const summary = page.locator(".studio-inspector .at-summary");
    await expect(focus).toContainText("快速修改");
    await expect(summary).toContainText("待采纳");
    await focus.click();
    await expect(page.locator('[data-entry-id="direct-build:quick-visible"]')).toBeFocused();
    await picker.selectOption(b);
    await expect(focus).toContainText("方案草稿");
    await expect(summary).not.toContainText("待采纳");
    await picker.selectOption(a);
    await expect(focus).toContainText("快速修改");
    hidden = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(focus).toContainText("方案草稿");
    await expect(summary).not.toContainText("待采纳");
    await page.unrouteAll({ behavior: "wait" });
  }, false, store => { db = store; seedTaskChat(store); });
});

function quoteMessages(store: WorkspaceStore) {
  store.renameConversation("default", "行程");
  store.sendMessage({ author: "owner", body: "讨论下周的行程" });
  store.sendMessage({ author: "system", body: "系统记录" });
  store.sendMessage({ author: "owner", body: "私密邀请", audience: ["review"] });
  store.sendMessage({ author: "impl", roleId: "impl", body: '{"files":[{"path":"x","content":"hidden"}]}' });
  store.sendMessage({ author: "review", roleId: "review", body: "不必赶路。**午后渡河 @校对员**，前往集市。" });
}

test("Attachment preview opens safe files, restores focus, zooms, switches and preserves unsent drafts", async ({ page }, info) => {
  const rasters = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1350;
    canvas.height = 890;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#dee6db";
    context.fillRect(0, 0, 1350, 890);
    context.fillStyle = "#194436";
    context.font = "50px serif";
    context.fillText("湖畔旅行记 · 北岸", 84, 132);
    return ["png", "jpeg", "webp"].map(type => canvas.toDataURL("image/" + type).split(",")[1]);
  });
  const note = "## 行程\n\n从北岸出发。\n\n<img src='https://invalid.example/private'>\n" + "a".repeat(1024);
  await withWorkspace(page, async () => {
    const requests: string[] = [];
    page.on("request", request => {
      if (/\/api\/(objects|messages)|invalid\.example/.test(request.url())) requests.push(request.url());
    });
    const dialog = page.getByRole("dialog", { name: "附件预览" });
    const open = (name: string) => page.getByRole("button", { name: "预览 " + name, exact: true });
    const field = page.getByTestId("message-body");
    await page.getByLabel("对话列表", { exact: true }).getByText("旅行资料", { exact: true }).click();
    await field.fill("保留我的草稿");
    await page.getByLabel("attachment", { exact: true }).setInputFiles([
      { name: "北岸.jpg", mimeType: "image/jpeg", buffer: Buffer.from(rasters[1], "base64") },
      { name: "代码.ts", mimeType: "application/octet-stream", buffer: Buffer.from("export const wind = '南风';") },
      { name: "北岸.webp", mimeType: "image/webp", buffer: Buffer.from(rasters[2], "base64") },
    ]);
    const namesFit = () => page.locator(".attachment-item .attachment > span").evaluateAll(items =>
      items.filter(el => el.scrollWidth > el.clientWidth).map(el => el.textContent));
    expect(await namesFit()).toEqual([]);
    await page.screenshot({ path: info.outputPath("preview-chips.png"), animations: "disabled" });
    await open("北岸.jpg").click();
    await expect(dialog.getByRole("img")).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(dialog.locator("pre")).toContainText("南风");
    await expect(dialog.getByRole("button", { name: /下载/ })).toHaveCount(0);
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByRole("img", { name: "北岸.webp" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(open("北岸.jpg")).toBeFocused();
    await expect(field).toHaveValue("保留我的草稿");
    expect(requests).toEqual([]);
    await open("西渡口.png").click();
    const image = dialog.getByRole("img");
    await expect(image).toBeVisible();
    const width = await image.evaluate(el => el.clientWidth);
    await dialog.getByRole("button", { name: "放大" }).click();
    await expect.poll(() => image.evaluate(el => el.clientWidth)).toBeGreaterThan(width);
    await dialog.getByRole("button", { name: "缩小" }).click();
    await page.screenshot({ path: info.outputPath("preview-desktop.png"), animations: "disabled" });
    await dialog.getByRole("button", { name: "下一个附件" }).click();
    await expect(dialog.locator("pre")).toHaveText(note);
    await dialog.locator("pre").selectText();
    expect(await page.evaluate(() => getSelection()?.toString())).toEqual(note);
    await expect(dialog.getByRole("img")).toHaveCount(0);
    expect(requests.some(url => url.includes("invalid.example"))).toBeFalsy();
    const download = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "下载 行程.md" }).click();
    expect((await download).suggestedFilename()).toBe("行程.md");
    await page.setViewportSize({ width: 360, height: 620 });
    await page.evaluate(() => document.documentElement.dataset.theme = "dark");
    await expect(dialog.locator("pre")).toBeVisible();
    expect(await dialog.locator("pre").evaluate(el => el.clientHeight > 400 && el.scrollWidth <= el.clientWidth)).toBeTruthy();
    await page.screenshot({ path: info.outputPath("preview-mobile.png"), animations: "disabled" });
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBeTruthy();
    await dialog.getByRole("button", { name: "关闭预览" }).click();
    await expect(open("西渡口.png")).toBeFocused();
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "非常长的名字".repeat(10) + ".txt", mimeType: "text/plain", buffer: Buffer.from("长文件名"),
    });
    const longName = page.locator(".attachment-item .attachment").last();
    await expect(longName).toHaveAttribute("title", /\.txt$/);
    expect(await longName.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBeTruthy();
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("invalid.example");
  }, false, store => {
    store.renameConversation("default", "旅行资料");
    store.sendMessage({ author: "owner", body: "出发前看一下这两份材料。", attachments: [
      { name: "西渡口.png", mime: "image/png", bytes: Buffer.from(rasters[0], "base64") },
      { name: "行程.md", mime: "text/markdown", bytes: Buffer.from(note) },
    ] });
  });
});

test("Attachment preview rejects active content, mismatched formats, invalid UTF-8 and oversized files", async ({ page }) => {
  await withWorkspace(page, async () => {
    const dialog = page.getByRole("dialog", { name: "附件预览" });
    const files = [
      { name: "页面.html", mimeType: "text/html", buffer: Buffer.from("<script>alert(1)</script>") },
      { name: "矢量.svg", mimeType: "text/plain", buffer: Buffer.from("<svg />") },
      { name: "伪装.png", mimeType: "image/png", buffer: Buffer.from("<svg onload='alert(1)' />") },
      { name: "二进制.txt", mimeType: "text/plain", buffer: Buffer.from([0, 12, 10]) },
      { name: "乱码.txt", mimeType: "text/plain", buffer: Buffer.from([255, 254]) },
      { name: "过长.md", mimeType: "text/markdown", buffer: Buffer.alloc(512 * 1024 + 1, 32) },
      { name: "不一致.png", mimeType: "text/html", buffer: Buffer.from("<html>") },
    ];
    await page.getByLabel("attachment", { exact: true }).setInputFiles(files);
    await page.getByRole("button", { name: "预览 页面.html" }).click();
    for (const [index, reason] of [/暂不支持/, /暂不支持/, /损坏/, /暂不支持/, /UTF-8/, /512 KB/, /不符/].entries()) {
      await expect(dialog.locator("strong")).toHaveText(files[index].name);
      await expect(dialog.getByRole("status")).toContainText(reason);
      await expect(dialog.locator("img, svg[onload], iframe, pre")).toHaveCount(0);
      await dialog.getByRole("button", { name: "下一个附件" }).click();
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
});

test("Attachment preview respects the viewer and discards stale errors and downloads on conversation change", async ({ page }) => {
  await withWorkspace(page, async () => {
    const nav = page.getByLabel("对话列表", { exact: true });
    const dialog = page.getByRole("dialog", { name: "附件预览" });
    const shared = page.getByRole("button", { name: "预览 文章.txt" });
    const privateFile = page.getByRole("button", { name: "预览 私密.txt" });
    await nav.getByText("默认对话", { exact: true }).click();
    await expect(privateFile).toBeVisible();
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("impl");
    await expect(privateFile).toHaveCount(0);
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    const request = page.waitForRequest("**/api/objects/**");
    await shared.click();
    await expect(dialog.locator("pre")).toHaveText("公开正文");
    expect(new URL((await request).url()).searchParams.get("roleId")).toBe("impl");
    await page.keyboard.press("Escape");
    const save = page.getByRole("button", { name: "下载 文章.txt" });
    await page.route("**/api/objects/**", route => route.fulfill({ status: 403 }), { times: 1 });
    await save.click();
    await expect(page.locator(".attach-row").getByRole("alert")).toContainText("无权");
    await page.route("**/api/objects/**", route => route.fulfill({ status: 410 }), { times: 1 });
    await shared.click();
    await expect(dialog.getByRole("status")).toContainText("过期");
    await page.keyboard.press("Escape");
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const downloads: string[] = [];
    page.on("download", download => downloads.push(download.suggestedFilename()));
    await page.route("**/api/objects/**", async route => {
      await wait;
      await route.fulfill({ body: "late response" });
    });
    const pending = page.waitForRequest("**/api/objects/**");
    await save.click();
    await pending;
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(shared).toHaveCount(0);
    release();
    await nav.getByText("默认对话", { exact: true }).click();
    await expect(shared).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(/当前视角无权|附件已丢失/)).toHaveCount(0);
    expect(downloads).toEqual([]);
  }, false, store => {
    store.sendMessage({ roleId: "review", author: "review", body: "仅校对员可见", audience: ["review"],
      attachments: [{ name: "私密.txt", mime: "text/plain", bytes: Buffer.from("私密正文") }] });
    store.sendMessage({ roleId: "review", author: "review", body: "公开附件",
      attachments: [{ name: "文章.txt", mime: "text/plain", bytes: Buffer.from("公开正文") }] });
  });
});

test("Recovered draft attachments block Enter and Send until every missing file is matched or explicitly skipped", async ({ page }, info) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const input = page.getByLabel("attachment", { exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    const status = page.locator(".draft-attachments");
    const first = { name: "时刻表.txt", mimeType: "text/plain", buffer: Buffer.from("14:32") };
    const second = { name: "车票.txt", mimeType: "text/plain", buffer: Buffer.from("D10") };
    const posted: Array<{ body: string; attachments: Array<{ name: string; data: string }> }> = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/messages")) posted.push(request.postDataJSON());
    });
    const conversation = page.getByLabel("对话列表", { exact: true }).getByText("其他对话", { exact: true });
    await conversation.click();
    await field.fill("核对列车发车时间");
    await input.setInputFiles([first, second]);
    await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain(first.name);
    await page.reload();
    await conversation.click();
    await expect(status).toContainText("还缺 2 个附件");
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await expect(field).toHaveValue("核对列车发车时间");
    const chooser = page.waitForEvent("filechooser");
    await status.getByRole("button", { name: "重新选择附件" }).click();
    await (await chooser).setFiles(second);
    await expect(status).toContainText(first.name);
    await expect(status).not.toContainText(second.name);
    await input.setInputFiles({ ...first, buffer: Buffer.from("different size") });
    await expect(status).toContainText("原文件 5 字节");
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await expect(field).toHaveValue("核对列车发车时间");
    await page.screenshot({ path: info.outputPath("draft-missing.png"), animations: "disabled" });
    expect(posted).toEqual([]);
    await page.getByRole("button", { name: "移除附件 时刻表.txt" }).click();
    await input.setInputFiles(first);
    await expect(status).toHaveCount(0);
    await expect(send).toBeEnabled();
    await field.press("Enter");
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0].attachments).toMatchObject([second, first].map(file =>
      ({ name: file.name, data: file.buffer.toString("base64") })));
    await expect(field).toHaveValue("");
    await field.fill("先发车票");
    await input.setInputFiles([first, second]);
    await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain(first.name);
    await page.reload();
    await conversation.click();
    await expect(status).toContainText("还缺 2 个附件");
    await input.setInputFiles(second);
    await status.getByRole("button", { name: "仅用已选附件" }).click();
    await expect(page.getByRole("button", { name: "移除附件 车票.txt" })).toBeVisible();
    expect(posted.length).toBe(1);
    await send.click();
    await expect.poll(() => posted.length).toBe(2);
    expect(posted[1].attachments.map(file => file.name)).toEqual([second.name]);
  });
});

test("Recovered draft attachments with no saved metadata require an explicit choice even after adding a file", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const input = page.getByLabel("attachment", { exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    const status = page.locator(".draft-attachments");
    await field.fill("legacy-draft");
    await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain("legacy-draft");
    await page.evaluate(() => {
      const key = Object.keys(localStorage).find(key => localStorage[key].includes("legacy-draft"))!;
      const draft = JSON.parse(localStorage[key]);
      draft.hadAttachments = true;
      delete draft.attachmentDescriptions;
      localStorage.setItem(key, JSON.stringify(draft));
    });
    await page.reload();
    await expect(status).toContainText("请确认草稿原来的附件");
    await expect(send).toBeDisabled();
    await input.setInputFiles({ name: "新附件.txt", mimeType: "text/plain", buffer: Buffer.from("a") });
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await expect(field).toHaveValue("legacy-draft");
    await field.fill("legacy-draft-edited");
    await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain("legacy-draft-edited");
    await page.reload();
    await expect(status).toContainText("请确认草稿原来的附件");
    await expect(send).toBeDisabled();
    await status.getByRole("button", { name: "不附原文件" }).click();
    await expect(send).toBeEnabled();
    await expect(field).toHaveValue("legacy-draft-edited");
  });
});

test("reuse questions inserts text after the selection and keeps mentions, files, quotes and IME local", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog", { name: "复用提问" });
    const search = dialog.getByRole("combobox");
    const posts: string[] = [];
    page.on("request", req => { if (req.method() === "POST" && req.url().endsWith("/api/messages")) posts.push(req.url()); });
    await page.getByLabel("对话列表", { exact: true }).getByText("行程", { exact: true }).click();
    await expect(button("复用提问")).toBeEnabled();
    await field.fill("前文后文 @Im");
    await field.press("Enter");
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "原稿.txt", mimeType: "text/plain", buffer: Buffer.from("草稿附件"),
    });
    await page.locator(".msg-user-right").filter({ hasText: "讨论下周的行程" })
      .getByRole("button", { name: "引用", exact: true }).press("Enter");
    await button("展开编辑").click();
    await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 2, "backward"));
    await field.dispatchEvent("keydown", { key: "ArrowUp", altKey: true, isComposing: true, keyCode: 229 });
    await expect(dialog).toHaveCount(0);
    await field.press("Alt+ArrowUp");
    await expect(search).toBeFocused();
    await expect(dialog.getByRole("option")).toHaveCount(2);
    await expect(dialog).not.toContainText(/私密邀请|系统记录|午后渡河|原始引文/);
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229 });
    await expect(dialog).toBeVisible();
    await search.press("Escape");
    await expect(field).toBeFocused();
    expect(await field.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 2]);
    await button("复用提问").click();
    await dialog.getByRole("option", { name: "确认天气" }).click();
    await expect(field).toHaveValue("前文\n确认天气\n后文 @Implementation ");
    await expect(field).toBeFocused();
    await expect(button("收起编辑")).toBeVisible();
    await expect(button("移除 Implementation")).toBeVisible();
    await expect(button("移除附件 原稿.txt")).toBeVisible();
    await expect(page.getByLabel("引用内容", { exact: true })).toHaveValue("讨论下周的行程");
    expect(posts).toHaveLength(0);
  }, false, store => {
    quoteMessages(store);
    store.sendMessage({ author: "owner", body: "> 原始引文\n\n确认天气" });
  });
});

test("reuse questions retrieves a full older prompt and never dispatches a previous @recipient", async ({ page }) => {
  const prompt = "@校对员 " + "再核对一下目录与页码。\n".repeat(22) + "最后检查版权页";
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog", { name: "复用提问" });
    const search = dialog.getByRole("combobox");
    await page.getByLabel("对话列表", { exact: true }).getByText("手稿", { exact: true }).click();
    await expect(button("复用提问")).toBeEnabled();
    await page.setViewportSize({ width: 320, height: 540 });
    await field.fill("保留原稿");
    await button("复用提问").click();
    await button("更早提问").click();
    await expect(button("较新提问")).toBeVisible();
    await expect(dialog).not.toContainText("私下核对");
    await expect.poll(() => dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await search.fill("私下核对");
    await expect(dialog.getByRole("status")).toContainText("没有匹配");
    await search.fill("v1.2[注]");
    const matches = dialog.getByRole("option");
    await expect(matches).toHaveCount(1);
    await expect(matches).toHaveAccessibleName("核对 V1.2[注] 的页码");
    await expect(matches.locator("mark")).toHaveText("V1.2[注]");
    await search.press("Escape");
    await expect(field).toHaveValue("保留原稿");
    await field.fill("");
    await field.press("Alt+ArrowUp");
    await search.fill("最后检查版权页");
    await search.press("Enter");
    await expect(field).toHaveValue(prompt);
    await expect(field).toBeFocused();
    await expect(button("移除 校对员")).toHaveCount(0);
    await expect(button("发送")).toBeDisabled();
    await expect(button("提及 @校对员")).toBeVisible();
    await button("仅作文字").click();
    await expect(button("发送")).toBeEnabled();
  }, false, store => {
    store.renameConversation("default", "手稿");
    store.sendMessage({ author: "user", body: prompt, mentions: ["review"] });
    store.sendMessage({ author: "owner", body: "核对 V1.2[注] 的页码" });
    for (let i = 0; i < 30; i++) store.sendMessage({ author: "owner", body: "章节 " + i });
    store.sendMessage({ author: "owner", body: "私下核对", audience: ["review"] });
    for (let i = 0; i < 54; i++) store.sendMessage({ author: "owner", body: "图注 " + i });
  });
});

test("reuse questions keeps native undo and redo local to the current editor", async ({ page }) => {
  const prompt = "请逐一核对书签。\n".repeat(40) + "完成后列出结果。";
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const nav = page.getByLabel("对话列表", { exact: true });
    const inserted = "old draft\n" + prompt;
    // A controlled textarea can keep its native undo history when switching
    // to a different conversation whose cached draft has identical text.
    await nav.getByText("其他对话", { exact: true }).click();
    await field.fill(inserted);
    await nav.getByText("手稿", { exact: true }).click();
    await expect(page.getByRole("button", { name: "复用提问", exact: true })).toBeEnabled();
    await field.pressSequentially("old draft");
    await field.press("Alt+ArrowUp");
    const picker = page.getByRole("dialog", { name: "复用提问" });
    await picker.getByRole("combobox").press("Enter");
    await expect(field).toHaveValue(inserted);
    await expect.poll(() => field.evaluate(el =>
      el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2);
    await field.press("Control+z");
    await expect(field).toHaveValue("old draft");
    await field.press("Control+y");
    await expect(field).toHaveValue(inserted);
    await field.pressSequentially("!");
    await field.press("Control+z");
    await expect(field).toHaveValue(inserted);
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(page.locator(".masthead-title")).toHaveText("其他对话");
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue(inserted);
    await field.press("Control+z");
    await expect(field).toHaveValue(inserted);
    await nav.getByText("手稿", { exact: true }).click();
    await expect(field).toHaveValue(inserted);
  }, false, store => {
    store.renameConversation("default", "手稿");
    store.sendMessage({ author: "owner", body: prompt });
  });
});

test("reuse questions respects shortcuts, new replies and the current viewer", async ({ page }) => {
  let project: WorkspaceStore;
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const nav = page.getByLabel("对话列表", { exact: true });
    const row = nav.locator('[data-conversation-id="default"]');
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog", { name: "复用提问" });
    await nav.getByText("行程", { exact: true }).click();
    await expect(button("复用提问")).toBeEnabled();
    await field.fill("还在编辑");
    await field.press("Control+ArrowUp");
    await expect(dialog).toHaveCount(0);
    await field.press("Alt+ArrowUp");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Control+Shift+k");
    await page.keyboard.press("Control+n");
    await expect(page.locator("dialog[open]")).toHaveCount(1);
    await expect(dialog).toBeVisible();
    project.sendMessage({ roleId: "review", author: "校对员", body: "新的回复" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(row).toHaveAttribute("data-unread", "1");
    await expect(dialog.getByRole("option")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("还在编辑");
    await button("应用设置").click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("review");
    await button("关闭 (Esc)").click();
    await expect(button("返回我的视角")).toBeVisible();
    await expect(button("复用提问")).toHaveCount(0);
  }, false, store => { project = store; quoteMessages(store); });
});

test("reuse questions rejects private or stale responses and cancels delayed insertions", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const dialog = page.getByRole("dialog", { name: "复用提问" });
    await page.getByLabel("对话列表", { exact: true }).getByText("行程", { exact: true }).click();
    await expect(page.getByRole("button", { name: "复用提问" })).toBeEnabled();
    await field.fill("保留正文");
    let i = 0;
    let resume!: () => void;
    const wait = new Promise<void>(done => { resume = done; });
    await page.route("**/messages?around=**", async route => {
      const response = await route.fetch();
      const data = await response.json();
      if (++i === 1) data.messages[0].audience = ["review"];
      else if (i === 2) data.workspaceBinding.epoch++;
      else await wait;
      await route.fulfill({ response, json: data });
    });
    try {
      await field.press("Alt+ArrowUp");
      for (let attempt = 0; attempt < 2; attempt++) {
        await dialog.getByRole("option").click();
        await expect.poll(() => i).toBe(attempt + 1);
        await expect(dialog.getByRole("alert")).toBeVisible();
        await expect(field).toHaveValue("保留正文");
      }
      await dialog.getByRole("option").click();
      await expect.poll(() => i).toBe(3);
      await page.keyboard.press("Escape");
      await field.fill("后续输入");
    } finally {
      resume();
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(dialog).toHaveCount(0);
    await expect(field).toHaveValue("后续输入");
  }, false, quoteMessages);
});

test("Atelier quotes a selection without sending, dispatching quoted names or replacing draft and attachments", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const quote = page.getByLabel("引用内容", { exact: true });
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("行程", { exact: true }).click();
    await field.fill("几时出发？ @Im");
    await field.press("Enter");
    await expect(field).toHaveValue("几时出发？ @Implementation ");
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "guide.md", mimeType: "text/plain", buffer: Buffer.from("hello"),
    });
    const sent: Array<{ body: string; mentions: string[]; attachments: { name: string }[] }> = [];
    page.on("request", request => {
      if (request.url().endsWith("/api/messages") && request.method() === "POST") sent.push(request.postDataJSON());
    });
    await page.getByText("午后渡河 @校对员", { exact: true }).selectText();
    const selected = page.getByRole("button", { name: "引用选段" });
    await expect(selected).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("午后渡河 @校对员");
    await selected.click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("几时出发？ @Implementation ");
    await expect(quote).toHaveValue("午后渡河 @校对员");
    await expect(page.getByRole("button", { name: "移除附件 guide.md" })).toBeVisible();
    await expect(page.getByRole("button", { name: "移除 Implementation" })).toBeVisible();
    await expect(page.getByRole("button", { name: "移除 校对员" })).toHaveCount(0);
    const whole = page.locator(".msg-user-right").filter({ hasText: "讨论下周的行程" })
      .getByRole("button", { name: "引用", exact: true });
    await whole.focus();
    await whole.press("Enter");
    await expect(quote).toHaveValue("午后渡河 @校对员\n\n讨论下周的行程");
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(quote).toHaveCount(0);
    await expect(field).toHaveValue("");
    await nav.getByText("行程", { exact: true }).click();
    await expect(quote).toHaveValue("午后渡河 @校对员\n\n讨论下周的行程");
    await expect(page.getByRole("button", { name: "移除附件 guide.md" })).toBeVisible();
    await quote.fill("午后渡河 @校对员\n@Implementation ");
    await quote.press("Escape");
    await expect(field).toBeFocused();
    await page.getByRole("button", { name: "移除 Implementation" }).click();
    await expect(field).toHaveValue("几时出发？  ");
    expect(sent).toEqual([]);
    await field.press("Enter");
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].body).toBe("> 午后渡河 @校对员\n> @Implementation \n\n几时出发？  ");
    expect(sent[0].mentions).toEqual([]);
    expect(sent[0].attachments[0].name).toBe("guide.md");
    await expect(quote).toHaveCount(0);
    await expect(page.locator(".msg-user-body blockquote")).toContainText("午后渡河");
  }, false, quoteMessages);
});

test("Atelier excludes private, system, file submissions, mixed selections, IME and non-owner views from quoting", async ({ page }) => {
  await withWorkspace(page, async () => {
    await page.getByLabel("对话列表", { exact: true }).getByText("行程", { exact: true }).click();
    const field = page.getByTestId("message-body");
    const quote = page.getByLabel("引用内容", { exact: true });
    const selected = page.getByRole("button", { name: "引用选段" });
    const actions = page.getByRole("button", { name: "引用", exact: true });
    await expect(actions).toHaveCount(2);
    await expect(page.locator(".stream-scroll").getByText("私密邀请", { exact: true })).toBeVisible();
    const outline = page.getByRole("region", { name: "对话目录" });
    await expect(outline.getByRole("button", { name: "定位提问 私密 私密邀请" })).toBeVisible();
    for (const text of ["私密邀请", "系统记录"]) {
      const row = page.locator(".proof-entry").filter({ hasText: text });
      await expect(row.getByRole("button", { name: "引用", exact: true })).toHaveCount(0);
      await row.locator(".message-rich-text").selectText();
      await expect(selected).toHaveCount(0);
    }
    await page.locator(".stream-inner").selectText();
    await expect(selected).toHaveCount(0);
    await field.fill("输入中");
    await field.dispatchEvent("compositionstart");
    await actions.first().dispatchEvent("click");
    await field.dispatchEvent("compositionend");
    await expect(quote).toHaveCount(0);
    await actions.first().click();
    await expect(quote).toHaveValue("讨论下周的行程");
    await expect(field).toHaveValue("输入中");
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("impl");
    await page.keyboard.press("Escape");
    await expect(field).toBeVisible();
    await expect(quote).toHaveCount(0);
    await expect(actions).toHaveCount(0);
    await expect(page.getByText("私密邀请", { exact: true })).toHaveCount(0);
    await expect(outline).not.toContainText("私密邀请");
  }, false, quoteMessages);
});

test("Atelier reloads editable quotes separately from handwritten Markdown and removes only the quote", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const quote = page.getByLabel("引用内容", { exact: true });
    const nav = page.getByLabel("对话列表", { exact: true });
    const start = async () => nav.getByText("行程", { exact: true }).click();
    await start();
    const body = "> @校对员 手写的引用\n\n~~~md\n> a\n\n" + "长段落".repeat(2000) + "\n~~~";
    await field.fill(body);
    await field.blur();
    await page.reload();
    await start();
    await expect(field).toHaveValue(body);
    await expect(quote).toHaveCount(0);
    await page.getByRole("button", { name: "引用", exact: true }).last().click();
    await expect(quote).toHaveValue(/午后渡河/);
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(field).toHaveValue("");
    await page.reload();
    await start();
    await expect(quote).toHaveValue(/午后渡河/);
    await expect(field).toHaveValue(body);
    await page.getByRole("button", { name: "移除引用" }).click();
    await expect(quote).toHaveCount(0);
    await expect(field).toHaveValue(body);
  }, false, quoteMessages);
});

test("Atelier keeps text, mentions and files separate through 20 switches and reload", async ({ page }) => {
  test.setTimeout(45_000);
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const input = page.getByLabel("attachment", { exact: true });
    const nav = page.getByLabel("对话列表", { exact: true });
    const switchTo = async (title: string) => {
      await nav.getByText(title, { exact: true }).click();
      await expect(field).toBeEnabled();
    };
    await switchTo("默认对话");
    await field.fill("甲 @校");
    await field.press("Enter");
    await expect(field).toHaveValue("甲 @校对员 ");
    await input.setInputFiles({ name: "only-A.txt", mimeType: "text/plain", buffer: Buffer.from("A") });
    for (let i = 0; i < 20; i++) {
      const isB = i % 2 === 0;
      await switchTo(isB ? "其他对话" : "默认对话");
      await expect(field).toHaveValue(!isB ? "甲 @校对员 " : i === 0 ? "" : "乙");
      await expect(page.getByRole("button", { name: "移除 校对员" })).toHaveCount(isB ? 0 : 1);
      await expect(page.getByRole("button", { name: "移除附件 only-A.txt" })).toHaveCount(isB ? 0 : 1);
      if (i === 0) await field.fill("乙");
    }
    await page.reload();
    await switchTo("默认对话");
    await expect(field).toHaveValue("甲 @校对员 ");
    await expect(page.locator(".composer-status-row")).toContainText("only-A.txt");
    await expect(page.getByRole("button", { name: "移除附件 only-A.txt" })).toHaveCount(0);
    await switchTo("其他对话");
    await expect(field).toHaveValue("乙");
    await expect(page.locator(".composer-status-row")).toHaveCount(0);
  });
});

test("Atelier blocks mixed API and local mentions before sending without losing text or files", async ({ page }) => {
  await withWorkspace(page, async () => {
    let sent = 0;
    await page.route("**/api/messages", route => { sent++; return route.abort(); });
    await page.getByRole("radio", { name: "讨论" }).click();
    const field = page.getByTestId("message-body");
    const send = page.getByRole("button", { name: "发送", exact: true });
    await field.fill("请帮我核对 @云");
    await field.press("Enter");
    await expect(field).toHaveValue("请帮我核对 @云端 ");
    await field.pressSequentially("@本");
    await field.press("Enter");
    const attachment = page.getByLabel("attachment", { exact: true });
    await attachment.setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("draft") });
    await expect(page.locator(".composer-status-row")).toContainText("分开发送");
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await expect(field).toHaveValue("请帮我核对 @云端 @本地 ");
    await expect(page.getByRole("button", { name: "移除附件 notes.txt" })).toBeVisible();
    await page.getByRole("button", { name: "移除 本地" }).click();
    await expect(send).toBeEnabled();
    await expect(field).toHaveValue(/请帮我核对 @云端/);
    expect(sent).toBe(0);
  }, true);
});

test("Atelier accepts 100 KiB attachments, rejects oversized requests and preserves edits while encoding", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const input = page.getByLabel("attachment", { exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    await field.fill("large attachment");
    const binary = Buffer.alloc(100 * 1024, 0xff);
    await input.setInputFiles({ name: "large.bin", mimeType: "application/octet-stream", buffer: binary });
    await input.setInputFiles({ name: "huge.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(3_000_000) });
    await expect(send).toBeDisabled();
    await expect(page.locator(".composer-status-row")).toContainText("4 MB");
    await page.getByRole("button", { name: "移除附件 huge.bin" }).click();
    await expect(send).toBeEnabled();
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function() {
        await new Promise<void>(resolve => window.addEventListener("resume-test-read", () => resolve(), { once: true }));
        return read.call(this);
      };
    });
    const response = page.waitForResponse(r => r.url().endsWith("/api/messages") && r.request().method() === "POST");
    await send.click();
    await field.fill("new draft");
    await input.setInputFiles({ name: "new.txt", mimeType: "text/plain", buffer: Buffer.from("new") });
    await page.evaluate(() => window.dispatchEvent(new Event("resume-test-read")));
    const saved = await response;
    expect(saved.status()).toBe(201);
    const payload = saved.request().postDataJSON();
    expect(payload.body).toBe("large attachment");
    expect(payload.attachments).toHaveLength(1);
    expect(payload.attachments[0].data).toEqual(binary.toString("base64"));
    await expect(field).toHaveValue("new draft");
    await expect(page.getByRole("button", { name: "移除附件 new.txt" })).toBeVisible();
    await expect(page.getByRole("button", { name: "移除附件 large.bin" })).toHaveCount(0);
    await expect(page.getByTestId("pending-message")).toHaveCount(0);
  });
});

test("expanded editing preserves the selection, prefers mentions and IME, and sends only on an explicit shortcut", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const draft = "第一段正文\n" + "这段内容需要反复核对。\n".repeat(36) + "结尾";
    const sent: Array<{ body: string; mentions: string[] }> = [];
    page.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith("/api/messages")) sent.push(req.postDataJSON());
    });
    await field.fill(draft);
    const compact = await field.evaluate(el => el.clientHeight);
    await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 3, "backward"));
    await button("展开编辑").click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(draft);
    expect(await field.evaluate((el: HTMLTextAreaElement) =>
      [el.selectionStart, el.selectionEnd, el.selectionDirection])).toEqual([1, 3, "backward"]);
    expect(await field.evaluate(el => el.clientHeight)).toBeGreaterThan(compact + 110);
    await expect(page.getByText(/Enter 换行 · (Ctrl\+|⌘)Enter 发送/)).toBeVisible();
    await field.press("Control+End");
    await field.press("Enter");
    await expect(field).toHaveValue(draft + "\n");
    await field.dispatchEvent("compositionstart");
    await field.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
    await field.dispatchEvent("keydown", { key: "Escape", isComposing: true });
    await field.dispatchEvent("compositionend");
    await field.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, keyCode: 229 });
    await expect(button("收起编辑")).toBeVisible();
    await page.keyboard.insertText("@校");
    const suggestions = page.getByRole("listbox", { name: "mention-candidates" });
    await expect(suggestions).toBeInViewport();
    await field.press("Escape");
    await expect(suggestions).toHaveCount(0);
    await expect(button("收起编辑")).toBeVisible();
    await page.keyboard.insertText("对");
    await field.press("Enter");
    await expect(button("移除 校对员")).toBeVisible();
    const bottomGap = () => field.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect.poll(bottomGap).toBeLessThanOrEqual(2);
    await field.press("Escape");
    await expect.poll(bottomGap).toBeLessThanOrEqual(2);
    await expect(field).toBeFocused();
    await expect(button("展开编辑")).toBeVisible();
    await expect(field).toHaveValue(draft + "\n@校对员 ");
    expect(sent).toEqual([]);
    await button("展开编辑").click();
    await field.press("Control+Enter");
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].body).toBe(draft + "\n@校对员 ");
    expect(sent[0].mentions).toEqual(["review"]);
    await expect(field).toHaveValue("");
    await expect(button("展开编辑")).toBeVisible();
    await field.fill("普通输入");
    await field.press("Enter");
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1].body).toBe("普通输入");
  });
});

test("expanded editing follows Ctrl+End across Escape and viewport changes but respects a manual scroll", async ({ page }) => {
  await page.setViewportSize({ width: 1380, height: 852 });
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const expand = page.getByRole("button", { name: "展开编辑" });
    const distance = () => field.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    await field.fill("原草稿\n" + "检查读者列表的时间、标题、标记和封面。\n".repeat(40) + "最后一行");
    await expand.click();
    await field.press("Control+Home");
    await field.press("Control+End");
    await field.press("Escape");
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await expand.click();
    await page.setViewportSize({ width: 963, height: 612 });
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await field.press("Escape");
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await expand.click();
    // Click while the manual scroll event is still pending, with the caret
    // at the end. The scroll position should win over the caret on collapse.
    await field.evaluate((el: HTMLTextAreaElement) => {
      el.scrollTop = 110;
      el.closest(".composer-input-row")!.querySelector<HTMLButtonElement>("button")!.click();
    });
    await expect(expand).toBeVisible();
    await expect.poll(() => field.evaluate(el => Math.abs(el.scrollTop - 110))).toBeLessThanOrEqual(2);
    await expand.click();
    await expect.poll(() => field.evaluate(el => Math.abs(el.scrollTop - 110))).toBeLessThanOrEqual(2);
    await field.press("Control+End");
    await field.press("Escape");
    await expect.poll(distance).toBeLessThanOrEqual(2);
  });
});

test("expanded editing fits tight screens and keeps task, quote and attachment with their own conversation", async ({ page }) => {
  test.setTimeout(60_000);
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const nav = page.getByLabel("对话列表", { exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const quote = page.getByLabel("引用内容", { exact: true });
    const task = page.getByLabel("当前任务", { exact: true });
    await nav.getByText("阅读列表", { exact: true }).click();
    const taskId = await addTask(page, "核对输入和输出");
    await task.selectOption(taskId);
    const text = "原来的需求\n".repeat(27);
    await field.fill(text);
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "参考文档.md", mimeType: "text/markdown", buffer: Buffer.from("原文"),
    });
    await page.locator(".msg-user-right").filter({ hasText: "检查可用性" })
      .getByRole("button", { name: "引用", exact: true }).press("Enter");
    await expect(quote).toHaveValue("检查可用性");
    await button("展开编辑").click();
    await field.press("Control+End");
    for (const [width, height] of [[390, 620], [320, 540], [840, 390], [320, 360], [1350, 830]]) {
      await page.setViewportSize({ width, height });
      await expect(button("发送")).toBeInViewport({ ratio: 1 });
      await expect(button("收起编辑")).toBeInViewport({ ratio: 1 });
      await expect(field).toBeInViewport({ ratio: 0.98 });
      await expect.poll(() => field.evaluate(el =>
        el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(2);
      await expect.poll(() => page.locator(".composer-editor").evaluate(el =>
        el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await button("收起编辑").click();
    await expect(field).toHaveValue(text);
    await expect(task).toHaveValue(taskId);
    await expect(quote).toHaveValue("检查可用性");
    await expect(button("移除附件 参考文档.md")).toBeVisible();
    await button("展开编辑").click();
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(field).toHaveValue("");
    await expect(button("展开编辑")).toBeVisible();
    await expect(quote).toHaveCount(0);
    await expect(button("移除附件 参考文档.md")).toHaveCount(0);
    await nav.getByText("阅读列表", { exact: true }).click();
    await expect(field).toHaveValue(text);
    await expect(task).toHaveValue(taskId);
    await expect(quote).toHaveValue("检查可用性");
    await expect(button("移除附件 参考文档.md")).toBeVisible();
    await expect(button("展开编辑")).toBeVisible();
  }, false, seedTaskChat);
});

test("Atelier member completion respects the caret and IME, ignores email, and fits a narrow screen", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const menu = page.getByRole("listbox", { name: "mention-candidates" });
    await field.fill("hello@example.com");
    await expect(menu).toHaveCount(0);
    await field.fill("甲  乙");
    await field.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(2, 2));
    await page.keyboard.insertText("@校");
    await expect(menu).toBeVisible();
    await field.dispatchEvent("compositionstart");
    await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(field).toHaveValue("甲 @校 乙");
    await field.dispatchEvent("compositionend");
    await field.press("Tab");
    await expect(field).toHaveValue("甲 @校对员 乙");
    await field.press("Shift+Enter");
    await expect(field).toHaveValue("甲 @校对员 \n乙");
    await page.getByRole("button", { name: "移除 校对员" }).click();
    await expect(field).not.toHaveValue(/@校对员/);
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "file-".repeat(25) + ".txt", mimeType: "text/plain", buffer: Buffer.from("OK"),
    });
    await field.fill("长内容".repeat(400));
    for (const width of [390, 320, 960, 1350]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeInViewport();
      await expect.poll(() => page.locator(".composer-editor").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
  });
});

test("Atelier opens a plan in draft actions without sending or losing the original draft", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const more = page.locator(".composer").getByRole("button", { name: "更多操作", exact: true });
    const plan = page.locator(".composer").getByRole("button", { name: "整理为方案", exact: true });
    const openPlan = async () => {
      await more.click();
      await plan.click();
    };
    const dialog = page.getByRole("dialog", { name: "整理为方案" });
    const requests: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && /\/api\/(messages|tasks|rounds|collaboration\/plans)$/.test(request.url())) {
        requests.push(request.url());
      }
    });
    const text = "核对封面配色\n保留标题样式和图片比例。";
    await expect(more).toHaveCount(0);
    await field.fill(text);
    await expect(plan).toHaveCount(0);
    await more.click();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await expect(plan).toHaveCount(0);
    await openPlan();
    await expect(dialog).toContainText("一位负责实施，另一位独立审核");
    await expect(dialog.getByRole("textbox", { name: "方案内容", exact: true })).toHaveValue(text);
    await dialog.getByRole("textbox", { name: "方案内容", exact: true }).fill("改写窗口中的方案");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(field).toHaveValue(text);
    await page.reload();
    await expect(field).toHaveValue(text);
    await field.press("End");
    await page.keyboard.insertText(" @校");
    await field.press("Enter");
    await openPlan();
    await expect(page.locator(".composer-status-row")).toContainText("请先发送");
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "移除 校对员" }).click();
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "cover.txt", mimeType: "text/plain", buffer: Buffer.from("cover"),
    });
    await openPlan();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".composer-status-row")).toContainText("整理为方案");
    expect(requests).toEqual([]);
  });
});

test("Atelier cancels an attachment send after switching conversations even if the user returns before encoding", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const nav = page.getByLabel("对话列表", { exact: true });
    const sent: string[] = [];
    page.on("request", request => {
      if (request.url().endsWith("/api/messages")) sent.push(request.url());
    });
    await nav.getByText("默认对话", { exact: true }).click();
    await field.fill("only in A");
    await field.evaluate(el => {
      const data = new DataTransfer();
      data.items.add(new File(["pasted"], "paste.txt", { type: "text/plain" }));
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function() {
        await new Promise<void>(resolve => window.addEventListener("resume-test-read", () => resolve(), { once: true }));
        return read.call(this);
      };
    });
    const attachment = page.getByRole("button", { name: "移除附件 paste.txt" });
    await expect(attachment).toBeVisible();
    await field.press("Enter");
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(field).toHaveValue("");
    await expect(attachment).toHaveCount(0);
    await nav.getByText("默认对话", { exact: true }).click();
    await expect(field).toBeEnabled();
    await page.evaluate(() => window.dispatchEvent(new Event("resume-test-read")));
    await expect(page.locator(".composer-status-row")).toContainText("原消息未发送");
    await expect(field).toHaveValue("only in A");
    await expect(attachment).toBeVisible();
    expect(sent).toEqual([]);
  });
});

test("pasted member addresses require an explicit recipient or plain text choice before discussion dispatch", async ({ page }) => {
  await withWorkspace(page, async () => {
    const sent: Array<{ body: string; mentions: string[] }> = [];
    page.on("request", request => {
      if (request.url().endsWith("/api/messages") && request.method() === "POST") sent.push(request.postDataJSON());
    });
    await page.getByRole("radio", { name: "讨论" }).click();
    const body = page.getByTestId("message-body");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const choice = page.getByRole("button", { name: "提及 @校对员", exact: true });
    const plain = page.getByRole("button", { name: "仅作文字" });
    const value = "@校对员 下一步核对省略号的数量";
    await body.focus();
    await page.keyboard.insertText(value);
    await expect(choice).toBeVisible();
    await expect(send).toBeDisabled();
    await body.press("Enter");
    await expect(choice).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(body).toBeFocused();
    await expect(body).toHaveValue(value);
    await expect(choice).toHaveCount(0);
    await expect(page.getByRole("button", { name: "移除 校对员" })).toBeVisible();
    expect(sent).toHaveLength(0);
    await body.press("Enter");
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ body: value, mentions: ["review"] });

    const literal = "@校对员，今天先讨论";
    await body.fill(literal);
    await expect(send).toBeDisabled();
    await plain.click();
    await expect(send).toBeEnabled();
    expect(sent).toHaveLength(1);
    await send.click();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]).toMatchObject({ body: literal, mentions: [] });

    for (const text of ["> @校对员 引用", "`@校对员 样例`", "甲@校对员.com", "@Implementation.example.com", "@校对员甲", "问问 @校对员 进度"]) {
      await body.fill(text);
      await expect(plain).toHaveCount(0);
      await expect(send).toBeEnabled();
    }
    await body.fill(literal);
    await expect(choice).toBeVisible();
    await page.getByRole("radio", { name: "快速修改" }).click();
    await expect(plain).toHaveCount(0);
    await expect(send).toBeDisabled();
  });
});

test("ambiguous pasted names keep punctuation, never pick a member by order and fit a narrow composer", async ({ page }) => {
  await withWorkspace(page, async () => {
    await page.getByRole("radio", { name: "讨论" }).click();
    await page.setViewportSize({ width: 320, height: 700 });
    const body = page.getByTestId("message-body");
    await body.fill("＠明鉴、@校对员：请核对两处");
    const choices = page.getByRole("group", { name: "确认提及" });
    await expect(choices.getByRole("button", { name: /提及 @明鉴#/ })).toHaveCount(2);
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    await expect.poll(() => page.locator(".composer-editor").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await choices.getByRole("button", { name: "提及 @明鉴#west" }).click();
    await expect(body).toHaveValue("@明鉴#west、@校对员：请核对两处");
    await choices.getByRole("button", { name: "提及 @校对员" }).click();
    await expect(body).toHaveValue("@明鉴#west、 @校对员：请核对两处");
    await expect(choices).toHaveCount(0);
    await expect(page.locator(".composer-chip")).toHaveCount(2);
  }, false, store => {
    for (const id of ["east", "west"]) store.addRole({ id, name: "明鉴", kind: "review", agentConfig: "none", backend: "none" });
  });
});

test("literal addresses reset with text and task changes while confirmed chips stay with the draft", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const picker = page.getByLabel("当前任务", { exact: true });
    await page.getByLabel("对话列表", { exact: true }).getByText("阅读列表", { exact: true }).click();
    const first = await addTask(page, "主屏排版");
    const second = await addTask(page, "书签同步");
    await page.getByRole("radio", { name: "讨论" }).click();
    const plain = page.getByRole("button", { name: "仅作文字" });
    const send = page.getByRole("button", { name: "发送", exact: true });
    await field.fill("  @校对  ");
    await expect(plain).toHaveCount(0);
    const value = "  @校对员，给这段加批注   ";
    await field.fill(value);
    await plain.click();
    await expect(send).toBeEnabled();
    for (const target of [first, second, ""]) {
      await picker.selectOption(target);
      await expect(plain).toBeVisible();
      await expect(send).toBeDisabled();
      await plain.click();
    }
    await field.fill(value + "再查一遍");
    await expect(plain).toBeVisible();
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.getByRole("option", { name: /@校对员/ }).click();
    await expect(field).toHaveValue(value + "再查一遍");
    await picker.selectOption(first);
    await expect(page.getByRole("button", { name: "移除 校对员" })).toBeVisible();
    await expect(send).toBeEnabled();
    await expect(plain).toHaveCount(0);
  }, false, seedTaskChat);
});
