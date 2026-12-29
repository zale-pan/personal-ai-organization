import { expect, test } from "@playwright/test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });

test.describe("Atelier task preview", () => {
  test.use({ hasTouch: true });
  test("reads a different task without retargeting the draft", async ({ page }, info) => {
    const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
    if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
    const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
    const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
    const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
    const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "task-preview-"));
    const store = WorkspaceStore.initialize(root, "阅读列表", []);
    store.addRole({ id: "one", name: "校对员", kind: "review", backend: "none", agentConfig: "none" });
    const task = (name: string, body: string) => {
      const id = store.createDraftTask(name).id;
      const round = store.createDraftRound(id, name);
      const message = store.sendMessage({ author: "user", body });
      store.db.prepare(
        "INSERT INTO collaboration_plans(plan_id,version,project_id,request_id,task_id,round_id,candidate_id,title,body," +
        "paths_json,inputs_json,acceptance_json,budget_json,visibility_json,state,fingerprint,source_message_id,created_at,updated_at) " +
        "VALUES (?,1,?,?,?,?,'candidate',?,?,'[]','[]','[]','{}','[]','draft','fp',?,'2026','2026')",
      ).run(id, store.projectId, id, id, round.id, name, body, message.id);
      return id;
    };
    const first = task("首页排版", "首页标题左对齐");
    const second = task("书签同步", "对比书签时间戳");
    task("长任务" + "阅读进度".repeat(10), "检查旧记录");
    const token = "preview-local";
    const server = await startServer({ store, autoDiscoverEnabled: false }, { token, staticDir: resolve(PA_BUILD_DIR) });
    try {
      const sends: string[] = [];
      page.on("request", r => { if (r.method() === "POST" && r.url().endsWith("/api/messages")) sends.push(r.url()); });
      await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
      await page.goto(server.url);
      const field = page.getByTestId("message-body");
      const picker = page.getByLabel("当前任务", { exact: true });
      const search = page.getByRole("combobox", { name: "搜索当前对话的任务" });
      const dialog = page.getByRole("dialog", { name: "切换当前任务" });
      const messages = page.getByRole("dialog", { name: "本任务消息 · 书签同步" });
      await picker.selectOption(first);
      await field.fill("首页的未发草稿");
      await page.getByRole("button", { name: "@ 提及" }).click();
      await page.getByRole("option", { name: /@校对员/ }).click();
      const draft = await field.inputValue();
      await page.getByLabel("attachment", { exact: true }).setInputFiles({
        name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("draft"),
      });
      await field.press("Alt+j");
      for (const query of ["普通对话", "不存在的任务"]) {
        await search.fill(query);
        await search.press("Control+Enter");
        await expect(search).toBeFocused();
        await expect(dialog.getByRole("button", { name: /^查看消息/ })).toHaveCount(0);
      }
      await search.fill("书签");
      await search.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, repeat: true, bubbles: true });
      await expect(search).toBeFocused();
      for (const shortcut of ["Control+Enter", "Meta+Enter"]) {
        if (shortcut === "Meta+Enter") { await field.press("Alt+j"); await search.fill("书签"); }
        await search.press(shortcut);
        await expect(messages).toContainText("对比书签时间戳");
        await messages.getByRole("searchbox").dispatchEvent("keydown", { key: "Enter", repeat: true, bubbles: true });
        await expect(messages).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(field).toBeFocused();
        await expect(picker).toHaveValue(first);
      }
      const opener = page.getByRole("button", { name: "搜索并切换任务" });
      await opener.click();
      await expect(dialog.locator('[role="listbox"] button')).toHaveCount(0);
      await dialog.screenshot({ path: info.outputPath("preview.png") });
      await page.setViewportSize({ width: 340, height: 630 });
      await expect(dialog).toBeInViewport({ ratio: 1 });
      await dialog.screenshot({ path: info.outputPath("preview-narrow.png") });
      expect(await dialog.locator(".task-chooser-results").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const view = dialog.getByRole("button", { name: "查看消息 · 书签同步" });
      const row = dialog.getByRole("option", { name: /书签同步/ });
      expect(Math.abs((await row.boundingBox())!.y - (await view.boundingBox())!.y)).toBeLessThan(1);
      await view.tap();
      await expect(messages).toContainText("对比书签时间戳");
      await page.keyboard.press("Escape");
      await expect(opener).toBeFocused();
      await expect(picker).toHaveValue(first);
      await expect(field).toHaveValue(draft);
      await expect(page.getByRole("button", { name: "移除 校对员" })).toBeVisible();
      await expect(page.getByRole("button", { name: "移除附件 draft.txt" })).toBeVisible();
      await field.press("Alt+j");
      await search.fill("书签");
      await search.press("Enter");
      await expect(picker).toHaveValue(second);
      await expect(field).toBeFocused();
      expect(sends).toEqual([]);
    } finally {
      await server.close();
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

test("Atelier conversation marks follow visible counts across navigation, scope changes and reload", async ({ page }) => {
  test.setTimeout(50_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const base = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-marks-"));
  const [root, otherRoot] = [join(base, "project"), join(base, "other")];
  mkdirSync(root); mkdirSync(otherRoot);
  const store = WorkspaceStore.initialize(root, "同名项目", [
    { id: "editor", name: "编辑", kind: "implementation" }, { id: "guest", name: "访客", kind: "review" },
  ]);
  const other = WorkspaceStore.initialize(otherRoot, "同名项目", []);
  other.renameConversation("default", "正文");
  other.close();
  const appendix = store.createConversation({ title: "附录" }).id;
  store.sendMessage({ conversationId: appendix, author: "owner", body: "旧资料" });
  for (let i = 0; i < 100; i++) store.createConversation({ title: "校对稿 " + i });
  store.renameConversation("default", "正文");
  // The initial view opens the most recently updated conversation. Windows can tie timestamps.
  const latest = Date.parse(store.listConversations()[0].updatedAt);
  store.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = 'default'").run(new Date(latest + 1).toISOString());
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "synthetic-marks";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const nav = page.getByLabel("对话列表", { exact: true });
  const row = (title: string) => nav.locator(".nav-conv-row").filter({ has: page.getByText(title, { exact: true }) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const refresh = async () => {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/state");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await response;
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  const stored = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("atelier:conversation-marks:"))
    .map(k => localStorage.getItem(k)));
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1320, height: 820 });
    await page.goto(server.url);
    await expect(nav.locator(".nav-conv-row")).toHaveCount(102);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.getByTitle("切换到浅色主题").click();
    await expect(nav.locator("[data-unread]")).toHaveCount(0);
    const first = row("正文");
    const conversation = first.locator(".nav-conv-main");
    const actions = first.locator(".nav-conv-actions");
    await row("校对稿 1").locator(".nav-conv-main").click();
    await conversation.click();
    await expect(conversation).toHaveAttribute("aria-current", "true");
    await expect(actions).toHaveCSS("opacity", "1");
    await page.mouse.move(750, 300);
    await expect(conversation).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "0");
    await expect(actions).toHaveCSS("pointer-events", "none");
    await page.keyboard.press("Tab");
    await expect(button("置顶对话 正文")).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "1");
    await page.keyboard.press("Shift+Tab");
    await expect(conversation).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "1");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(first).toHaveAttribute("data-pinned", "true");
    store.renameConversation(appendix, "附录修订");
    await refresh();
    await expect(row("附录修订")).toBeVisible();
    await expect(nav.locator("[data-unread]")).toHaveCount(0);
    store.sendMessage({ conversationId: appendix, author: "owner", body: "新标记" });
    await refresh();
    await expect(row("附录修订")).toHaveAttribute("data-unread", "1");
    await expect(nav.locator(".nav-conv-row").first()).toContainText("正文");
    await button("1 个未读").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(1);
    await button("显示全部").click();
    await page.getByRole("button", { name: /待我处理/ }).first().click();
    store.sendMessage({ conversationId: "default", author: "owner", body: "看板期间的新消息" });
    await refresh();
    await expect(first).toHaveAttribute("data-unread", "1");
    await button("返回对话").click();
    await expect(first).not.toHaveAttribute("data-unread", "1");
    const visibility = (hidden: boolean) => page.evaluate(value => {
      if (value) Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      else Reflect.deleteProperty(document, "visibilityState");
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await visibility(true);
    store.sendMessage({ conversationId: "default", author: "owner", body: "窗口隐藏期间的新消息" });
    await refresh();
    await expect(first).toHaveAttribute("data-unread", "1");
    await visibility(false);
    await expect(first).not.toHaveAttribute("data-unread", "1");
    const baseline = await stored();
    expect(baseline).toHaveLength(1);
    expect(baseline[0]).not.toMatch(/正文|新标记|看板期间|附录修订/);
    for (const empty of [true, false]) {
      await page.route("**/api/state?*", async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.conversations = empty ? [] : json.conversations.map((c: object) => ({ ...c, projectId: "unrelated" }));
        await route.fulfill({ response, json });
      }, { times: 1 });
      await refresh();
      expect(await stored()).toEqual(baseline);
    }
    await page.reload();
    await expect(first).toHaveAttribute("data-pinned", "true");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(row("附录修订")).toHaveAttribute("data-unread", "1");
    await button("应用设置").click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("guest");
    await button("关闭 (Esc)").click();
    await expect(button("返回我的视角")).toBeVisible();
    await expect(nav.locator("[data-unread],[data-pinned]")).toHaveCount(0);
    store.sendMessage({ conversationId: appendix, author: "owner", body: "仅供编辑", audience: ["editor"] });
    await refresh();
    await expect(nav.locator("[data-unread]")).toHaveCount(0);
    await button("返回我的视角").click();
    await expect(row("附录修订")).toHaveAttribute("data-unread", "2");
    await expect(first).toHaveAttribute("data-pinned", "true");
    const switchProject = async (path: string) => {
      await page.locator(".toc-switcher-summary").click();
      await button("输入路径").click();
      await page.getByLabel("switch-project-path").fill(path);
      await button("打开目录").click();
      await expect(page.locator(".toc-switcher-summary")).toHaveAttribute("title", path);
    };
    // A rejected save from the previous binding must not disable persistence
    // on the next one. Delay just this write, without changing the real store.
    await page.evaluate(() => {
      const marks = () => new Promise(resolve => window.addEventListener("late-rejection", () => resolve({ok: false}), { once: true }));
      Object.assign(window, { desktopAPI: { recent: { marks } } });
    });
    await row("附录修订").hover();
    await button("置顶对话 附录修订").click();
    await expect(row("附录修订")).toHaveAttribute("data-pinned", "true");
    await page.evaluate(() => Reflect.deleteProperty(window, "desktopAPI"));
    await switchProject(otherRoot);
    await expect(first).toBeVisible();
    await expect(nav.locator("[data-unread],[data-pinned]")).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event("late-rejection")));
    await first.hover();
    await button("置顶对话 正文").click();
    await expect(first).toHaveAttribute("data-pinned", "true");
    await expect(page.getByText(/本机存储不可用/)).toHaveCount(0);
    expect((await stored()).filter(item => item?.includes('"pins":["default"]'))).toHaveLength(2);
    await switchProject(root);
    await expect(first).toHaveAttribute("data-pinned", "true");
    await page.getByTitle("切换到深色主题").click();
    await page.setViewportSize({ width: 320, height: 780 });
    await button("项目导航").click();
    await button("更多操作 正文").click();
    await expect(button("取消置顶 正文")).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath("navigation-dark-narrow.png") });
    await button("取消置顶 正文").click();
    await expect(nav.locator("[data-pinned]")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  } finally {
    await server.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});

test("Atelier task selection keeps a readable preview when switching boards and narrowing the window", async ({ page }) => {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-tasks-"));
  const store = WorkspaceStore.initialize(root, "书稿", []);
  const first = store.createDraftTask("核对页码");
  const title = "补齐每一章的插图出处和脚注。".repeat(8);
  const second = store.createDraftTask(title, undefined, [first.id]);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "synthetic-tasks";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1320, height: 760 });
    await page.goto(server.url);
    await page.getByRole("button", { name: "待我处理", exact: true }).click();
    await page.getByRole("button", { name: "全部任务" }).click();
    const choose = (id: string) => page.locator(`[data-work-id="${id}"] .at-title button`);
    const preview = page.getByRole("region", { name: "任务详情", exact: true });
    await choose(first.id).click();
    await expect(preview.getByRole("heading")).toHaveText("核对页码");
    await choose(second.id).click();
    await expect(preview.getByRole("heading")).toHaveText(title);
    await expect(preview).toContainText("前置任务 · 核对页码");
    const heading = preview.getByRole("heading");
    const headingLines = () => heading.evaluate(node => Math.round(node.clientHeight / parseFloat(getComputedStyle(node).lineHeight)));
    await expect.poll(headingLines).toBe(2);
    const expand = preview.getByRole("button", { name: "展开全文" });
    await expect(expand).toBeVisible();
    await expand.click();
    await expect.poll(headingLines).toBeGreaterThan(2);
    await expect(preview.getByRole("button", { name: "收起全文" })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 640 });
    await preview.getByRole("button", { name: "收起详情" }).click();
    await expect(preview).toBeHidden();
    await expect(choose(second.id)).toBeFocused();
    await choose(first.id).click();
    await expect(preview).toBeVisible();
    await expect(choose(first.id)).toHaveAttribute("aria-pressed", "true");
    expect(await page.locator(".at-board-body").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Atelier recent conversations finds linked task names and changed paths without retargeting the draft", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "recent-tasks-"));
  const store = WorkspaceStore.initialize(root, "校样", [{ id: "editor", name: "编辑", kind: "implementation", backend: "none" }]);
  store.renameConversation("default", "正文");
  store.createConversation({ title: "地图索引" });
  const appendix = store.createConversation({ title: "附录" }).id;
  const task = store.createDraftTask("核对地名");
  const round = store.createDraftRound(task.id, "草稿");
  const source = store.sendMessage({ conversationId: appendix, author: "owner", body: "内部批注" });
  store.db.prepare(
    "INSERT INTO collaboration_plans(plan_id,version,project_id,request_id,task_id,round_id,candidate_id,title,body," +
    "paths_json,inputs_json,acceptance_json,budget_json,visibility_json,state,fingerprint,source_message_id,created_at,updated_at) " +
    "VALUES (?,1,?,?,?,?,'candidate','补充注释','说明','[]','[]','[]','{}','[]','draft','fp',?,'2026','2026')",
  ).run(task.id, store.projectId, task.id, task.id, round.id, source.id);
  const change = store.createDraftTask("Direct Build: 重绘地图");
  const edit = store.createDraftRound(change.id, "绘制");
  const message = store.sendMessage({ conversationId: appendix, author: "owner", body: "重绘地图" });
  writeFileSync(join(root, "base.txt"), "before");
  const candidate = await createSnapshotCandidate(store, {
    projectId: store.projectId, taskId: change.id, roundId: edit.id, operationId: "map", inputs: ["base.txt"], exclusions: [],
  });
  const directory = "illustrations/second-edition/appendix/maps/src";
  mkdirSync(join(candidate.sourcePath, directory), { recursive: true });
  writeFileSync(join(candidate.sourcePath, directory, "Map.txt"), "文件内容不应命中");
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('map',?,?,?,'editor',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, appendix, message.id, candidate.candidateId, change.id, edit.id);
  const token = "local-recent-tasks";
  const server = await startServer({ store, autoDiscoverEnabled: false }, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    const nav = page.getByLabel("对话列表", { exact: true });
    const field = page.getByTestId("message-body");
    const target = page.getByLabel("当前任务", { exact: true });
    const picker = page.getByRole("dialog", { name: "最近访问" });
    const query = picker.getByRole("combobox");
    const selected = picker.getByRole("option", { selected: true });
    const heading = page.locator(".masthead-title");
    await nav.getByText("附录", { exact: true }).click();
    await expect(heading).toHaveText("附录");
    await target.selectOption(task.id);
    await field.fill("待发送批注");
    await nav.getByText("正文", { exact: true }).click();
    await expect(heading).toHaveText("正文");
    await field.fill("正文草稿");
    // Ctrl+Tab belongs to the browser, even after visiting another chat.
    expect(await field.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown",
      { key: "Tab", ctrlKey: true, bubbles: true, cancelable: true })))).toBe(true);
    await expect(picker).toHaveCount(0);
    await field.press("Control+Shift+k");
    await query.fill("地图");
    await expect(selected).toHaveAccessibleName("地图索引");
    await query.press("ArrowDown");
    await expect(selected).toHaveAccessibleDescription("任务 · 重绘地图，草稿");
    for (const term of ["内部批注", "待发送批注", "文件内容不应命中", task.id]) {
      await query.fill(term);
      await expect(picker.getByRole("option")).toHaveCount(0);
    }
    for (const term of ["补充注释", "核对地名"]) {
      await query.fill(term);
      await expect(selected).toHaveAccessibleName("附录");
      await expect(selected).toHaveAccessibleDescription("任务 · " + term + "，草稿");
    }
    await query.fill(" SRC\\map ");
    await expect(selected).toHaveAccessibleDescription("文件 · " + directory + "/Map.txt，草稿");
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(picker).toBeInViewport({ ratio: 1 });
    expect(await selected.locator(".recent-path").evaluate(el => {
      const box = el.getBoundingClientRect();
      const path = el.querySelector("bdi")!.getBoundingClientRect();
      return path.left < box.left && Math.abs(path.right - box.right) < 1;
    })).toBe(true);
    await picker.screenshot({ path: info.outputPath("recent-file.png") });
    await page.setViewportSize({ width: 1280, height: 720 });
    await query.press("Enter");
    await expect(field).toHaveValue("待发送批注");
    await expect(field).toBeFocused();
    await expect(target).toHaveValue(task.id);
    await field.press("Control+Shift+k");
    await query.press("Enter");
    await expect(field).toHaveValue("正文草稿");
    await field.press("Control+Shift+k");
    await query.fill("src/map");
    await expect(selected).toHaveAccessibleName("附录");
    await page.route("**/api/state?**", async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.taskFilePaths.map.updatedAt = "stale";
      await route.fulfill({ response, json });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(picker.getByRole("option")).toHaveCount(0);
    await query.press("Enter");
    await expect(query).toBeFocused();
    await query.press("Escape");
    await page.unrouteAll({ behavior: "wait" });
    await expect(heading).toHaveText("正文");
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("editor");
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByRole("button", { name: "返回我的视角" })).toBeVisible();
    await heading.getByRole("button", { name: "最近访问" }).click();
    await query.fill("src/map");
    await expect(picker.getByRole("option")).toHaveCount(0);
    await query.fill("核对地名");
    await expect(selected).toHaveAccessibleDescription("任务 · 核对地名");
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Atelier returns to the selected filtered task from a linked conversation without replacing history", async ({ page }) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { createSnapshotCandidate } = await import(moduleURL("packages/workspace/candidates.ts"));
  const base = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-board-return-"));
  const root = join(base, "book"), other = join(base, "other");
  mkdirSync(root);
  mkdirSync(other);
  WorkspaceStore.initialize(other, "新项目", []).close();
  const store = WorkspaceStore.initialize(root, "校对", [{ id: "editor", name: "编辑", kind: "implementation", backend: "none" }]);
  const appendix = store.createConversation({ title: "附录" }).id;
  writeFileSync(join(root, "page.txt"), "before");
  store.createDraftTask("核对出版日期");
  for (let i = 0; i < 12; i++) {
    const task = store.createDraftTask("Direct Build: 排版 " + i);
    const round = store.createDraftRound(task.id, "排版");
    const message = store.sendMessage({ conversationId: appendix, author: "owner", body: "排版 " + i });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: "sample-" + i,
      inputs: ["page.txt"], exclusions: [],
    });
    writeFileSync(join(candidate.sourcePath, "page.txt"), "after");
    store.db.prepare(
      "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES (?,?,?,?,'editor',?,?,?,'ready','2026-12-01','2026-12-01')",
    ).run("book-" + i, store.projectId, appendix, message.id, candidate.candidateId, task.id, round.id);
  }
  store.renameConversation("default", "正文");
  store.db.prepare("UPDATE conversations SET updated_at=? WHERE id='default'")
    .run(new Date(Date.parse(store.listConversations()[0].updatedAt) + 1).toISOString());
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "synthetic-board-return";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const heading = page.locator(".masthead-title");
    const back = button("返回项目任务");
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1320, height: 610 });
    await page.goto(server.url);
    await expect(heading).toHaveText("正文");
    await button("项目任务").click();
    const filter = page.getByRole("searchbox", { name: "筛选任务" });
    await button("待处理").click();
    await filter.fill("排版");
    const list = page.locator(".at-board-body");
    const selected = list.locator("article[data-work-id]").nth(10);
    await selected.locator(".at-title button").click();
    const link = selected.getByRole("button", { name: /原对话.*附录/ });
    await expect(link).toBeVisible();
    const top = await list.evaluate(el => el.scrollTop);
    expect(top).toBeGreaterThan(0);
    await link.click();
    await expect(heading).toHaveText("附录");
    await expect(back).toBeEnabled();
    await expect(button("后退到「正文」")).toBeEnabled();
    await back.click();
    await expect(filter).toHaveValue("排版");
    await expect(button("待处理")).toHaveAttribute("aria-pressed", "true");
    await expect(link).toBeFocused();
    expect(Math.abs(await list.evaluate(el => el.scrollTop) - top)).toBeLessThanOrEqual(2);
    await button("返回对话").click();
    await expect(back).toHaveCount(0);
    await button("项目任务").click();
    await expect(filter).toHaveValue("");
    await page.locator("[data-board-chat]").first().click();
    await expect(back).toBeEnabled();
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(back).toBeInViewport({ ratio: 1 });
    await expect(button("会话流转")).toBeInViewport({ ratio: 1 });
    await back.focus();
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(heading).toHaveText("正文");
    await expect(back).toHaveCount(0);
    await button("前进到「附录」").click();
    await expect(heading).toHaveText("附录");
    await expect(back).toHaveCount(0);
    await page.setViewportSize({ width: 1320, height: 680 });
    const revisit = async () => {
      await button("项目任务").click();
      await filter.fill("排版");
      await page.locator("[data-board-chat]").first().click();
      await expect(back).toBeEnabled();
    };
    await revisit();
    await button("应用设置").click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("editor");
    await button("关闭 (Esc)").click();
    await expect(button("返回我的视角")).toBeVisible();
    await expect(back).toHaveCount(0);
    await button("返回我的视角").click();
    await expect(back).toHaveCount(0);
    await revisit();
    await page.locator(".toc-switcher-summary").click();
    await button("输入路径").click();
    await page.getByLabel("switch-project-path").fill(other);
    await button("打开目录").click();
    await expect(page.locator(".toc-switcher-summary")).toHaveAttribute("title", other);
    await expect(back).toHaveCount(0);
  } finally {
    await server.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Atelier dual agents stop before adoption and rollback survives closure", async ({ page }) => {
  test.setTimeout(90_000);
  if (!process.env.PA_TEST_ROOT || !process.env.PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { CollaborationStore } = await import(moduleURL("packages/collaboration/collaboration-store.ts"));
  const base = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "atelier-pair-"));
  const root = join(base, "project");
  mkdirSync(root);
  const file = join(root, "input.txt");
  writeFileSync(file, "alpha\n");
  const store = WorkspaceStore.initialize(root, "Atelier Demo", [
    { id: "impl", name: "实施人", kind: "implementation", backend: "deepseek-harness", agentConfig: "deepseek-harness" },
    { id: "review", name: "审核人", kind: "review", backend: "codex-app-server", agentConfig: "codex-app-server" },
  ]);
  new CollaborationStore(store).setConfig({
    expectedRevision: 0, requestId: "roles", implementationRoleId: "impl", reviewRoleId: "review", discussionRoleId: null,
  });
  store.sendMessage({ author: "owner", body: "把文件内容改成 alpha-verified" });
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false,
    codexConfig: { executable: process.execPath, appServerArgs: [fixture, "watch-approved", join(base, "trace.jsonl")],
      versionArgs: [fixture, "--version", "ready"], expectedVersion: "0.169.0-alpha.11.1", model: "gpt-5.3-codex" },
    dshConfig: { executable: process.execPath, dshArgs: [
      resolve("tests/product/fixtures/dsh-runtime.ts"), "proposal-json", join(base, "dsh.jsonl"),
    ] },
  };
  const token = "isolated-pair-test";
  const server = await startServer(host, { token, staticDir: resolve(process.env.PA_BUILD_DIR) });
  try {
    const button = (name: string) => page.getByRole("button", {name, exact: true});
    await page.addInitScript((t: string) => localStorage.setItem("pa_token", t), token);
    await page.goto(server.url);
    await button("整理为方案").click({timeout: 5000});
    await page.getByPlaceholder("项目内的相对文件路径").fill("input.txt");
    await page.getByLabel("验收条件", {exact: true}).fill("内容为 alpha-verified");
    await button("保存并送审").click();
    await expect(page.getByTestId("plan-card")).toContainText("审核人建议批准方案。", {timeout: 12000});
    await expect(page.locator(".msg-agent-body").filter({ hasText: "审核人建议批准方案。" })).toHaveCount(1);
    await expect(page.locator("body")).not.toContainText("USER CONFIRMATION");
    await expect(page.locator("body")).not.toContainText("PLAN REVIEW APPROVED");
    const brief = new CollaborationStore(store).listPlans()[0].reviewBrief;
    expect(brief).toContain("USER CONFIRMATION: NONE");
    expect(brief).toContain("PLAN REVIEW APPROVED");
    await button("待我处理").click();
    const pendingSearch = page.getByRole("searchbox", { name: "筛选任务" });
    await pendingSearch.fill("待批准");
    const planLink = page.locator("[data-board-key][aria-label='查看方案']");
    await planLink.click();
    await expect(page.getByTestId("plan-card")).toBeInViewport();
    await button("返回待我处理").click();
    await expect(pendingSearch).toHaveValue("待批准");
    await expect(planLink).toBeFocused();
    await button("返回对话").click();
    await expect(button("返回待我处理")).toHaveCount(0);
    await button("批准并开始实施").click({timeout: 12000});
    await expect(page.getByTestId("development-round-card").getByRole("button", {name:"审查改动"})).toBeVisible({timeout: 18000});
    expect(readFileSync(file, "utf8")).toBe("alpha\n");
    await expect(page.getByTestId("development-round-card")).toHaveCount(1);
    const round = page.getByTestId("development-round-card");
    await round.scrollIntoViewIfNeeded();
    await expect(round.locator("button:visible")).toHaveCount(1);
    await expect(round.locator(".round-decision")).toContainText("input.txt");
    await expect(round.locator(".round-decision")).toContainText("尚未写入项目");
    await expect(round.locator(".change-summary")).toContainText("提交 1 个文件");
    await expect(round.locator(".change-lines")).toHaveCount(0);
    await expect(round).toHaveClass(/awaiting-decision/);
    await expect(page.getByTestId("plan-card")).not.toContainText("已安排实施");
    await expect(page.getByTestId("plan-card").locator(".stamp-adopted")).toHaveCount(0);
    await expect(round.getByText("未执行自动化检查")).toBeHidden();
    await round.screenshot({ path: test.info().outputPath("verified.png") });
    await expect(page.locator(".studio-inspector .question-outline")).toHaveCount(0);
    await expect(page.locator(".studio-inspector").getByRole("button", { name: "定位提问 把文件内容改成 alpha-verified" })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("verified-conversation.png") });
    const disclosure = round.locator(".round-log > summary");
    await disclosure.click();
    await expect(round.getByText("未执行自动化检查")).toBeVisible();
    await button("查看改动预览").click();
    await expect(round.getByTestId("candidate-diff-preview")).toContainText("alpha-verified");
    await button("收起改动预览").click();
    let discardQuestion = "";
    page.once("dialog", dialog => { discardQuestion = dialog.message(); void dialog.dismiss(); });
    await button("放弃本轮并收尾").click();
    expect(discardQuestion).toContain("不能再采纳");
    await expect(round.getByRole("button", { name: "审查改动" })).toBeEnabled();
    expect(readFileSync(file, "utf8")).toBe("alpha\n");
    await disclosure.click();
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: 360, height: 780 });
    await expect(round.getByRole("button", { name: "审查改动" })).toBeVisible();
    expect(await round.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await round.screenshot({ path: test.info().outputPath("verified-narrow.png") });
    await page.setViewportSize({ width: 390, height: 540 });
    const stream = page.locator(".messages.stream-scroll");
    // Let the timeline finish following the end at its new size before
    // simulating a reader scrolling up. The resize can otherwise undo it.
    await stream.evaluate(el => new Promise<void>(resolve => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(el);
    }));
    await stream.evaluate(el => { el.scrollTop = 0; });
    const header = page.locator(".proofing-masthead");
    await expect(header.locator(".new-msg-pill")).toBeInViewport({ ratio: 1 });
    await expect(header.locator(".masthead-title")).toBeInViewport({ ratio: 1 });
    await expect(header.getByRole("button", { name: /待采纳改动/ })).toBeInViewport({ ratio: 1 });
    await expect(header.getByRole("button", { name: "会话流转" })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath("jump-task.png") });
    await header.locator(".new-msg-pill").press("Enter");
    await expect(header.locator(".new-msg-pill")).toHaveCount(0);
    await page.setViewportSize(viewport);

    // Show synthetic running, retry and failure states without changing
    // the verified round or sending another operation to the server.
    const stateRoute = "**/api/state?*";
    const rejected = "independent review explicitly rejected candidate (REVIEW REJECTED)";
    let phase: object = {};
    let probes = 0;
    let allowed = 0;
    let longConversation = false;
    await page.route(stateRoute, async route => {
      const response = await route.fetch();
      const json = await response.json();
      const rounds = json.developmentRounds ?? json.collaboration.developmentRounds;
      const current = rounds[0];
      Object.assign(current, phase);
      if (current.jobId === "stopped-impl") {
        json.queue = [{ id: current.jobId, projectId: current.projectId, taskId: current.taskId,
          roundId: current.roundId, state: "interrupted_unknown", unknownLiveCleared: probes >= 2 }];
        json.queueAcknowledgedIds = allowed ? [current.jobId] : [];
      }
      if (longConversation) {
        const plan = json.collaboration.plans.find((p: { planId: string }) => p.planId === current.planId);
        plan.acceptance = [
          ...Array.from({ length: 5 }, (_, i) => ({ id: "A" + i, assertion: "[独立审查] " + "核对阅读记录和章节顺序。".repeat(4) })),
          { id: "C1", assertion: JSON.stringify({ argv: ["node", "check.cjs"], cwd: "." }) },
        ];
        // A passing result for a different command must not satisfy the planned check.
        current.checks = [{ id: "C1", argv: ["node", "other.cjs"], cwd: ".", exitCode: 0 }];
        current.conflicts = ["sections/".repeat(25) + "a.ts", "b.ts", "c.ts"].map(path => ({ path, operation: "modify", reason: "edited" }));
        current.applyHistory = { status: "partial", paths: ["first.cjs"] };
        json.messages.push(...Array.from({ length: 24 }, (_, i) => ({
          id: "chapter-" + i, author: "owner", roleId: null, audience: [], attachments: [],
          conversationId: json.activeConversationId, createdAt: new Date(Date.parse(current.updatedAt) + i * 1000).toISOString(),
          body: "第 " + (i + 1) + " 节的阅读记录可以保存在本地吗？",
        })));
      }
      if (current.reviewResultMessageId === "old-approval") current.reviewResultMessageId = current.manifest.reviewResultMessageId;
      if (current.parentRoundId === "parent-rejected") {
        const started = Date.parse(current.createdAt);
        rounds.push({ ...current, id: "parent-rejected", parentRoundId: null, state: "failed", failureReason: rejected,
          reviewSessionId: "parent-session", reviewJobId: "parent-job", reviewResultMessageId: "parent-answer",
          createdAt: new Date(started - 2000).toISOString(), updatedAt: new Date(started - 500).toISOString() });
        json.messages?.push({ id: "parent-answer", author: "审核人", roleId: current.manifest.reviewRoleId,
          audience: [], attachments: [], conversationId: json.activeConversationId, createdAt: new Date(started - 1000).toISOString(),
          body: "REVIEW REJECTED: 先核对文件内容。", source: { sessionId: "parent-session" } });
      }
      if (current.reviewResultMessageId === "review-final" && json.messages) {
        json.messages.push(...["review-draft", "review-final"].map(id => ({
          id, author: "审核人", roleId: current.manifest.reviewRoleId, audience: [], attachments: [],
          conversationId: json.activeConversationId, createdAt: current.updatedAt,
          body: "REVIEW REJECTED: " + (id === "review-draft" ? "这是过程消息" : "没有覆盖空列表。"),
          source: { sessionId: current.reviewSessionId },
        })));
      }
      const progress = json.workSummary.find((w: { id: string }) => w.id === current.id);
      if (longConversation) Object.assign(progress, { label: "写入未完成" });
      if (current.state === "running") Object.assign(progress, { group: "running", label: "实施中", review: false });
      if (current.state === "unknown" || current.state === "failed") {
        Object.assign(progress, { label: current.state === "unknown" ? "待核实" : "待修正", detail: current.failureReason });
      }
      await route.fulfill({ response, json });
    });
    const outcome = round.locator(".round-outcome");
    const inspector = page.locator(".studio-inspector .at-summary");
    longConversation = true;
    await page.reload();
    const pane = page.locator(".studio-inspector");
    const checks = inspector.locator(".at-criteria");
    await expect(checks.locator("summary")).toContainText("1 项检查无记录");
    await expect(checks.locator("summary")).not.toContainText("1/1 通过");
    await expect(inspector.locator(".inspector-status")).toContainText("写入未完成");
    await expect(checks.locator("p:visible")).toHaveCount(0);
    await expect(inspector.getByText(/仅部分文件写入成功/)).toBeVisible();
    await expect(round.locator(".change-summary")).toContainText("first.cjs");
    await expect(round.locator(".change-summary")).not.toContainText("input.txt");
    await expect(round.locator(".round-outcome .signal-ok")).toHaveCount(0);
    await expect(inspector.locator(".at-files button:visible")).toHaveCount(2);
    await expect(inspector.locator(".at-files summary")).toContainText("1 个冲突");
    await expect(pane.locator(".question-list [aria-current]")).toBeInViewport();
    await expect(pane.locator(".inspector-member-row").last()).toBeInViewport({ ratio: 1 });
    expect(await pane.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await pane.locator(".question-list").evaluate(el => el.clientHeight)).toBeGreaterThan(135);
    await page.screenshot({ path: test.info().outputPath("inspector-long.png") });
    await inspector.locator(".at-files summary").click();
    await expect(inspector.locator(".at-files button:visible")).toHaveCount(4);
    await checks.locator("summary").press("Enter");
    await expect(checks.getByText(/无执行记录/)).toContainText("check.cjs");
    await page.getByTitle("切换到浅色主题").click();
    await page.setViewportSize({ width: 390, height: 760 });
    await button("显示右侧栏").click();
    await expect(inspector.getByText(/仅部分文件写入成功/)).toBeInViewport();
    await expect(checks.locator("p:visible")).toHaveCount(0);
    await expect(inspector.locator(".at-files button:visible")).toHaveCount(2);
    expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("inspector-narrow.png") });
    await page.keyboard.press("Escape");
    await expect(button("显示右侧栏")).toBeFocused();
    await page.setViewportSize(viewport);
    await page.getByTitle("切换到深色主题").click();
    longConversation = false;
    phase = { state: "running", jobId: "active-job", jobState: "running", writePermission: true,
      submission: null, reviewSessionId: null, reviewJobId: null, reviewResultMessageId: null };
    await page.reload();
    await expect(outcome).toContainText("实施人正在按方案修改副本");
    await expect(inspector).toContainText("实施人正在按方案修改副本");
    await expect(round.getByRole("button", { name: "停止实施" })).toBeEnabled();
    await disclosure.press("Enter");
    await expect(round.locator(".round-path [aria-current]")).toHaveText("实施");
    await expect(round).not.toContainText("实施中");
    await round.screenshot({ path: test.info().outputPath("running.png") });
    phase = { state: "failed", failureReason: rejected, reviewResultMessageId: "old-approval" };
    await page.reload();
    await expect(round).toContainText("未找到本轮验收原文");
    await expect(round.getByRole("button", { name: "查看验收原文" })).toHaveCount(0);
    await expect(inspector.getByRole("button", { name: "查看验收原文" })).toHaveCount(0);
    phase = { parentRoundId: "parent-rejected" };
    await page.reload();
    const parent = page.locator('[data-entry-id="round:parent-rejected"]');
    const current = round.filter({ hasText: "独立验收通过" });
    await expect(parent).toContainText("上次验收未通过 · 已重试");
    await expect(current.getByRole("button", { name: "审查改动" })).toBeEnabled();
    await expect(page.locator('[data-entry-id="msg:parent-answer"]')).toContainText("第 1 次验收未通过。");
    await expect(page.getByText("第 2 次验收通过。", { exact: true })).toBeVisible();
    await expect(page.locator('[data-entry-id="msg:parent-answer"] ~ [data-entry-id="round:parent-rejected"]')).toHaveCount(1);
    await expect(page.locator('[data-entry-id^="msg:"]:has-text("第 2 次验收通过。") ~ [data-current-work="true"]')).toHaveCount(1);
    await expect(parent).toHaveAttribute("data-current-work", "false");
    await parent.locator("summary").first().press("Enter");
    await expect(parent).toContainText("先核对文件内容。");
    await expect(parent.getByRole("button")).toHaveCount(1);
    await parent.getByRole("button", { name: "查看验收原文" }).press("Enter");
    await expect(page.locator('[data-entry-id="msg:parent-answer"]')).toBeInViewport();
    await page.screenshot({ path: test.info().outputPath("retry.png") });
    const openArchive = async () => {
      await button("应用设置").click();
      const developer = page.getByRole("switch", { name: "开发者模式" });
      if (await developer.getAttribute("aria-checked") !== "true") await developer.click();
      await page.getByRole("tab", { name: "数据与备份", exact: true }).click();
      await page.locator("summary", { hasText: "存储空间与清理" }).click();
      return page.getByTestId("settings-round-closure-parent-rejected");
    };
    const prior = await openArchive();
    await expect(prior).toBeVisible();
    await expect(prior.getByRole("button")).toHaveCount(0);
    phase = { parentRoundId: "parent-rejected", state: "applied" };
    await page.reload();
    await expect((await openArchive()).getByRole("button", { name: /归档历史记录/ })).toBeEnabled();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    for (const [patch, expected] of [
      [{ state: "failed", failureReason: "account/read timeout" }, "独立验收未完成"],
      [{ state: "failed", failureReason: "independent review turn ended with state 'failed'" }, "独立验收未完成"],
      [{ state: "failed", failureReason: "request failed while parsing REVIEW REJECTED" }, "独立验收未完成"],
      [{ state: "failed", failureReason: rejected,
        reviewResultMessageId: "review-final", checks: [{ id: "A2", argv: ["node", "check.cjs"], cwd: ".", exitCode: 0 }] },
      "独立验收 · 未通过"],
      [{ state: "unknown", failureReason: "interrupted" }, "验收中断"],
      [{ state: "failed", reviewJobId: null, reviewSessionId: null, submission: null, failureReason: "connection lost" }, "实施未完成"],
    ] as const) {
      phase = patch;
      await page.reload();
      await expect(outcome).toContainText(expected);
      await expect(outcome).not.toContainText(patch.failureReason);
      await expect(inspector).toContainText(patch.state === "unknown" ? "待核对" : expected);
      await expect(inspector).not.toContainText(patch.failureReason);
      await expect(inspector).not.toContainText("待修正");
      if (patch.failureReason === "independent review turn ended with state 'failed'") {
        await expect(inspector).toContainText("请检查审核成员连接或运行记录");
        await inspector.screenshot({ path: test.info().outputPath("review-interrupted.png") });
      }
      await expect(round).not.toContainText("实施已提交");
      if (expected === "独立验收 · 未通过") {
        await expect(inspector).toContainText("没有覆盖空列表。");
        await expect(round).toContainText("没有覆盖空列表。");
        await expect(round).not.toContainText("这是过程消息");
        await expect(round).toContainText("自动检查 1/1 通过");
        await expect(inspector).toContainText("自动检查 1/1 通过");
        await round.getByRole("button", { name: "查看验收原文" }).press("Enter");
        await expect(page.locator('[data-entry-id="msg:review-final"]')).toBeInViewport();
        await page.setViewportSize({ width: 390, height: 675 });
        await disclosure.press("Enter");
        await expect(round.locator(".round-path")).toBeVisible();
        await expect(round.locator(".round-path [aria-current]")).toHaveText("独立验收");
        await expect(round.getByRole("button", { name: "审查改动" })).toBeEnabled();
        await expect(round.getByRole("button", { name: "修正并重验" })).toBeEnabled();
        expect(await round.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
        await round.screenshot({ path: test.info().outputPath("rejected-narrow.png") });
        await disclosure.press("Enter");
        await page.setViewportSize(viewport);
        continue;
      }
      await disclosure.click();
      await expect(round.getByText("失败原因", { exact: false })).toBeVisible();
      if (patch.state === "unknown") {
        await expect(round).toContainText("独立验收中断，没有收到可核实的结论");
        await expect(round).not.toContainText(patch.failureReason);
        const technical = async (enabled: boolean) => {
          await button("应用设置").click();
          const developer = page.getByRole("switch", { name: "开发者模式" });
          if (await developer.getAttribute("aria-checked") !== "true") await developer.click();
          await page.getByRole("tab", { name: "执行与诊断" }).click();
          await page.getByLabel("显示消息技术详情").setChecked(enabled);
          if (!enabled) await developer.click();
          await button("关闭 (Esc)").click();
        };
        await technical(true);
        await round.locator("summary", { hasText: "技术详情" }).click();
        await expect(round.getByText(patch.failureReason, { exact: true })).toBeVisible();
        await technical(false);
        await expect(round).not.toContainText(patch.failureReason);
      } else {
        await expect(round).toContainText(patch.failureReason);
      }
      await disclosure.click();
      if (patch.failureReason === "account/read timeout") {
        await round.screenshot({ path: test.info().outputPath("interrupted.png") });
      }
    }
    phase = { state: "unknown", jobId: "stopped-impl", jobState: "interrupted_unknown",
      failureReason: "active implementation job interrupted across restart", writePermission: false,
      submission: null, reviewJobId: null, reviewSessionId: null, reviewResultMessageId: null };
    await page.route("**/api/queue/stopped-impl/*", async route => {
      const request = route.request();
      const action = request.url().split("/").at(-1);
      expect(request.method()).toBe("POST");
      if (action === "recover") probes++;
      else {
        expect(action).toBe("acknowledge");
        expect(request.postDataJSON().allowNewExecution).toBe(true);
        allowed++;
      }
      await route.fulfill({ json: { id: "stopped-impl", state: "interrupted_unknown", sequence: 5 } });
    });
    await page.reload();
    const action = (name: string) => round.getByRole("button", { name, exact: true });
    await expect(outcome).toContainText("实施中断");
    await expect(round).not.toContainText("across restart");
    await expect(action("确认中断")).toHaveCount(0);
    await action("核对中断").click();
    await expect(outcome).toContainText("尚无法确认进程已停止");
    await expect(action("确认中断")).toHaveCount(0);
    await action("再次核对").click();
    await expect(outcome).toContainText("进程已停止");
    await action("确认中断").click();
    await action("取消").click();
    expect(allowed).toBe(0);
    await action("确认中断").click();
    await expect(round).toContainText("不会重试本轮");
    await round.screenshot({ path: test.info().outputPath("confirm-interruption.png") });
    await action("允许后续执行").click();
    await expect(outcome).toContainText("收尾后可开启新一轮");
    await expect(page.getByTitle("定位到当前任务", { exact: true })).toContainText("待收尾");
    await expect(action("放弃本轮并收尾")).toBeVisible();
    await expect(action("核对中断")).toHaveCount(0);
    expect(allowed).toBe(1);
    expect(probes).toBe(2);
    phase = { ...phase, closure: { status: "blocked", operationId: "close", stage: "references_released",
      blockedResources: [
        { resourceId: "candidate", path: "working", reason: "UNRESOLVED_FAILURE_INVESTIGATION", consumerId: "round" },
        { resourceId: "candidate", path: "working", reason: "ACTIVE_FOREIGN_CONSUMER", consumerId: "agent-session:reviewer" },
      ] } };
    await page.reload();
    await expect(outcome).toContainText("收尾受阻");
    await expect(round.getByText(/成员会话仍在使用副本/)).toBeVisible();
    const foreign = round.getByText(/ACTIVE_FOREIGN_CONSUMER/);
    await expect(foreign).toBeHidden();
    await expect(action("恢复收尾")).toBeVisible();
    await round.locator("summary", { hasText: "收尾详情" }).click();
    await expect(foreign).toBeVisible();

    const ambiguous = "independent review did not produce an explicit REVIEW APPROVED decision";
    phase = { state: "failed", failureReason: ambiguous };
    await page.reload();
    await expect(inspector).toContainText("审核人未给出明确结论");
    await expect(inspector).not.toContainText(ambiguous);
    await expect(outcome).toContainText("审核人未给出明确结论");
    await page.getByRole("button", { name: /待我处理/ }).first().click();
    await expect(page.locator("[data-work-id]")).toContainText("审核人未给出明确结论");
    await expect(page.locator("[data-work-id]")).not.toContainText(ambiguous);
    await button("返回对话").click();
    await page.unrouteAll({ behavior: "wait" });
    await page.reload();
    await expect(outcome).toContainText("独立验收通过");
    await expect(page.getByLabel("当前任务", {exact: true})).not.toHaveValue("");
    const field = page.getByTestId("message-body");
    await field.fill("等我回来看");
    const activeChat = page.locator(".nav-conv-row.active .nav-conv-main");
    await expect(activeChat).toHaveAccessibleDescription(/有未发送的草稿/);
    await expect(activeChat.getByTitle("有未发送的草稿")).toBeVisible();
    await expect(activeChat.locator(".at-nav-status")).toHaveCount(1);
    const inbox = page.getByRole("button", { name: /待我处理/ }).first();
    await expect(inbox).toContainText("1");
    await inbox.click();
    const items = page.locator("[data-work-id]");
    await expect(items).toHaveCount(1);
    await expect(items.locator("time")).toBeVisible();
    await expect(items.getByRole("button", { name: "任务记录" })).toBeVisible();
    await expect(items.getByRole("button", { name: "轮次" })).toHaveCount(0);
    const filter = page.getByRole("searchbox", { name: "筛选任务" });
    await filter.fill("方案 v");
    const review = items.getByRole("button", { name: "审查改动" });
    await review.click();
    await expect(page.locator('input[aria-label="筛选任务"]')).toHaveCount(0);
    await button("← 返回").click();
    await expect(filter).toHaveValue("方案 v");
    await expect(review).toBeFocused();
    await page.keyboard.press("Enter");
    await button("采纳改动").click();
    await page.getByRole("dialog").getByRole("button", {name:"取消"}).click();
    expect(readFileSync(file, "utf8")).toBe("alpha\n");
    await button("采纳改动").click();
    await button("确认采纳").click();
    await expect(button("回退本次采纳")).toBeVisible();
    expect(readFileSync(file, "utf8")).toBe("alpha-verified\n");
    await page.getByRole("button", { name: "← 返回" }).click();
    await expect(inbox).toContainText("0");
    await expect(filter).toHaveValue("方案 v");
    await expect(filter).toBeFocused();
    await expect(items).toHaveCount(0);
    await page.getByRole("button", { name: /项目任务/ }).first().click();
    await expect(filter).toHaveValue("");
    await expect(items).toHaveCount(1);
    await expect(items).toContainText("已收尾");
    await button("返回对话").click();
    await expect(field).toHaveValue("等我回来看");
    await expect(page.getByTestId("development-round-card")).toContainText("已收尾");
    await expect(round).not.toHaveClass(/awaiting-decision/);
    await expect(round.locator(".change-summary")).toContainText("已写入 1 个文件");
    await page.reload();
    await button("回退本次采纳").click({timeout: 7000});
    await expect(round.locator(".change-summary")).toBeHidden();
    await expect(round.locator(".rollback-confirm")).toContainText("input.txt");
    await button("确认回退").click();
    await expect(page.getByTestId("development-round-card")).toContainText("已回退");
    await expect(round.locator(".change-summary")).toContainText("回退前改动 1 个文件");
    await expect(round.locator(".round-outcome .signal-ok")).toHaveCount(0);
    expect(readFileSync(file, "utf8")).toBe("alpha\n");
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    await host.dsh?.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("returning from the assistant or a hidden window keeps the first unseen reply without taking over history", async ({page}) => {
  test.setTimeout(45_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-return-"));
  const store = WorkspaceStore.initialize(root, "日常", [
    {id:"editor",name:"明鉴",kind:"review",backend:"none",agentConfig:"none"},
  ]);
  store.sendMessage({author:"owner",body:"请逐条检查标注。"});
  const host: WorkspaceHost = { store, autoDiscoverEnabled:false };
  const token = "return-fixture";
  const server = await startServer(host, {token, staticDir:resolve(PA_BUILD_DIR)});
  const button = (name:string) => page.getByRole("button", {name,exact:true});
  const stream = page.locator(".messages.stream-scroll");
  const badge = page.locator(".nav-conv-row.active");
  const jump = button("定位首条未读消息");
  const marker = page.getByRole("separator", {name:"上次读到这里"});
  const open = async () => {
    await button("助手").click();
    await expect(page.getByRole("dialog",{name:"助手"})).toBeVisible();
  };
  const resume = async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog",{name:"助手"})).toHaveCount(0);
  };
  const visibility = (hidden:boolean) => page.evaluate(value => {
    if (value) Object.defineProperty(document,"visibilityState",{configurable:true,value:"hidden"});
    else Reflect.deleteProperty(document,"visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  },hidden);
  let index = 0;
  const send = async (count:number) => {
    const messages = Array.from({length:count}, () => store.sendMessage({author:"明鉴",roleId:"editor",
      body:"核对结果 " + ++index + "。" + "这是第一章的标注。".repeat(14)}));
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(badge).toHaveAttribute("data-unread",String(count));
    return messages[0].id;
  };
  try {
    await page.addInitScript(value => localStorage.setItem("pa_token",value), token);
    await page.setViewportSize({width:1250,height:700});
    await page.goto(server.url);
    await expect(stream).toContainText("请逐条检查标注。");
    await page.waitForFunction(() => Object.keys(localStorage).some(k => k.startsWith("atelier:conversation-marks:")));
    const input = page.getByTestId("message-body");
    await input.fill("继续核对第二章");
    await open();
    const first = await send(12);
    await resume();
    await expect(jump).toHaveText("12 条新消息");
    await expect(marker).not.toBeInViewport();
    await expect(input).toHaveValue("继续核对第二章");
    await open();
    await resume();
    await expect(jump).toHaveText("12 条新消息");
    await visibility(true);
    await send(3);
    await visibility(false);
    await expect(badge).not.toHaveAttribute("data-unread","3");
    await expect(jump).toHaveText("15 条新消息");
    await jump.click();
    await expect(marker).toBeFocused();
    await expect(stream.locator(".unread-boundary + [data-entry-id]")).toHaveAttribute("data-entry-id","msg:" + first);
    await button("回到最新").click();
    await open();
    await resume();
    await expect(jump).toHaveCount(0);
    await visibility(true);
    const second = await send(10);
    await visibility(false);
    await expect(jump).toHaveText("10 条新消息");
    await jump.click();
    await expect(stream.locator(".unread-boundary + [data-entry-id]")).toHaveAttribute("data-entry-id","msg:" + second);
    await button("回到最新").click();
    await stream.evaluate(el => { el.scrollTop = 0; });
    await expect(button("回到最新")).toBeVisible();
    await send(1);
    await expect(page.locator(".incoming-reply")).toBeVisible();
    await expect(jump).toHaveCount(0);
    await stream.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(badge).not.toHaveAttribute("data-unread","1");
    await expect(jump).toHaveCount(0);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
});

test("continuous review opens the same file across conversations and directs conflicts back to the source", async ({ page }) => {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "review-overlap-"));
  const store = WorkspaceStore.initialize(root, "笔记", [
    { id: "impl", name: "编辑", kind: "implementation", backend: "none" },
  ]);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "review-overlap";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  try {
    const second = store.createConversation({ title: "附录" }).id;
    const shared = "shared.txt";
    writeFileSync(join(root, shared), "original");
    for (const [id, conversationId, title, day] of [
      ["opening", "default", "开篇", "03"], ["extra", "default", "独立项", "02"], ["end", second, "尾章", "01"],
    ]) {
      const task = store.createDraftTask("Direct Build: " + title);
      const round = store.createDraftRound(task.id, title);
      const message = store.sendMessage({ author: "owner", body: title, conversationId });
      const candidate = await createSnapshotCandidate(store, {
        projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: [shared], exclusions: [],
      });
      writeFileSync(join(candidate.sourcePath, "base-" + id + ".txt"), title);
      if (id !== "extra") writeFileSync(join(candidate.sourcePath, shared), title);
      const date = "2026-12-" + day;
      store.db.prepare(
        "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
        " VALUES (?,?,?,?,'impl',?,?,?,'ready',?,?)",
      ).run(id, store.projectId, conversationId, message.id, candidate.candidateId, task.id, round.id, date, date);
    }
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && /\/(apply|discard|feedback)$/.test(request.url()))
        writes.push(new URL(request.url()).pathname);
    });
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1380, height: 820 });
    await page.goto(server.url);
    await button("项目任务").click();
    await page.locator(".at-review-start").click();
    await button(shared).click();
    const active = page.locator('.rv-files [aria-current="true"]');
    await button("查看同文件改动：尾章").click();
    await expect(page.locator(".rv-head h2")).toHaveText("尾章");
    await expect(active).toHaveAttribute("title", shared);
    await button("base-end.txt").click();
    await button("切换待审任务").click();
    await page.getByRole("dialog").getByRole("button", { name: /开篇/ }).click();
    await expect(active).toHaveAttribute("title", shared);
    await button("查看同文件改动：尾章").click();
    await expect(active).toHaveAttribute("title", shared);
    await button("查看同文件改动：开篇").click();
    await button("采纳改动").click();
    await expect(page.getByRole("dialog")).toContainText("另有 1 项待审改动");
    expect(writes).toEqual([]);
    await button("确认采纳").click();
    await expect(page.locator(".rv-status")).toHaveText("已采纳");
    await button("切换待审任务").click();
    await page.getByRole("dialog").getByRole("button", { name: /尾章/ }).click();
    await expect(page.locator(".rv-status")).toHaveText("存在冲突");
    await expect(button("采纳改动")).toHaveCount(0);
    await button("回原对话").click();
    await expect(page.locator(".masthead-title")).toHaveText("附录");
    await expect(page.locator('[data-entry-id="direct-build:end"]')).toBeInViewport();
    expect(readFileSync(join(root, shared), "utf8")).toBe("开篇");
    expect(writes).toEqual(["/api/direct-builds/opening/apply"]);
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("conflict recovery preserves the original task across chats, cancellation and another project change", async ({ page }) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "review-recover-"));
  const store = WorkspaceStore.initialize(root, "相册", [
    { id: "impl", name: "编辑", kind: "implementation", backend: "none" },
  ]);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "review-recover";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  try {
    const chat = store.createConversation({ title: "统计" }).id;
    const file = "album.txt";
    writeFileSync(join(root, file), "起始内容");
    let origin: { taskId: string; sourceMessageId: string } | undefined;
    for (const [id, conversationId, title, day] of [
      ["captions", "default", "图片说明", "03"], ["counter", chat, "照片计数", "02"],
    ]) {
      const task = store.createDraftTask("Direct Build: " + title);
      const round = store.createDraftRound(task.id, title);
      const message = store.sendMessage({ author: "owner", body: title, conversationId });
      if (id === "counter") origin = { taskId: task.id, sourceMessageId: message.id };
      const candidate = await createSnapshotCandidate(store, {
        projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: [file], exclusions: [],
      });
      writeFileSync(join(candidate.sourcePath, file), title);
      const date = "2026-12-" + day;
      store.db.prepare(
        "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
        " VALUES (?,?,?,?,'impl',?,?,?,'ready',?,?)",
      ).run(id, store.projectId, conversationId, message.id, candidate.candidateId, task.id, round.id, date, date);
    }
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && /\/(apply|discard|feedback|resolve|plans|candidates|rounds|messages|review)$/.test(request.url()))
        writes.push(new URL(request.url()).pathname);
    });
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1380, height: 820 });
    await page.goto(server.url);
    await button("项目任务").click();
    await page.locator(".at-review-start").click();
    await button("查看同文件改动：照片计数").click();
    await button("批注新文件第 1 行").click();
    await page.getByLabel("行批注").fill("不计入隐藏照片");
    await button("查看同文件改动：图片说明").click();
    await button("采纳改动").click();
    await button("确认采纳").click();
    await expect(page.locator(".rv-status")).toHaveText("已采纳");
    await button("下一个任务：照片计数").click();
    await expect(page.locator(".rv-conflict-head")).toHaveText("项目当前上次 AI 副本");
    await expect(page.locator(".rv-delete")).toContainText("图片说明");
    await expect(page.locator(".rv-add")).toContainText("照片计数");
    await expect(page.locator(".rv-scroll .rv-annotation")).toHaveCount(0);
    const dialog = page.getByRole("dialog", { name: "按最新版重做" });
    const body = dialog.getByLabel("方案内容");
    await button("按最新版重做").press("Enter");
    await expect(body).toHaveValue(/照片计数[\s\S]*不计入隐藏照片/);
    await expect(dialog.getByLabel("归属任务")).toHaveValue(origin!.taskId);
    await expect(dialog.getByLabel("归属任务")).toBeDisabled();
    await expect(dialog.getByLabel("归属任务").locator("option:checked")).toHaveText("照片计数");
    expect(await body.evaluate(el => el.clientHeight)).toBeGreaterThan(180);
    await expect(dialog.getByLabel("文件路径 1")).not.toBeEditable();
    await expect(dialog.getByLabel("文件操作 1")).toBeDisabled();
    await expect(button("添加文件")).toHaveCount(0);
    await body.fill((await body.inputValue()) + "\n注意空相册");
    await page.keyboard.press("Escape");
    await expect(button("继续重做")).toBeFocused();
    await button("继续重做").click();
    await expect(body).toHaveValue(/注意空相册/);
    writeFileSync(join(root, file), "图片说明 v2");
    await button("保存方案").click();
    await expect(dialog.getByRole("alert")).toContainText("刷新审查");
    await dialog.getByRole("button", { name: "刷新审查" }).click();
    await expect(page.locator(".rv-delete")).toContainText("图片说明 v2");
    await expect(button("继续重做")).toHaveCount(0);
    expect(writes).toEqual(["/api/direct-builds/captions/apply", "/api/reviews/direct/counter/resolve"]);
    await button("按最新版重做").click();
    await expect(body).toHaveValue(/不计入隐藏照片/);
    const plan = page.waitForRequest(request => request.url().endsWith("/api/collaboration/plans") && request.method() === "POST");
    await button("保存方案").click();
    expect((await plan).postDataJSON()).toMatchObject({ ...origin, reviewSource: { kind: "direct", id: "counter" } });
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".rv-status")).toHaveText("已转入返修");
    await expect(button("按最新版重做")).toHaveCount(0);
    expect(writes.slice(2)).toEqual(["/api/reviews/direct/counter/resolve", "/api/rounds", "/api/candidates", "/api/collaboration/plans"]);
    expect(readFileSync(join(root, file), "utf8")).toBe("图片说明 v2");
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("returning to Atelier combines only unseen work and opens a changed file without losing the draft", async ({ page }) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const base = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-away-"));
  const [root, otherRoot] = [join(base, "main"), join(base, "other")];
  mkdirSync(root);
  mkdirSync(otherRoot);
  WorkspaceStore.initialize(otherRoot, "日常", []).close();
  const store = WorkspaceStore.initialize(root, "日常", [
    { id: "impl", name: "知行", kind: "implementation", backend: "none" },
    { id: "guest", name: "明鉴", kind: "review", backend: "none" },
  ]);
  writeFileSync(join(root, "base.txt"), "original");
  const other = store.createConversation({ title: "附录" });
  const add = async (id: string, name: string, conversationId = "default") => {
    const task = store.createDraftTask("Direct Build: " + name);
    const round = store.createDraftRound(task.id, "校对");
    const message = store.sendMessage({ author: "owner", body: name, conversationId });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: ["base.txt"], exclusions: [],
    });
    writeFileSync(join(candidate.sourcePath, "base.txt"), "modified");
    writeFileSync(join(candidate.sourcePath, id + "-private.txt"), "private content");
    store.db.prepare(
      "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES (?,?,?,?,'impl',?,?,?,'ready','2026-12-01','2026-12-01')",
    ).run(id, store.projectId, conversationId, message.id, candidate.candidateId, task.id, round.id);
  };
  await add("old", "历史结果");
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "away-local";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const field = page.getByTestId("message-body");
  const trigger = page.getByTestId("away-trigger");
  const panel = page.getByRole("dialog", { name: "离开期间的变化" });
  const visibility = (hidden: boolean) => page.evaluate(value => {
    if (value) Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    else Reflect.deleteProperty(document, "visibilityState");
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  const stored = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("atelier:away:"))
    .map(key => localStorage.getItem(key)).join(""));
  const refresh = async () => {
    const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/state");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await response;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  try {
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(server.url);
    await expect.poll(stored).toContain("direct:old:review");
    await expect(trigger).toHaveCount(0);
    await field.fill("待续的草稿");
    await add("day", "前台结果");
    await refresh();
    await expect.poll(stored).toContain("direct:day:review");
    await expect(trigger).toHaveCount(0);

    await visibility(true);
    await add("route", "整理行程", other.id);
    await refresh();
    await expect(trigger).toHaveCount(0);
    expect(await stored()).not.toContain("direct:route");
    const returned = page.waitForResponse(r => new URL(r.url()).pathname === "/api/state");
    await visibility(false);
    await returned;
    await expect(trigger).toContainText("1 项待审");
    await trigger.click();
    await expect(panel).toContainText("整理行程");
    const badge = page.locator(".nav-conv-row.active");
    store.sendMessage({ author: "知行", roleId: "impl", body: "摘要打开期间的回复" });
    await refresh();
    await expect(badge).toHaveAttribute("data-unread", "1");
    await page.keyboard.press("Escape");
    await expect(badge).not.toHaveAttribute("data-unread", "1");
    await expect(page.getByRole("separator", { name: "上次读到这里" })).toHaveCount(1);
    await visibility(true);
    // A delayed pre-return snapshot must not consume the fresh read. The
    // new work itself emits no SSE / online event to rescue a missed change.
    let release!: () => void;
    const held = new Promise<void>(done => { release = done; });
    let captured!: () => void;
    const oldRead = new Promise<void>(done => { captured = done; });
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      captured();
      await held;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await oldRead;
    await add("trail", "补充路线");
    await visibility(false);
    release();
    await expect(trigger).toContainText("2 项待审");
    await trigger.click();
    await expect(panel.getByTestId("away-item")).toHaveCount(2);
    await expect(panel).not.toContainText(/历史结果|前台结果/);
    expect(await stored()).not.toMatch(/行程|路线|private|\.txt|away-local/);
    await button("审查文件 route-private.txt").click();
    await expect(page.locator('.rv-files [aria-current="true"]')).toContainText("route-private.txt");
    await expect(trigger).toContainText("1 项待审");
    await button("← 返回").click();
    await expect(field).toHaveValue("待续的草稿");
    await page.reload();
    await expect(trigger).toContainText("1 项待审");
    await button("应用设置").click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("guest");
    await button("关闭 (Esc)").click();
    await expect(button("返回我的视角")).toBeVisible();
    await expect(trigger).toHaveCount(0);
    await button("返回我的视角").click();
    await expect(trigger).toContainText("1 项待审");
    const switchProject = async (path: string) => {
      await page.locator(".toc-switcher-summary").click();
      await button("输入路径").click();
      await page.getByLabel("switch-project-path").fill(path);
      await button("打开目录").click();
      await expect(page.locator(".toc-switcher-summary")).toHaveAttribute("title", path);
    };
    await switchProject(otherRoot);
    await expect(trigger).toHaveCount(0);
    await switchProject(root);
    await expect(trigger).toContainText("1 项待审");
    await trigger.click();
    await expect(panel).toContainText("补充路线");
    await expect(panel).not.toContainText("整理行程");
    await button("知道了").click();
    await expect(trigger).toHaveCount(0);
    await page.reload();
    await expect(field).toBeVisible();
    await expect(trigger).toHaveCount(0);
    // Unavailable storage must not break the active window. A task handled
    // in the foreground must immediately drop out of the pending list.
    await page.addInitScript(() => {
      const read = Storage.prototype.getItem;
      Storage.prototype.getItem = function(key) {
        if (key.startsWith("atelier:away:")) throw new Error("storage unavailable");
        return read.call(this, key);
      };
    });
    await page.reload();
    await expect(field).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
      window.dispatchEvent(new Event("blur"));
    });
    host.store!.db.prepare("UPDATE direct_builds SET state = 'failed' WHERE id = 'old'").run();
    await page.evaluate(() => {
      Reflect.deleteProperty(document, "hasFocus");
      window.dispatchEvent(new Event("focus"));
    });
    await expect(trigger).toContainText("1 项受阻");
    host.store!.db.prepare("UPDATE direct_builds SET state = 'discarded' WHERE id = 'old'").run();
    await refresh();
    await expect(trigger).toHaveCount(0);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("continuous review keeps filtered order, private drafts, decisions and the actual return target", async ({ page }) => {
  test.setTimeout(75_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "continuous-review-"));
  const store = WorkspaceStore.initialize(root, "校对", [
    { id: "impl", name: "编辑", kind: "implementation", backend: "none" },
  ]);
  const appendix = store.createConversation({ title: "附录" }).id;
  const add = async (id: string, name: string, day: number, conversationId = "default") => {
    const input = "base-" + id + ".txt";
    writeFileSync(join(root, input), "original");
    const task = store.createDraftTask("Direct Build: " + name);
    const round = store.createDraftRound(task.id, "校对");
    const message = store.sendMessage({ author: "owner", body: name, conversationId });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: [input], exclusions: [],
    });
    writeFileSync(join(candidate.sourcePath, input), "modified");
    writeFileSync(join(candidate.sourcePath, id === "other" ? "extra.txt" : id + "-index.txt"), name);
    const date = "2026-12-0" + day;
    store.db.prepare(
      "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES (?,?,?,?,'impl',?,?,?,'ready',?,?)",
    ).run(id, store.projectId, conversationId, message.id, candidate.candidateId, task.id, round.id, date, date);
  };
  await add("gamma", "尾章", 1);
  await add("theta", "旁注", 2);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "review-queue";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const search = page.getByRole("searchbox", { name: "筛选任务" });
  const trigger = page.locator(".at-review-start");
  const queue = page.getByRole("group", { name: "连续审查" });
  const active = page.locator('.rv-files [aria-current="true"]');
  const back = button("← 返回");
  const decisions: string[] = [];
  try {
    page.on("request", request => {
      if (request.method() === "POST" && /\/(apply|discard|feedback)$/.test(request.url()))
        decisions.push(new URL(request.url()).pathname);
    });
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1380, height: 780 });
    await page.goto(server.url);
    await expect(page.getByTestId("message-body")).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await add("beta", "中章", 3, appendix);
    await add("alpha", "首章", 4);
    await add("other", "外篇", 5);
    await page.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const away = page.getByTestId("away-trigger");
    await expect(away).toContainText("3 项待审");
    await button("项目任务").click();
    await expect(trigger).toContainText("连续审查 5");
    await search.fill("alpha-index.txt");
    await expect(trigger).toHaveCount(0);
    await search.fill("index.txt");
    await expect(trigger).toContainText("连续审查 4");
    await trigger.press("Enter");
    await expect(queue).toContainText("1 / 4");
    await expect(active).toHaveAttribute("title", "alpha-index.txt");
    // Opening another file of this same review should switch in place. On
    // return from a different task, keep that file instead of the search hit.
    await away.click();
    await button("审查文件 base-alpha.txt").click();
    await expect(active).toHaveAttribute("title", "base-alpha.txt");
    await button("专注审查").click();
    await away.click();
    await button("审查文件 beta-index.txt").click();
    await expect(active).toHaveAttribute("title", "beta-index.txt");
    await button("base-beta.txt").click();
    await expect(active).toHaveAttribute("title", "base-beta.txt");
    // A second temporary jump outside the filter must not replace the batch.
    await away.click();
    await button("审查文件 extra.txt").click();
    await expect(active).toHaveAttribute("title", "extra.txt");
    await expect(queue).toHaveCount(0);
    await back.click();
    await expect(button("退出专注")).toBeVisible();
    await button("退出专注").click();
    await expect(active).toHaveAttribute("title", "base-alpha.txt");
    await expect(queue).toContainText("1 / 4");
    await button("批注原文件第 1 行").click();
    await page.getByLabel("行批注").fill("保留这里的原文。");
    await button("完成批注").click();
    await button("专注审查").click();
    await button("下一个任务：中章").press("Enter");
    await expect(queue).toContainText("2 / 4");
    await expect(page.locator(".rv-head h2")).toBeFocused();
    await expect(button("退出专注")).toBeVisible();
    await expect(button("提交返修 · 1")).toHaveCount(0);
    await button("上一个任务：首章").click();
    await button("退出专注").click();
    await expect(active).toHaveAttribute("title", "base-alpha.txt");
    await expect(page.getByText("保留这里的原文。", { exact: true })).toBeVisible();
    expect(decisions).toEqual([]);
    await button("提交返修 · 1").click();
    const draft = page.getByRole("dialog", { name: "确认返修方案" });
    await draft.getByRole("button", { name: "保存方案", exact: true }).click();
    await expect(draft).toHaveCount(0);
    await expect(page.locator(".rv-status")).toHaveText("已转入返修");
    await expect(queue).toContainText("1 / 4");
    await button("下一个任务：中章").click();
    await expect(active).toHaveAttribute("title", "base-beta.txt");
    // A failed visit has no remembered file. Retrying must still open the
    // original match, not the first file in the project copy.
    await page.route("**/api/reviews/direct/theta?*", route =>
      route.fulfill({ status: 503, json: { error: "旁注暂时无法读取" } }), { times: 1 });
    await button("下一个任务：旁注").click();
    await expect(page.locator(".rv-alert")).toBeVisible();
    await expect(queue).toContainText("3 / 4");
    await button("上一个任务：中章").click();
    await expect(active).toHaveAttribute("title", "base-beta.txt");
    await button("下一个任务：旁注").click();
    await expect(active).toHaveAttribute("title", "theta-index.txt");
    await button("上一个任务：中章").click();
    await expect(active).toHaveAttribute("title", "base-beta.txt");

    // A new task must not join midway, and a removed one must be skipped.
    await add("late", "新到", 6);
    store.db.prepare("UPDATE direct_builds SET state = 'discarded' WHERE id = 'theta'").run();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(button("下一个任务：尾章")).toBeEnabled();
    await expect(queue).toContainText("2 / 4");
    await button("采纳改动").click();
    await button("取消").click();
    expect(decisions).toEqual(["/api/reviews/direct/alpha/feedback"]);
    await button("放弃本次修改").click();
    await button("确认放弃").click();
    await expect(page.locator(".rv-status")).toHaveText("已放弃");
    await expect(queue).toContainText("2 / 4");
    await button("下一个任务：尾章").click();
    await expect(active).toHaveAttribute("title", "gamma-index.txt");
    await expect(queue).toContainText("4 / 4");
    await expect(queue.getByRole("button")).toHaveCount(0);
    await expect(button("返回列表")).toHaveCount(0);
    await back.click();
    await expect(search).toHaveValue("index.txt");
    await expect(page.locator('[data-work-id="gamma"] .at-open')).toBeFocused();
    await expect(trigger).toContainText("连续审查 2");
    await page.locator(".at-switch button").click();
    await search.fill("index.txt");
    await page.setViewportSize({ width: 360, height: 680 });
    await expect(trigger).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await page.setViewportSize({ width: 1380, height: 780 });
    await page.locator('[data-work-id="gamma"] .at-title button').click();
    const file = button("审查文件 base-gamma.txt");
    await file.click();
    await expect(active).toHaveAttribute("title", "base-gamma.txt");
    await expect(queue).toContainText("2 / 2");
    await back.click();
    await expect(file).toBeFocused();
    expect(decisions).toEqual(["/api/reviews/direct/alpha/feedback", "/api/reviews/direct/beta/discard"]);
    expect(readFileSync(join(root, "base-beta.txt"), "utf8")).toBe("original");

    // Finish this filtered batch while another task arrives in the inbox.
    await file.click();
    await button("上一个任务：新到").click();
    await expect(active).toHaveAttribute("title", "late-index.txt");
    await button("放弃本次修改").click();
    await button("确认放弃").click();
    await expect(page.locator(".rv-status")).toHaveText("已放弃");
    await button("下一个任务：尾章").click();
    await expect(active).toHaveAttribute("title", "base-gamma.txt");
    await expect(queue).toContainText("2 / 2");
    await add("extra", "号外", 7);
    await button("采纳改动").click();
    await button("确认采纳").click();
    await expect(page.locator(".rv-status")).toHaveText("已采纳");
    await expect(page.getByText("本次已无待审任务", { exact: true })).toBeVisible();
    await expect(queue.getByRole("button")).toHaveCount(0);
    await button("返回列表").click();
    await expect(search).toHaveValue("index.txt");
    await expect(page.locator('[data-work-id="extra"] .at-open')).toBeFocused();
    await expect(trigger).toHaveCount(0);
    expect(decisions).toEqual(["/api/reviews/direct/alpha/feedback", "/api/reviews/direct/beta/discard",
      "/api/reviews/direct/late/discard", "/api/direct-builds/gamma/apply"]);
    expect(readFileSync(join(root, "base-gamma.txt"), "utf8")).toBe("modified");
    expect(readFileSync(join(root, "base-extra.txt"), "utf8")).toBe("original");
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("Atelier inbox triage keeps deferred work out of filtered reviews but warns about shared files", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "inbox-triage-"));
  const store = WorkspaceStore.initialize(root, "游记", [
    { id: "writer", name: "编辑", kind: "implementation", backend: "none" },
  ]);
  const shared = "index.md";
  writeFileSync(join(root, shared), "目录");
  for (const [n, title] of ["附录", "正文", "序言"].entries()) {
    const id = "part-" + n;
    const task = store.createDraftTask("Direct Build: " + title);
    const round = store.createDraftRound(task.id, "整理目录");
    const message = store.sendMessage({ author: "owner", body: title });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: [shared], exclusions: [],
    });
    writeFileSync(join(candidate.sourcePath, shared), title);
    const date = new Date(Date.now() - (3 - n) * 60000).toISOString();
    store.db.prepare(
      "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES (?,?,'default',?,'writer',?,?,?,'ready',?,?)",
    ).run(id, store.projectId, message.id, candidate.candidateId, task.id, round.id, date, date);
  }
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "inbox-triage";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const search = page.getByRole("searchbox", { name: "筛选任务" });
  const rows = page.locator(".at-row");
  const inbox = button("待我处理");
  const overview = page.getByRole("dialog", { name: "成果总览" });
  const writes: string[] = [];
  try {
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    page.on("request", request => {
      if (request.method() === "POST" && /\/(apply|discard|feedback|decide)$/.test(request.url())) writes.push(request.url());
    });
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      const updatedAt = new Date().toISOString();
      const item = { group: "attention", detail: "", conversations: ["default"], updatedAt };
      json.workSummary.push(
        { ...item, kind: "direct", id: "error", taskId: "error", title: "核对拼写", label: "修改失败" },
        { ...item, kind: "plan", id: "plan", taskId: "plan", title: "增补封面", label: "待批准" },
      );
      json.agentApprovals = [{ id: "request", roleId: "writer", state: "pending",
        kind: "command", payload: { command: "npm test" }, createdAt: updatedAt }];
      await route.fulfill({ response, json });
    });
    await page.setViewportSize({ width: 1360, height: 800 });
    await page.goto(server.url);
    await inbox.click();
    await expect(inbox).toContainText("6");
    await expect(button("当前")).toContainText("6");
    await expect(rows.locator(".at-title strong")).toHaveText(["序言", "正文", "附录", "核对拼写", "增补封面"]);
    await expect(button("看改动")).toContainText("3");
    await button("需解决").click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("修改失败");
    await button("待推进").click();
    await expect(rows).toContainText("待批准");
    await button("看改动").click();
    await search.fill(shared);
    await expect(button("需解决")).toContainText("0");
    await expect(button("待审批")).toContainText("0");
    await button("稍后处理").press("Enter");
    await expect(button("1 小时后")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(button("明早 9 点")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(button("稍后处理")).toBeFocused();
    await button("稍后处理").click();
    await button("1 小时后").click();
    await expect(rows.first().locator(".at-title button")).toBeFocused();
    await expect(rows.locator(".at-title strong")).toHaveText(["正文", "附录"]);
    await expect(inbox).toContainText("6");
    await expect(button("稍后")).toContainText("1");
    await expect(page.locator(".at-review-start")).toContainText("2");
    await page.locator(".at-outcome-trigger").click();
    await expect(overview).toContainText("另有 1 项改动不在当前列表");
    await expect(overview).not.toContainText("序言");
    const sharedReview = overview.getByRole("button", { name: /审查这 2 项/ });
    await sharedReview.click();
    await expect(page.getByRole("group", { name: "连续审查" })).toContainText("1 / 2");
    await button("下一个任务：附录").click();
    await button("← 返回").click();
    await expect(sharedReview).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(search).toHaveValue(shared);
    await expect(button("看改动")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".at-row[data-active] strong")).toHaveText("附录");
    await search.press("Escape");
    await expect(button("看改动")).toHaveAttribute("aria-pressed", "true");
    await search.press("Escape");
    await expect(button("当前")).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: info.outputPath("inbox.png") });
    await page.reload();
    await inbox.click();
    await expect(button("当前")).toContainText("5");
    await expect(button("稍后")).toContainText("1");
    await button("稍后").click();
    await expect(rows).toContainText("序言");
    await rows.locator(".at-open").click();
    await expect(page.locator(".rv-head h2")).toHaveText("序言");
    await expect(page.getByRole("group", { name: "连续审查" })).toHaveCount(0);
    await button("← 返回").click();
    await expect(button("稍后")).toHaveAttribute("aria-pressed", "true");
    await expect(rows.locator(".at-open")).toBeFocused();
    await button("当前").click();
    await page.setViewportSize({ width: 320, height: 700 });
    await expect(button("稍后")).toBeInViewport({ ratio: 1 });
    await button("稍后处理").click();
    await expect(button("明早 9 点")).toBeInViewport({ ratio: 1 });
    expect(await page.locator(".at-board,.at-board-body,.at-row,.at-tools,.at-head").evaluateAll(nodes =>
      nodes.every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true);
    await page.screenshot({ path: info.outputPath("inbox-narrow.png") });
    await button("明早 9 点").click();
    await expect(button("稍后")).toContainText("2");
    await search.fill("正文");
    await button("查看稍后 · 1 项").click();
    await expect(page.locator(".at-restore-time")).toContainText("明天 09:00 回到当前");
    await button("移回当前").click();
    await expect(search).toBeFocused();
    await expect(button("稍后")).toHaveAttribute("aria-pressed", "true");
    await button("当前").click();
    await expect(rows).toContainText("正文");
    await search.fill("npm");
    await expect(rows).toHaveCount(0);
    await expect(page.locator(".at-empty")).toHaveCount(0);
    await search.press("Enter");
    await expect(page.locator(".inbox-approval-toggle")).toBeFocused();
    await search.fill("");
    await button("稍后").click();
    await expect(rows).toContainText("序言");
    await page.clock.setFixedTime(new Date(Date.now() + 3_700_000));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator(".at-empty h2")).toHaveText("没有留到稍后的事项");
    await button("返回当前").click();
    await expect(button("稍后")).toHaveCount(0);
    await expect(button("当前")).toContainText("6");
    await expect(rows.first()).toContainText("序言");
    expect(writes).toEqual([]);
    expect(readFileSync(join(root, shared), "utf8")).toBe("目录");
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("Atelier unread boundary survives opening the latest page and seeks older pages only on demand", async ({ page }) => {
  test.setTimeout(45_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const base = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-unread-"));
  const root = join(base, "work");
  mkdirSync(root);
  const store = WorkspaceStore.initialize(root, "阅读演示", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const target = store.createConversation({ title: "设计" }).id;
  const send = (body: string) => store.sendMessage({ conversationId: target, author: "owner", body });
  send("早就读过了");
  store.renameConversation("default", "开发");
  store.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = 'default'").run(new Date(Date.now() + 1).toISOString());
  const token = "synthetic-unread";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const marker = page.getByRole("separator", { name: "上次读到这里" });
  const jump = page.getByRole("button", { name: "定位首条未读消息" });
  const row = (title: string) => page.locator(".nav-conv-row").filter({ has: page.getByText(title, { exact: true }) });
  const seeks: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.searchParams.has("seen")) seeks.push(url.searchParams.get("seen")!);
  });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1220, height: 740 });
    await page.goto(server.url);
    await expect(row("开发")).toBeVisible();
    await page.waitForFunction(() => Object.keys(localStorage).some(k => k.startsWith("atelier:conversation-marks:")));
    await expect(marker).toHaveCount(0);
    for (let i = 0; i < 76; i++) send("新增消息 " + i);
    const first = store.listMessages(undefined, target)[1].id;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(row("设计")).toHaveAttribute("data-unread", "76");
    await row("设计").locator(".nav-conv-main").click();
    await expect(jump).toHaveText("76 条新消息");
    await expect(row("设计")).not.toHaveAttribute("data-unread", "76");
    await expect(marker).toHaveCount(0);
    expect(seeks).toEqual([]);
    const stream = page.locator(".messages.stream-scroll");
    const latest = page.getByRole("button", { name: "回到最新", exact: true });
    const bounds = () => stream.evaluate(el => [el.getBoundingClientRect().top, el.clientHeight]);
    for (const width of [1220, 390, 320]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(jump).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".conversation-handoff-btn")).toBeInViewport({ ratio: 1 });
      const before = await bounds();
      await stream.evaluate(el => { el.scrollTop = 100; });
      await expect(latest).toBeInViewport({ ratio: 1 });
      await expect(jump).toHaveText("76 条新消息");
      await expect(page.locator(".masthead-title")).toBeInViewport({ ratio: 1 });
      expect(await latest.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(before[0]);
      expect(await bounds()).toEqual(before);
      await page.screenshot({ path: test.info().outputPath("jump-" + width + ".png") });
      await latest.press("Enter");
      await expect(latest).toHaveCount(0);
      expect(await bounds()).toEqual(before);
    }
    await page.setViewportSize({ width: 1220, height: 740 });
    await jump.focus();
    await page.keyboard.press("Enter");
    await expect(marker).toBeFocused();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(marker).toBeInViewport();
    await expect(page.locator(".unread-boundary + [data-entry-id]")).toHaveAttribute("data-entry-id", "msg:" + first);
    await expect(jump).toHaveCount(0);
    expect(seeks).toEqual(["1"]);
    await page.reload();
    await expect(page.locator(".masthead-title")).toHaveText("设计");
    await expect(marker).toHaveCount(0);
    await expect(jump).toHaveCount(0);
    await row("开发").locator(".nav-conv-main").click();
    await expect(page.locator(".masthead-title")).toHaveText("开发");
    const recent = send("最新的一条消息");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(row("设计")).toHaveAttribute("data-unread", "1");
    await row("设计").locator(".nav-conv-main").click();
    await expect(marker).toBeInViewport();
    await expect(page.locator(".unread-boundary + [data-entry-id]")).toHaveAttribute("data-entry-id", "msg:" + recent.id);
    await expect(jump).toHaveCount(0);
    expect(seeks).toEqual(["1"]);
  } finally {
    await server.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Atelier handoff links follow visible IDs across pages and return to the exact transfer", async ({ page }) => {
  test.setTimeout(45_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const base = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-handoff-"));
  const root = join(base, "work");
  const other = join(base, "other");
  mkdirSync(root);
  mkdirSync(other);
  WorkspaceStore.initialize(other, "另一个项目", []).close();
  const store = WorkspaceStore.initialize(root, "流转演示", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const send = (conversationId: string, body: string) => store.sendMessage({ conversationId, author: "owner", body });
  store.renameConversation("default", "来源旧名");
  const first = send("default", "第一条原文");
  for (let n = 0; n < 70; n++) send("default", "历史记录 " + n);
  const last = send("default", "最后一条原文");
  const target = store.createConversation({ title: "实施" }).id;
  const transfer = store.handoffConversation({ fromConversationId: "default", toConversationId: target,
    sourceMessageIds: [first.id, last.id], content: "两条消息的汇总" });
  store.renameConversation("default", "已重命名");
  const otherSource = store.createConversation({ title: "已重命名" }).id;
  send(otherSource, "同名对话，不能跳到这里");
  const fake = send(target, "【来自「假标签」的会话流转】\n\n普通消息");
  store.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(new Date(Date.now() + 5000).toISOString(), target);
  const token = "synthetic-handoff";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const entry = (id: string) => page.locator('[data-entry-id="msg:' + id + '"]');
  const rail = page.getByRole("group", { name: "会话流转定位" });
  const link = entry(transfer.message.id).getByRole("button", { name: /会话流转 · 来自「已重命名」/ });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1220, height: 740 });
    await page.goto(server.url);
    await expect(link).toBeVisible();
    await expect(entry(fake.id)).toContainText("假标签");
    await expect(entry(fake.id).locator(".msg-handoff-tag")).toHaveCount(0);
    const field = page.getByTestId("message-body");
    await field.fill("流转目标的草稿");
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(entry(first.id)).toBeInViewport();
    await expect(rail).toContainText("原文 1 / 2");
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(entry(first.id)).toBeInViewport();
    await button("下一条原文").click();
    await expect(entry(last.id)).toBeInViewport();
    await expect(rail).toContainText("原文 2 / 2");
    for (let n = 0; n < 66; n++) send(target, "后续工作 " + n);
    await button("返回流转消息").click();
    await expect(link).toBeFocused();
    await expect(link).toBeInViewport();
    await expect(rail).toBeHidden();
    await expect(field).toHaveValue("流转目标的草稿");

    // An older page may no longer be visible when the reader follows the link.
    await page.route("**/messages?around=*", route => route.fulfill({ status: 404, json: {} }), { times: 1 });
    await link.click();
    await expect(rail).toContainText("无法查看这条原文");
    await button("返回流转消息").click();
    await expect(link).toBeFocused();
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), handoffs: [] } });
    }, { times: 1 });
    await link.click();
    await expect(rail).toContainText("无法查看这条原文");
    await expect(entry(first.id)).toHaveCount(0);
    await page.route("**/api/state?*", async route => {
      const url = new URL(route.request().url());
      url.searchParams.set("conversationId", "default");
      const response = await route.fetch({ url: url.href });
      const json = await response.json();
      json.conversations = json.conversations.filter((c: { id: string }) => c.id !== target);
      await route.fulfill({ response, json: { ...json, handoffs: [] } });
    }, { times: 1 });
    await button("返回流转消息").click();
    await expect(rail).toContainText("流转消息已不可用");
    await expect(link).toHaveCount(0);
    await page.locator(".toc-switcher-summary").click();
    await button("输入路径").click();
    await page.getByLabel("switch-project-path").fill(other);
    await button("打开目录").click();
    await expect(page.locator(".toc-switcher-summary")).toHaveAttribute("title", other);
    await expect(rail).toBeHidden();
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await server.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("Atelier working conversations include active replies, queued work and shared tasks once", async ({ page }, info) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "active-chats-"));
  const store = WorkspaceStore.initialize(root, "拾光笔记", [{ id: "editor", name: "知行", kind: "implementation" }]);
  store.renameConversation("default", "图片说明");
  const title = "保持分页时所有相册名称和封面图片的显示效果";
  const mixed = store.createConversation({ title }).id;
  const queued = store.createConversation({ title: "封面颜色" }).id;
  const idle = store.createConversation({ title: "照片排序" }).id;
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "navigation-work-fixture";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  let working = true;
  try {
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      const updatedAt = new Date().toISOString();
      const work = { kind: "direct", title: "相册", taskId: "album", detail: "", updatedAt };
      json.workSummary.push({ ...work, id: "approve", group: "attention", label: "待采纳", conversations: [mixed] });
      if (working) {
        json.workSummary.push(
          { ...work, id: "change", group: "running", label: "修改中", conversations: [mixed, "hidden"] },
          { ...work, id: "later", group: "queued", label: "等待修改", conversations: [mixed, queued] },
        );
        const job = { taskId: "chat", roundId: "first", projectId: store.projectId };
        json.agentRequests.push({ ...job, id: "request", conversationId: "default", roleId: "editor",
          purpose: "planning", requestId: "chat-mention-req:fixture" });
        json.queue.push({ ...job, id: "reply", agentRequestId: "request", state: "running" });
      }
      await route.fulfill({ response, json });
    });
    await page.setViewportSize({ width: 1320, height: 800 });
    await page.goto(server.url);
    const nav = page.getByLabel("对话列表", { exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const row = (id: string) => nav.locator('[data-conversation-id="' + id + '"]');
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
    const search = page.getByRole("searchbox", { name: "搜索对话或项目" });
    const draft = page.getByTestId("message-body");
    await row("default").locator(".nav-conv-main").click();
    await expect(page.locator(".masthead-title")).toHaveText("图片说明");
    await draft.fill("留在当前对话");
    await expect(row("default").locator(".at-nav-status.running")).toHaveText("正在回复");
    await expect(row(mixed).locator(".at-nav-status.attention")).toHaveText("待采纳");
    await row(mixed).hover();
    await button("置顶对话 " + title).click();
    await page.mouse.move(700, 300);
    await expect(row(mixed).locator(".nav-conv-actions")).toHaveCSS("opacity", "0");
    store.sendMessage({ conversationId: mixed, author: "owner", body: "重新确认封面" });
    await refresh();
    await expect(button("1 个未读")).toBeVisible();
    await nav.screenshot({ path: info.outputPath("active-sidebar-filters.png") });
    await button("1 个未读").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(1);
    await button("3 个进行中").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(3);
    await expect(nav.locator(".nav-conv-row").first()).toHaveAttribute("data-pinned", "true");
    await expect(row(mixed).locator(".at-nav-status.running")).toHaveText("修改中");
    await expect(row(queued).locator(".at-nav-status.queued")).toHaveText("等待修改");
    expect(await nav.locator(".nav-conv-row").evaluateAll(rows => rows.every(row =>
      row.querySelector(".at-nav-status")!.getBoundingClientRect().top >=
        row.querySelector(".nav-conv-title")!.getBoundingClientRect().bottom - 1))).toBe(true);
    await expect(row(idle)).toHaveCount(0);
    await expect(row(mixed).locator(".nav-unread-count")).toHaveText("1");
    await expect(draft).toHaveValue("留在当前对话");
    await nav.screenshot({ path: info.outputPath("active-sidebar.png") });
    await button("1 个未读").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(1);
    await button("显示全部").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(4);
    await button("3 个进行中").click();
    await search.fill("封面");
    await expect(nav.locator(".nav-conv-row")).toHaveCount(2);
    await search.press("Escape");
    await expect(nav.locator(".nav-conv-row")).toHaveCount(3);
    await search.press("Escape");
    await expect(nav.locator(".nav-conv-row")).toHaveCount(4);
    // The currently displayed chat need not be in the filter when opening it.
    const visit = async (id: string, name: string) => {
      await row(id).locator(".nav-conv-main").click();
      await expect(page.locator(".masthead-title")).toHaveText(name);
      await expect(draft).toBeEnabled();
    };
    await visit(idle, "照片排序");
    await button("3 个进行中").click();
    await refresh();
    await expect(row(idle)).toHaveCount(0);
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(page.locator(".masthead-title")).toHaveText(title);
    await expect(draft).toBeFocused();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(3);
    await visit(queued, "封面颜色");
    await expect(row(idle)).toHaveCount(0);
    await visit("default", "图片说明");
    await expect(draft).toHaveValue("留在当前对话");
    await expect(button("显示全部")).toBeVisible();
    await page.keyboard.press("Control+Shift+k");
    await page.getByRole("option", { name: "照片排序", exact: true }).click();
    await expect(page.locator(".masthead-title")).toHaveText("照片排序");
    await expect(nav.locator(".nav-conv-row")).toHaveCount(4);
    await expect(button("显示全部")).toHaveCount(0);
    await page.setViewportSize({ width: 320, height: 730 });
    await button("项目导航").click();
    await button("3 个进行中").click();
    await visit(mixed, title);
    await button("项目导航").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(4);
    await button("3 个进行中").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(3);
    await expect(button("显示全部")).toBeInViewport({ ratio: 1 });
    await expect(row(mixed).locator(".at-nav-status.running")).toBeInViewport({ ratio: 1 });
    expect(await nav.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await nav.screenshot({ path: info.outputPath("active-sidebar-narrow.png") });
    working = false;
    await refresh();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(4);
    await expect(button("显示全部")).toHaveCount(0);
    await expect(search).toBeFocused();
    await expect(row("default").locator(".at-nav-status")).toHaveCount(0);
    await expect(row(mixed).locator(".at-nav-status.attention")).toHaveText("待采纳");
    store.renameConversation(queued, "照片排序");
    await refresh();
    await expect(nav.getByRole("button", { name: "照片排序", exact: true })).toHaveCount(2);
    const hint = await row(queued).locator(".nav-conv-main").getAttribute("aria-description");
    expect(hint).toBeTruthy();
    await expect(row(queued).locator(".nav-conv-title")).toHaveAttribute("title", "照片排序 · " + hint);
    await expect(row(idle).locator(".nav-conv-title")).not.toHaveAttribute("title", "照片排序 · " + hint);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await server.close();
    host.store?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
