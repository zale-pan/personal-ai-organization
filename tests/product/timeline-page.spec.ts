import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1366, height: 768 } });

async function withTimeline(page: Page, run: (store: WorkspaceStore, otherId: string) => Promise<void>) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "timeline-"));
  const store = WorkspaceStore.initialize(root, "游记手稿", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "timeline-synthetic";
  store.addRole({ id: "editor", name: "编者", kind: "implementation", agentConfig: "none", backend: "none" });
  store.addRole({ id: "outside", name: "访客", kind: "review", agentConfig: "none", backend: "none" });
  const other = store.createConversation({ title: "附录" });
  store.sendMessage({ conversationId: other.id, author: "owner", body: "参考书目" });
  store.renameConversation("default", "正文");
  // The initial view opens the most recently updated conversation. Windows can tie timestamps.
  const latest = Date.parse(store.listConversations()[0].updatedAt);
  store.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = 'default'").run(new Date(latest + 1).toISOString());
  const insert = store.db.prepare(
    "INSERT INTO messages(id,conversation_id,author,body,audience,created_at) VALUES(?, 'default','owner',?,?,?)",
  );
  store.db.exec("BEGIN");
  for (let i = 0; i < 351; i++) {
    const mark = i === 5 || i === 328 ? "蓝印" : i === 49 ? "私密采访" : "";
    insert.run("item-" + i, "第" + i + "页 " + mark + " 跨越山口，在下一座城里歇脚。", i === 49 ? '["editor"]' : "",
      new Date(1_760_000_000_000 + i).toISOString());
  }
  store.db.exec("COMMIT");
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await expect(page.getByTestId("message-body")).toBeEnabled();
    await expect(page.locator('[data-entry-id="msg:item-350"]')).toBeVisible();
    await run(store, other.id);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

for (const [scenario, detail] of [
  ["resume-unavailable", "找不到原会话，这条消息尚未发出。"],
  ["resume-active-writer", "原会话当时被占用，这条消息尚未发出。"],
] as const) test("manual chat recovery preserves the original message and draft · " + scenario, async ({ page }) => {
  test.setTimeout(120_000);
  const { recoveryFixture } = await import(pathToFileURL(resolve("tests/product/fixtures/discussion-recovery.ts")).href);
  const f = await recoveryFixture({ web: resolve(process.env.PA_BUILD_DIR!), scenario });
  try {
    await f.wait(await f.send("之前谈到的青梅"));
    const id = await f.send("接着上次继续");
    await f.wait(id);
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), f.token);
    await page.goto(f.server.url);
    const rebuild = page.getByRole("button", { name: "换新会话继续" });
    await expect(rebuild).toBeInViewport();
    await expect(page.getByText(detail).first()).toBeVisible();
    await expect(page.getByText("原会话已失效", { exact: false })).toHaveCount(0);
    const draft = page.getByTestId("message-body");
    await draft.fill("仍在编辑的下一条");
    expect(f.requests()).toHaveLength(1);
    await rebuild.click();
    await expect.poll(() => f.collab.getDiscussion(id).state, { timeout: 20000 }).toBe("completed");
    await expect(rebuild).toHaveCount(0);
    await expect(page.getByText("接着上次继续", { exact: true })).toHaveCount(1);
    await expect(draft).toHaveValue("仍在编辑的下一条");
    expect(f.requests()).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test("recent window, anchored history, cross-page find, handoff and return to latest", async ({ page }) => {
  const urls: URL[] = [];
  page.on("request", req => urls.push(new URL(req.url())));
  await withTimeline(page, async store => {
    const scroll = page.locator(".messages.stream-scroll");
    const items = scroll.locator('[data-entry-id^="msg:"]');
    const button = (name: RegExp) => page.getByRole("button", { name });
    const field = page.getByTestId("message-body");
    await field.fill("保留我的草稿");
    await expect(items).toHaveCount(50);
    await expect(items.first()).toContainText("第301页");
    await expect(page.locator(".masthead-title")).toHaveAttribute("title", "正文 · 351 条消息");
    expect(urls.filter(u => u.pathname === "/api/state").every(u => u.searchParams.get("limit") === "50")).toBe(true);
    const older = button(/加载更早的消息/);
    await scroll.evaluate(el => { el.scrollTop = 0; });
    await expect(older).toBeInViewport();
    const anchor = scroll.locator('[data-entry-id="msg:item-301"]');
    const offset = () => anchor.evaluate(el => el.getBoundingClientRect().top);
    const top = await offset();
    await older.click();
    await expect(items).toHaveCount(100);
    await expect.poll(async () => Math.abs(top - await offset())).toBeLessThan(2);
    await page.keyboard.press("Control+f");
    const input = page.getByRole("searchbox", { name: "消息关键词" });
    await input.fill("蓝印");
    await expect(page.getByRole("search")).toContainText("1/2");
    const found = scroll.locator(".at-found");
    await expect(found).toContainText("第5页");
    await expect(found).toBeInViewport();
    expect(urls.filter(u => u.searchParams.has("around"))).toHaveLength(1);
    await expect(items).toHaveCount(50);
    await input.press("Enter");
    await expect(found).toContainText("第328页");
    await input.press("Shift+Enter");
    await expect(found).toContainText("第5页");
    await input.press("Escape");
    const historic = scroll.locator('[data-entry-id="msg:item-5"]');
    await historic.getByRole("button", { name: "流转", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    await expect(dialog.getByLabel("交接内容")).toHaveValue(/第5页/);
    await page.keyboard.press("Escape");
    const position = () => scroll.evaluate(el => {
      const top = el.getBoundingClientRect().top;
      const row = [...el.querySelectorAll<HTMLElement>("[data-entry-id]")].find(e => e.getBoundingClientRect().bottom > top);
      return { id: row?.dataset.entryId, offset: Math.round((row?.getBoundingClientRect().top ?? 0) - top) };
    });
    const beforeSwitch = await position();
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("附录", { exact: true }).click();
    await expect(scroll).toContainText("参考书目");
    await nav.getByText("正文", { exact: true }).click();
    await expect(historic).toBeInViewport();
    await expect.poll(async () => (await position()).id).toBe(beforeSwitch.id);
    expect(Math.abs((await position()).offset - beforeSwitch.offset)).toBeLessThan(2);
    await expect(field).toHaveValue("保留我的草稿");
    await button(/加载后续消息/).click();
    await expect(items).toHaveCount(100);
    store.sendMessage({ conversationId: "default", author: "owner", body: "新增的一页" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const main = nav.locator(".nav-conv-row").filter({ hasText: "正文" });
    await expect(page.locator(".masthead-title")).toHaveAttribute("title", "正文 · 352 条消息");
    await expect(main).toHaveAttribute("data-unread", "1");
    const afterPaging = await position();
    await nav.getByText("附录", { exact: true }).click();
    await expect(scroll).toContainText("参考书目");
    await main.getByText("正文", { exact: true }).click();
    await expect.poll(async () => (await position()).id).toBe(afterPaging.id);
    await expect(main).toHaveAttribute("data-unread", "1");
    await button(/回到最新/).click();
    await expect(items.last()).toContainText("新增的一页");
    await expect(items.last()).toBeInViewport();
    await expect(main).not.toHaveAttribute("data-unread");
    await expect(field).toHaveValue("保留我的草稿");
  });
});

test("a new message does not displace a reader on the oldest visible row of the latest page", async ({ page }) => {
  await withTimeline(page, async store => {
    const scroll = page.locator(".messages.stream-scroll");
    const main = page.locator(".nav-conv-row").filter({ hasText: "正文" });
    // This row stays on the latest page as a reply arrives. No history request is involved.
    await scroll.locator('[data-entry-id="msg:item-315"]').evaluate(el => el.scrollIntoView({ block: "start" }));
    await expect(page.getByRole("button", { name: /回到最新/ })).toBeVisible();
    store.sendMessage({ conversationId: "default", author: "owner", body: "同页新消息" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(main).toHaveAttribute("data-unread", "1");
    await expect(scroll.getByText("同页新消息", { exact: true })).toBeAttached();
    await expect(scroll.getByText("同页新消息", { exact: true })).not.toBeInViewport();
    await page.getByRole("button", { name: /有新消息|回到最新/ }).click();
    await expect(scroll.getByText("同页新消息", { exact: true })).toBeInViewport();
    await expect(main).not.toHaveAttribute("data-unread");
    const row = scroll.locator('[data-entry-id="msg:item-302"]');
    await scroll.evaluate(el => { el.scrollTop = 0; });
    await expect(page.getByRole("button", { name: /回到最新/ })).toBeVisible();
    const offset = () => row.evaluate(el => el.getBoundingClientRect().top);
    const top = await offset();
    const restored = page.waitForResponse(response => response.url().includes("around=item-302"));
    store.sendMessage({ conversationId: "default", author: "owner", body: "刚收到的消息" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await restored;
    await expect(row).toBeInViewport();
    await expect.poll(async () => Math.abs(top - await offset())).toBeLessThan(2);
    await expect(main).toHaveAttribute("data-unread", "1");
    await page.getByRole("button", { name: /回到最新/ }).click();
    await expect(scroll.getByText("刚收到的消息", { exact: true })).toBeInViewport();
    await expect(main).not.toHaveAttribute("data-unread");
  });
});

test("project message search opens the selected page, respects IME, and keeps Ctrl+F in the selected thread", async ({ page }) => {
  await withTimeline(page, async () => {
    const search = page.getByLabel("搜索对话或项目");
    const results = page.getByRole("region", { name: "匹配消息" });
    const local = page.getByLabel("消息关键词");
    const found = page.locator(".stream-scroll .at-found");
    const threads = page.getByLabel("对话列表", { exact: true });
    const composer = page.getByTestId("message-body");
    await composer.fill("正文草稿");
    await threads.getByText("附录", { exact: true }).click();
    await expect(composer).toHaveValue("");
    await composer.fill("附录草稿");
    await page.keyboard.press("Control+k");
    await search.dispatchEvent("compositionstart");
    await search.fill("蓝印");
    await search.press("Enter");
    await expect(composer).toHaveValue("附录草稿");
    await expect(results).toHaveCount(0);
    await search.dispatchEvent("compositionend");
    await expect(results.getByRole("button")).toHaveCount(2);
    await expect(results.getByRole("button").first()).toContainText("第328页");
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(local).toHaveValue("蓝印");
    await expect(local).toBeFocused();
    await expect(found).toContainText("第5页");
    await expect(found).toBeInViewport();
    await expect(composer).toHaveValue("正文草稿");
    await local.press("Enter");
    await expect(found).toContainText("第328页");
    await local.press("Shift+Enter");
    await expect(found).toContainText("第5页");
    await local.press("Escape");
    await threads.getByText("附录", { exact: true }).click();
    await expect(composer).toHaveValue("附录草稿");
    // A saved anchor outside the newest page must not compete with this explicit jump.
    await page.keyboard.press("Control+k");
    await search.fill("蓝印");
    await results.getByRole("button").first().click();
    await expect(found).toContainText("第328页");
    await expect(found).toBeInViewport();
    await expect(page.getByRole("search")).toContainText("2/2");
    await composer.focus();
    await page.keyboard.press("Control+f");
    await expect(local).toBeFocused();
    await expect(local).toHaveValue("蓝印");
    expect(await local.evaluate((input: HTMLInputElement) => input.value.slice(input.selectionStart!, input.selectionEnd!))).toBe("蓝印");
    await expect(page.getByRole("search")).toContainText("2/2");
    await expect(found).toContainText("第328页");
    await local.press("Escape");
    const activeThread = threads.getByRole("button", { name: "正文", exact: true });
    await expect(activeThread).toHaveAttribute("aria-current", "true");
    await expect(activeThread).toHaveAccessibleDescription(/有未发送的草稿/);
    await page.keyboard.press("Control+k");
    await search.fill("跨越");
    await expect(results.getByRole("button", { name: "更早的消息" })).toBeVisible();
    await expect(results.getByRole("button").first()).toContainText("350页");
    await results.getByRole("button", { name: "更早的消息" }).click();
    await expect(results.getByRole("button").first()).toContainText("342页");
    await results.getByRole("button", { name: "返回上页" }).click();
    await expect(results.getByRole("button").first()).toContainText("350页");
    await search.press("Escape");
    await page.setViewportSize({ width: 390, height: 840 });
    await page.keyboard.press("Control+k");
    await search.fill("参考书目");
    await search.press("Enter");
    await expect(found).toContainText("参考书目");
    await expect(found).toBeInViewport();
    await expect(composer).toHaveValue("附录草稿");
    await expect(page.getByRole("dialog", { name: "项目与工作区导航" })).toHaveCount(0);
  });
});

test("conversation history returns from a search jump, keeps drafts and reading position, and prunes changed destinations", async ({ page }) => {
  await withTimeline(page, async (store, other) => {
    const history = page.getByRole("group", { name: "对话浏览历史" });
    const back = history.getByRole("button", { name: /^后退/ });
    const next = history.getByRole("button", { name: /^前进/ });
    const heading = page.locator(".masthead-title");
    const scroll = page.locator(".stream-scroll");
    const input = page.getByTestId("message-body");
    const nav = page.getByLabel("对话列表", { exact: true });
    await expect(history).toHaveCount(0);
    await input.fill("保留正文草稿");
    await scroll.evaluate(el => { el.scrollTop = 247; });
    await expect(page.getByRole("button", { name: /回到最新/ })).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.getByLabel("搜索对话或项目").fill("参考书目");
    await page.getByRole("region", { name: "匹配消息" }).getByRole("button").click();
    await expect(scroll.locator(".at-found")).toContainText("参考书目");
    await expect(back).toHaveAttribute("title", "后退到「正文」 (Alt+←)");
    await expect(next).toBeDisabled();
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(heading).toHaveText("正文");
    await expect(input).toHaveValue("保留正文草稿");
    await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(247);
    await expect(back).toBeDisabled();
    await expect(next).toHaveAttribute("title", "前进到「附录」 (Alt+→)");
    const ignored = (composing = false) => page.evaluate(ime => document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true, cancelable: true, isComposing: ime }),
    ), composing);
    await input.focus();
    expect(await ignored()).toBe(true);
    await next.focus();
    expect(await ignored(true)).toBe(true);
    await page.keyboard.press("Control+/");
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(await ignored()).toBe(true);
    await page.keyboard.press("Escape");
    await next.focus();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(scroll).toContainText("参考书目");
    await input.fill("保留附录草稿");
    await page.setViewportSize({ width: 320, height: 640 });
    await expect(page.getByRole("button", { name: "会话流转", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(back).toBeInViewport({ ratio: 1 });
    await back.click();
    await expect(input).toHaveValue("保留正文草稿");
    store.renameConversation(other, "参考文献");
    const third = store.createConversation({ title: "索引" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(next).toHaveAttribute("title", "前进到「参考文献」 (Alt+→)");
    await page.setViewportSize({ width: 1366, height: 768 });
    await nav.getByText("索引", { exact: true }).click();
    await expect(heading).toHaveText("索引");
    await expect(next).toBeDisabled();
    await nav.getByText("参考文献", { exact: true }).click();
    await expect(input).toHaveValue("保留附录草稿");
    await expect(back).toHaveAccessibleName("后退到「索引」");
    store.deleteConversation(third.id);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(back).toHaveAccessibleName("后退到「正文」");
    await page.getByRole("button", { name: "项目任务" }).click();
    await expect(history).toBeHidden();
    expect(await ignored()).toBe(true);
  });
});

test("history ignores repeated navigation while the target loads and resets on viewer change", async ({ page }) => {
  await withTimeline(page, async () => {
    const history = page.getByRole("group", { name: "对话浏览历史" });
    const back = history.getByRole("button", { name: /^后退/ });
    await page.getByLabel("对话列表", { exact: true }).getByText("附录", { exact: true }).click();
    await expect(back).toBeEnabled();
    let release!: () => void;
    const wait = new Promise<void>(done => { release = done; });
    let loads = 0;
    await page.route("**/api/state?**", async route => {
      if (new URL(route.request().url()).searchParams.get("conversationId") === "default") {
        loads++;
        await wait;
      }
      await route.continue();
    });
    try {
      await back.click();
      await expect.poll(() => loads).toBe(1);
      await expect(back).toBeDisabled();
      await page.keyboard.press("Alt+ArrowLeft");
      await page.keyboard.press("Alt+ArrowRight");
    } finally { release(); }
    await expect(history.getByRole("button", { name: "前进到「附录」" })).toBeEnabled();
    expect(loads).toBe(1);
    await page.unrouteAll({ behavior: "wait" });
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("outside");
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByRole("button", { name: "返回我的视角" })).toBeVisible();
    await expect(history).toHaveCount(0);
  });
});

test("conversation outline jumps outside the loaded window, tracks reading and preserves drafts on mobile and desktop", async ({ page }) => {
  const requests: URL[] = [];
  page.on("request", req => { const url = new URL(req.url()); if (url.searchParams.has("outline")) requests.push(url); });
  await withTimeline(page, async store => {
    const index = page.getByRole("region", { name: "对话目录" });
    const current = index.locator('[aria-current="location"]');
    const field = page.getByTestId("message-body");
    const scroll = page.locator(".stream-scroll");
    await field.fill("留下这一份草稿");
    await expect(current).toContainText("第350页");
    await expect(current).toBeInViewport();
    expect(requests).toHaveLength(0);
    await scroll.evaluate(el => { el.scrollTop = 0; });
    await expect(current).toContainText("第301页");
    await expect(current).toBeInViewport();
    await index.getByRole("button", { name: "查看更早的提问" }).click();
    const question = index.getByRole("button", { name: /定位提问 第296页/ });
    await expect(question).toBeVisible();
    expect(requests).toHaveLength(1);
    await question.focus();
    await question.press("ArrowDown");
    await expect(index.getByRole("button", { name: /定位提问 第297页/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(scroll.locator('[data-entry-id="msg:item-297"]')).toBeInViewport();
    await expect(current).toContainText("第297页");
    await expect(field).toHaveValue("留下这一份草稿");
    await index.getByRole("button", { name: "最新", exact: true }).click();
    await expect(current).toContainText("第350页");
    await expect(scroll.locator('[data-entry-id="msg:item-350"]')).toBeInViewport();
    store.sendMessage({ conversationId: "default", author: "owner", body: "> 来源引文\n\n新提问" });
    store.sendMessage({ conversationId: "default", author: "user", body: "[方案评审] 目录 (v3)\n其他要求" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(current).toHaveText("新提问");
    await expect(index).not.toContainText("来源引文");
    await expect(index).not.toContainText("方案评审");
    expect(requests).toHaveLength(1);
    await page.setViewportSize({ width: 390, height: 780 });
    await page.getByRole("button", { name: "显示右侧栏" }).click();
    await index.getByRole("button", { name: /定位提问 第338页/ }).click();
    await expect(page.getByRole("dialog", { name: "右侧栏" })).toHaveCount(0);
    await expect(scroll.locator('[data-entry-id="msg:item-338"]')).toBeInViewport();
    await expect(field).toHaveValue("留下这一份草稿");
    await expect(page.getByRole("button", { name: "会话流转", exact: true })).toBeVisible();
  });
});

test("reading return restores the exact row after several find jumps, even when the original page was evicted", async ({ page }, info) => {
  await withTimeline(page, async store => {
    const stream = page.locator(".messages.stream-scroll");
    const row = stream.locator('[data-entry-id="msg:item-335"]');
    const field = page.getByTestId("message-body");
    const back = page.getByRole("button", { name: "返回原处", exact: true });
    const offset = () => row.evaluate(el => el.getBoundingClientRect().top -
      el.closest(".stream-scroll")!.getBoundingClientRect().top);
    await field.fill("我的草稿");
    await row.evaluate(el => {
      el.scrollIntoView({ block: "start" });
      el.closest(".stream-scroll")!.scrollTop += 18;
    });
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    const start = await offset();
    const current = page.getByRole("region", { name: "对话目录" }).locator('[aria-current]');
    await expect(current).toContainText(/第33[56]页/);
    const initialQuestion = await current.textContent();
    await page.keyboard.press("Control+f");
    const input = page.getByRole("searchbox", { name: "消息关键词" });
    await input.fill("蓝印");
    const found = stream.locator(".at-found");
    await expect(found).toContainText("第5页");
    await expect(found).toBeInViewport();
    await expect(current).toContainText("第5页");
    await expect(row).toHaveCount(0);
    await input.press("Enter");
    await expect(found).toContainText("第328页");
    await expect(current).toContainText("第328页");
    await input.press("Enter");
    await expect(found).toContainText("第5页");
    await expect(back).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("reading-return.png") });
    await back.click();
    await expect(input).toHaveCount(0);
    await expect(back).toHaveCount(0);
    await expect(row).toBeInViewport();
    await expect.poll(async () => Math.abs(start - await offset())).toBeLessThan(2);
    await expect(current).toHaveText(initialQuestion!);
    await expect(field).toHaveValue("我的草稿");
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    store.sendMessage({ author: "owner", body: "刚刚到达的消息" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(".nav-conv-row").filter({ hasText: "正文" })).toHaveAttribute("data-unread", "1");
    await expect.poll(async () => Math.abs(start - await offset())).toBeLessThan(2);
  });
});

test("reading return handles outline jumps, failed reload and a conversation switch without leaking an origin", async ({ page }, info) => {
  await withTimeline(page, async () => {
    const stream = page.locator(".messages.stream-scroll");
    const row = stream.locator('[data-entry-id="msg:item-333"]');
    const index = page.getByRole("region", { name: "对话目录" });
    const back = page.getByRole("button", { name: "返回原处", exact: true });
    const jump = async () => {
      await index.getByRole("button", { name: "查看更早的提问" }).click();
      await index.getByRole("button", { name: /定位提问 第290页/ }).click();
      await expect(stream.locator('[data-entry-id="msg:item-290"]')).toBeInViewport();
      await expect(back).toBeEnabled();
    };
    await row.evaluate(el => el.scrollIntoView({ block: "start" }));
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    await jump();
    await page.route("**/messages?around=item-333*", route => route.abort(), { times: 1 });
    await back.click();
    const retry = page.getByRole("button", { name: "重试返回原处" });
    await expect(retry).toBeVisible();
    await expect(stream.locator('[data-entry-id="msg:item-290"]')).toBeInViewport();
    await retry.click();
    await expect(row).toBeInViewport();
    await expect(back).toHaveCount(0);
    await jump();
    await page.setViewportSize({ width: 320, height: 690 });
    await expect(back).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".new-msg-pill")).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "会话流转", exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("reading-return-narrow.png") });
    await back.press("Enter");
    await expect(row).toBeInViewport();
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect(row).toBeInViewport();
    await jump();
    const threads = page.getByLabel("对话列表", { exact: true });
    await threads.getByText("附录", { exact: true }).click();
    await expect(stream).toContainText("参考书目");
    await expect(back).toHaveCount(0);
    await threads.getByText("正文", { exact: true }).click();
    await expect(stream.locator('[data-entry-id="msg:item-290"]')).toBeInViewport();
    await expect(back).toHaveCount(0);
  });
});

test("question filter reaches unloaded questions, pages matches and returns to reading", async ({ page }, info) => {
  const queries: URL[] = [];
  page.on("request", req => { const url = new URL(req.url()); if (url.searchParams.has("question")) queries.push(url); });
  await withTimeline(page, async () => {
    const index = page.getByRole("region", { name: "对话目录" });
    const open = index.getByRole("button", { name: "查找提问" });
    const field = index.getByRole("searchbox", { name: "查找提问" });
    const matches = index.getByRole("button", { name: /^定位提问/ });
    const row = page.locator('[data-entry-id="msg:item-330"]');
    const offset = () => row.evaluate(el => el.getBoundingClientRect().top);
    await row.evaluate(el => el.scrollIntoView({ block: "start" }));
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    const start = await offset();
    await index.getByRole("button", { name: "查看更早的提问" }).click();
    await expect(index).toContainText("第291页");
    // An empty subsequent page must preserve both the current rows and
    // the route back to the latest outline.
    await page.route("**/messages?outline=1&before=*", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), questions: [], more: false } });
    }, { times: 1 });
    await index.getByRole("button", { name: "查看更早的提问" }).click();
    await expect(index.getByRole("button", { name: "查看更早的提问" })).toHaveCount(0);
    await expect(index.getByRole("button", { name: "返回较新的提问" })).toBeEnabled();
    await expect(index).toContainText("第291页");
    await open.click();
    await expect(field).toBeFocused();
    await field.fill("无匹配提问");
    await expect(index.getByRole("status")).toContainText("未找到相关提问");
    await field.clear();
    await expect(index).toContainText("第291页");
    await field.pressSequentially("跨越山口");
    await expect(matches).toHaveCount(24);
    expect(queries).toHaveLength(2);
    await index.getByRole("button", { name: "查看更早的匹配提问" }).click();
    await expect(index).toContainText("第326页");
    await expect(index).not.toContainText("第327页");
    await page.screenshot({ path: info.outputPath("question-filter.png") });
    await index.getByRole("button", { name: "返回较新的匹配提问" }).click();
    await expect(index).toContainText("第327页");
    await field.press("Escape");
    await expect(open).toBeFocused();
    await expect(index).toContainText("第291页");
    await open.click();
    await field.fill("蓝印");
    await expect(matches).toHaveCount(2);
    await expect(index.locator("mark")).toHaveText(["蓝印", "蓝印"]);
    await index.getByRole("button", { name: /定位提问 第5页/ }).click();
    await expect(page.locator('[data-entry-id="msg:item-5"]')).toBeInViewport();
    await expect(index.locator("[aria-current]")).toContainText("第5页");
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect.poll(async () => Math.abs(await offset() - start)).toBeLessThan(2);
    await expect(field).toHaveCount(0);
    await expect(open).toBeVisible();
    expect(queries.every(url => url.searchParams.get("outline") === "1" && !url.searchParams.has("q"))).toBe(true);
  });
});

test("question filter dismisses before the drawer and ignores delayed matches after edits or a switch", async ({ page }, info) => {
  await withTimeline(page, async () => {
    const index = page.getByRole("region", { name: "对话目录" });
    const open = index.getByRole("button", { name: "查找提问" });
    const field = index.getByRole("searchbox", { name: "查找提问" });
    let release!: () => void;
    const wait = new Promise<void>(done => { release = done; });
    let started = false;
    let returned = false;
    await page.route("**/messages?outline=1*question=123", async route => {
      const response = await route.fetch();
      started = true;
      await wait;
      await route.fulfill({ response }).catch(() => {});
      returned = true;
    });
    try {
      await open.click();
      await field.fill("123");
      await field.press("Enter");
      await expect.poll(() => started).toBe(true);
      await field.press("Escape");
      await open.click();
      await field.fill("蓝印");
      await expect(index).toContainText("第5页");
    } finally { release(); }
    await expect.poll(() => returned).toBe(true);
    await expect(index).toContainText("第5页");
    await expect(page.locator('[data-entry-id="msg:item-123"]')).toHaveCount(0);
    await page.getByLabel("对话列表", { exact: true }).getByText("附录", { exact: true }).click();
    await expect(index).toContainText("参考书目");
    await expect(field).toHaveCount(0);
    await page.getByLabel("对话列表", { exact: true }).getByText("正文", { exact: true }).click();
    await page.setViewportSize({ width: 320, height: 700 });
    await page.getByRole("button", { name: "显示右侧栏" }).click();
    await open.click();
    await field.fill("蓝印");
    await expect(index).toContainText("第5页");
    await field.press("Escape");
    await expect(open).toBeFocused();
    await open.click();
    await field.fill("山口");
    await index.getByRole("button", { name: "查看更早的匹配提问" }).click();
    await expect(index).toContainText("第326页");
    await expect(field).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("question-filter-narrow.png") });
    await field.fill("蓝印");
    await field.press("Enter");
    await expect(page.getByRole("dialog", { name: "右侧栏" })).toHaveCount(0);
    await expect(page.locator('[data-entry-id="msg:item-328"]')).toBeInViewport();
  });
});

test("conversation outline clears delayed pages on switch", async ({ page }) => {
  await withTimeline(page, async () => {
    const index = page.getByRole("region", { name: "对话目录" });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    let returned = false;
    await page.route("**/messages?outline=1*", async route => {
      const response = await route.fetch();
      started = true;
      await held;
      await route.fulfill({ response }).catch(() => {});
      returned = true;
    });
    try {
      await index.getByRole("button", { name: "查看更早的提问" }).click();
      await expect.poll(() => started).toBe(true);
      await page.getByLabel("对话列表", { exact: true }).getByText("附录", { exact: true }).click();
      await expect(index).toContainText("参考书目");
    } finally { release(); }
    await expect.poll(() => returned).toBe(true);
    await expect(index).not.toContainText("跨越山口");
  });
});

test("conversation outline reaches questions behind full pages of replies without polling", async ({ page }) => {
  let loads = 0;
  page.on("request", req => { if (new URL(req.url()).searchParams.has("outline")) loads++; });
  await withTimeline(page, async store => {
    const index = page.getByRole("region", { name: "对话目录" });
    const questions = index.getByRole("button", { name: /定位提问/ });
    for (let i = 0; i < 80; i++) store.sendMessage({ author: "system", body: "成员动态" + i });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(questions).toHaveCount(24);
    await expect(questions.last()).toContainText("第350页");
    await expect(index.locator('[aria-current="location"]')).toContainText("第350页");
    expect(loads).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await index.getByRole("button", { name: "查看更早的提问" }).click();
    await expect(questions.last()).toContainText("第326页");
    await expect(questions).toHaveCount(24);
    await expect(questions.last()).toBeInViewport();
    await index.getByRole("button", { name: "返回较新的提问" }).click();
    await expect(questions.last()).toContainText("第350页");
    expect(loads).toBe(3);
    for (const n of [326, 302]) {
      await index.getByRole("button", { name: "查看更早的提问" }).click();
      await expect(questions.last()).toContainText("第" + n + "页");
    }
    await index.getByRole("button", { name: "最新", exact: true }).click();
    await expect(questions.last()).toContainText("第350页");
    expect(loads).toBe(6);
    await questions.last().click();
    await expect(page.locator('[data-entry-id="msg:item-350"]')).toBeInViewport();
  });
});

test("project and local find reveal literal attachment names without previewing or downloading", async ({ page }) => {
  await withTimeline(page, async (store, conversationId) => {
    const reads: string[] = [];
    page.on("request", request => {
      if (request.url().includes("/api/objects/")) reads.push(request.url());
    });
    const file = (name: string) => ({ name, mime: "text/plain", bytes: Buffer.from("手记原件") });
    const item = store.sendMessage({ author: "owner", body: "", attachments: [
      file("另一张照片.png"), file("湖边两日(1).PNG"), file("湖边两日(1).png 备份"),
    ] });
    store.db.prepare("UPDATE messages SET created_at = ? WHERE id = ?")
      .run(new Date(1_760_000_000_004).toISOString(), item.id);
    store.sendMessage({ conversationId, author: "owner", body: "短对话里的图片", attachments: [
      file("海边".repeat(30) + "第三张(2).txt"),
    ] });
    store.sendMessage({ conversationId, author: "editor", roleId: "editor",
      body: "~~~js\nconst completed = record.save();\n~~~", attachments: [file("record.save().txt")] });
    await page.reload();
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("正文", { exact: true }).click();
    await expect(page.locator('[data-entry-id="msg:item-350"]')).toBeVisible();
    const selected = () => page.evaluate(() => CSS.highlights.get("atelier-message")?.values().next().value?.toString());
    const field = page.getByLabel("消息关键词");
    const tag = page.locator(".stream-scroll .attachment-name.at-file-match");
    await page.keyboard.press("Control+k");
    await page.getByLabel("搜索对话或项目").fill("湖边两日(1).png");
    const result = page.getByRole("region", { name: "匹配消息" }).getByRole("button");
    await expect(result).toHaveCount(1);
    await expect(result).toContainText("附件 · 湖边两日(1).PNG");
    await result.click();
    await expect(field).toBeFocused();
    await expect(tag).toHaveText("湖边两日(1).PNG");
    await expect(tag).toBeInViewport();
    await expect.poll(selected).toBe("湖边两日(1).PNG");
    await field.press("Escape");
    await expect(tag).toHaveCount(0);
    await page.keyboard.press("Control+f");
    await field.fill("另一张照片");
    await expect(tag).toHaveText("另一张照片.png");
    await expect.poll(selected).toBe("另一张照片");
    await field.press("Escape");
    await nav.getByText("附录", { exact: true }).click();
    await expect(page.locator(".message-code")).toBeVisible();
    await page.keyboard.press("Control+f");
    await field.fill("record.save()");
    await expect.poll(selected).toBe("record.save()");
    await expect(tag).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 780 });
    await field.fill("第三张(2).txt");
    await expect.poll(selected).toBe("第三张(2).txt");
    await expect(tag).toBeInViewport();
    expect(await tag.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(page.getByRole("dialog", { name: "附件预览" })).toHaveCount(0);
    expect(reads).toEqual([]);
    await tag.click();
    await expect(page.getByRole("dialog", { name: "附件预览" })).toContainText("手记原件");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "附件预览" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /预览 .*第三张/ })).toBeFocused();
    await expect(tag).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(field).toHaveCount(0);
    await expect(tag).toHaveCount(0);
    const draft = page.getByTestId("message-body");
    await expect(draft).toBeFocused();
    await draft.fill("保留我的草稿");
    await page.keyboard.press("Control+f");
    await field.fill("第三张");
    await expect(tag).toBeVisible();
    await draft.press("Escape");
    await expect(field).toHaveValue("第三张");
    await expect(draft).toHaveValue("保留我的草稿");
    await page.keyboard.press("Control+k");
    await expect(page.getByLabel("搜索对话或项目")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(field).toHaveValue("第三张");
    await field.press("Escape");
    await expect(field).toHaveCount(0);
    await expect(draft).toHaveValue("保留我的草稿");
  });
});

test("project and local find reveal exact text in folded code and long replies and preserve reader choices", async ({ page }) => {
  await withTimeline(page, async (store, conversationId) => {
    const code = Array.from({ length: 90 }, (_, i) => i === 78 ? "const step = 'INDEX-79';" : "step" + i).join("\n");
    const body = ["试试下面的脚本。", "", "~~~js", code, "~~~", "", "~~~diff", code.replace("INDEX-79", "OTHER"), "~~~",
      "", ...Array.from({ length: 70 }, (_, i) => "正文段落 " + i + "\n"), "**深处的答案**",
      "", "[查看文档](https://example.invalid/hidden-xyz)"].join("\n");
    store.sendMessage({ conversationId, author: "editor", roleId: "editor", body });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const found = page.locator(".stream-scroll .at-found");
    const local = page.getByLabel("消息关键词");
    const blocks = page.locator(".message-code");
    const line = () => page.evaluate(() => {
      const hit = CSS.highlights.get("atelier-message")?.values().next().value;
      if (!(hit instanceof Range)) return "";
      const rect = hit.getBoundingClientRect();
      const viewport = document.querySelector(".stream-scroll")!.getBoundingClientRect();
      const codeBox = hit.startContainer.parentElement?.closest("pre")?.getBoundingClientRect();
      const shown = (box: DOMRect) => rect.top >= box.top && rect.bottom <= box.bottom &&
        rect.left >= box.left && rect.right <= box.right;
      return shown(viewport) && (!codeBox || shown(codeBox)) ? hit.toString() : "";
    });
    await page.keyboard.press("Control+k");
    await page.getByLabel("搜索对话或项目").fill("const step = 'index-79';");
    await page.getByRole("region", { name: "匹配消息" }).getByRole("button").click();
    await expect.poll(line).toBe("const step = 'INDEX-79';");
    await expect(blocks.first().locator(".syntax-keyword")).toHaveText("const");
    await expect(blocks.first().locator(".syntax-string")).toHaveText("'INDEX-79'");
    await expect(blocks.first().getByRole("button", { name: "收起" })).toBeVisible();
    await expect(blocks.last().locator(".diff-line")).toHaveCount(16);
    await expect(found.locator(".msg-tech-fold[open]")).toHaveCount(0);
    await local.press("Escape");
    await expect(blocks.first().locator("code")).not.toContainText("INDEX-79");
    await blocks.last().getByRole("button", { name: /展开全部/ }).click();
    await page.keyboard.press("Control+f");
    await local.fill("INDEX-79");
    await expect.poll(line).toBe("INDEX-79");
    await local.fill("step = 'INDEX");
    await expect.poll(line).toBe("step = 'INDEX");
    await local.fill("深处的答案");
    await expect.poll(line).toBe("深处的答案");
    await expect(blocks.first().locator("code")).not.toContainText("INDEX-79");
    await local.fill("hidden-xyz");
    await expect(found).not.toHaveClass(/at-highlighted/);
    expect(await line()).toBe("");
    await local.press("Escape");
    await expect(blocks.last().locator(".diff-line")).toHaveCount(90);
    expect(await page.evaluate(() => CSS.highlights.has("atelier-message"))).toBe(false);
  });
});

test("find traverses text, folded code and filenames in both directions and skips by message across pages", async ({ page }) => {
  await withTimeline(page, async store => {
    const code = Array.from({ length: 120 }, (_, i) => i === 107 ? "const mark = '航标';" : "line" + i).join("\n");
    const file = (name: string) => ({ name, mime: "text/plain", bytes: Buffer.from("原件") });
    store.db.prepare("UPDATE messages SET body = ? WHERE id = 'item-5'").run("远处的航标和岸边的航标。");
    store.sendMessage({ author: "editor", roleId: "editor",
      body: "检查航标。\n\n~~~js\n" + code + "\n~~~\n\n| 类型 |\n| --- |\n| 航标 |",
      attachments: [file("甲航标.txt"), file("乙航标.txt")] });
    const reads: string[] = [];
    page.on("request", req => {
      if (req.url().includes("/api/objects/")) reads.push(req.url());
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(".message-code")).toBeVisible();
    const input = page.getByLabel("消息关键词");
    const search = page.getByRole("search");
    const active = () => page.evaluate(() => {
      const range = CSS.highlights.get("atelier-message")?.values().next().value;
      if (!(range instanceof Range)) return "";
      const target = range.startContainer.parentElement!;
      const box = range.getBoundingClientRect();
      for (const area of [target.closest("pre"), target.closest(".stream-scroll")]) {
        if (!area) continue;
        const viewport = area.getBoundingClientRect();
        if (box.top < viewport.top || box.bottom > viewport.bottom) return "outside";
      }
      return target.closest(".attachment-name")?.textContent || (target.closest("pre") ? "code" :
        target.closest("td") ? "table" : target.closest("p")?.textContent ?? "");
    });
    await page.keyboard.press("Control+f");
    await input.fill("航标");
    await expect(search).toContainText("1/2 条");
    await expect(search).toContainText("1/2 处");
    await input.press("Control+Enter");
    await expect(search).toContainText("2/2 条");
    await expect(search).toContainText("1/5 处");
    await expect.poll(active).toContain("检查航标");
    await input.press("Enter");
    await expect.poll(active).toBe("code");
    await expect(search).toContainText("2/5 处");
    expect(await page.evaluate(() => CSS.highlights.get("atelier-message-others")?.size)).toBe(5);
    await page.setViewportSize({ width: 390, height: 780 });
    expect(await search.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await search.getByRole("button", { name: "下一处匹配" }).click();
    await expect.poll(active).toBe("table");
    await expect(input).toBeFocused();
    await input.press("Enter");
    await expect.poll(active).toBe("甲航标.txt");
    await input.press("Enter");
    await expect.poll(active).toBe("乙航标.txt");
    await input.press("Enter");
    await expect(search).toContainText("1/2 处");
    await input.press("Shift+Enter");
    await expect(search).toContainText("5/5 处");
    await expect.poll(active).toBe("乙航标.txt");
    await search.getByRole("button", { name: "上一条匹配消息" }).click();
    await expect(search).toContainText("1/2 处");
    await input.press("Escape");
    await expect(page.locator(".at-found")).toHaveCount(0);
    expect(await page.evaluate(() => CSS.highlights.has("atelier-message-others"))).toBe(false);
    expect(reads).toEqual([]);
  });
});

test("a single reply can cycle past the highlight budget and returns to the first occurrence", async ({ page }) => {
  await withTimeline(page, async store => {
    const content = "航向 ".repeat(360);
    store.sendMessage({ author: "editor", roleId: "editor", body: content });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(".masthead-title")).toHaveAttribute("title", "正文 · 352 条消息");
    await page.keyboard.press("Control+f");
    const input = page.getByLabel("消息关键词");
    await input.fill("航向");
    const search = page.getByRole("search");
    await expect(search).toContainText("1/360 处");
    await input.press("Shift+Enter");
    await expect(search).toContainText("360/360 处");
    const offset = () => page.evaluate(() => CSS.highlights.get("atelier-message")?.values().next().value?.startOffset);
    expect(await offset()).toBe(content.lastIndexOf("航向"));
    await input.press("Enter");
    await expect(search).toContainText("1/360 处");
    expect(await offset()).toBe(0);
  });
});

test("local find waits for IME, rejects unrelated hits, and protects new replies during search", async ({ page }) => {
  await withTimeline(page, async (store, other) => {
    const requests: string[] = [];
    await page.route("**/api/conversations/default/messages?*", async route => {
      const q = new URL(route.request().url()).searchParams.get("q");
      if (q) requests.push(q);
      if (q !== "错误来源") return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), conversationId: other, messageIds: ["item-5"] } });
    });
    await page.keyboard.press("Control+f");
    const field = page.getByLabel("消息关键词");
    await field.dispatchEvent("compositionstart");
    await field.fill("蓝印");
    await field.press("Enter");
    store.sendMessage({ author: "editor", roleId: "editor", body: "新到的回复" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const main = page.locator(".nav-conv-row").filter({ hasText: "正文" });
    await expect(main).toHaveAttribute("data-unread", "1");
    await expect(field).toBeFocused();
    expect(requests).toEqual([]);
    await field.dispatchEvent("compositionend");
    await expect(page.locator(".stream-scroll .at-found")).toContainText("第5页");
    await field.fill("错误来源");
    await expect(page.getByRole("search")).toContainText("查找失败");
    await expect(page.locator(".stream-scroll .at-found")).toHaveCount(0);
    await expect(main).toHaveAttribute("data-unread", "1");
  });
});

test("Ctrl+K matches task board paths, status and conversations and expands past twelve results", async ({ page }) => {
  test.setTimeout(60_000);
  await withTimeline(page, async (store, other) => {
    const { createSnapshotCandidate } = await import(pathToFileURL(resolve("packages/workspace/candidates.ts")).href);
    const task = store.createDraftTask("Direct Build: 校对营地地图");
    const round = store.createDraftRound(task.id, "草稿");
    const message = store.sendMessage({ author: "owner", conversationId: other, body: "校对营地地图", audience: ["editor"] });
    writeFileSync(join(store.root, "base.txt"), "sample");
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: "route",
      inputs: ["base.txt"], exclusions: [],
    });
    mkdirSync(join(candidate.sourcePath, "src"));
    writeFileSync(join(candidate.sourcePath, "src", "a.txt"), "another file");
    writeFileSync(join(candidate.sourcePath, "src", "route.txt"), "不应出现在搜索里的文件正文");
    store.db.prepare("INSERT INTO direct_builds " +
      "(id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES ('route',?,?,?,'editor',?,?,?,'ready','2026-12-01','2026-12-01')")
      .run(store.projectId, other, message.id, candidate.candidateId, task.id, round.id);
    for (let i = 1; i <= 14; i++) store.createDraftTask("分段校勘 " + i);
    const update = async () => {
      const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/state");
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await response;
    };
    await update();
    const search = page.getByLabel("搜索对话或项目");
    const tasks = page.getByRole("group", { name: "匹配任务" });
    const buttons = tasks.getByRole("button");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("项目任务").click();
    const board = page.getByLabel("筛选任务");
    const query = "SRC\\ROUTE.txt";
    for (const keyword of ["待采纳", "附录", query]) {
      await board.fill(keyword);
      await expect(page.locator("[data-work-id]")).toHaveCount(1);
      await page.keyboard.press("Control+k");
      await search.fill(keyword);
      await expect(buttons).toHaveCount(1);
      await expect(buttons).toContainText("校对营地地图");
    }
    await expect(tasks).toContainText("src/route.txt");
    await search.fill("不应出现在搜索里的文件正文");
    await expect(tasks).toHaveCount(0);
    await search.fill(query);
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(search).toBeFocused();
    let release!: () => void;
    const pending = new Promise<void>(done => { release = done; });
    let requested = false;
    await page.route("**/api/reviews/direct/route?*", async route => {
      requested = true;
      await pending;
      await route.continue();
    }, { times: 1 });
    await search.press("Enter");
    try {
      await expect.poll(() => requested).toBe(true);
      await expect(button("← 返回")).toBeFocused();
      await search.focus();
    } finally { release(); }
    await expect(page.locator('.rv-files [aria-current="true"]')).toHaveAttribute("title", "src/route.txt");
    await expect(search).toBeFocused();
    await search.fill("src/a.txt");
    await search.press("Enter");
    await expect(page.locator('.rv-files [aria-current="true"]')).toHaveAttribute("title", "src/a.txt");
    await expect(button("← 返回")).toBeFocused();
    await button("← 返回").click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("src/a.txt");
    await board.fill(query);
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.taskFilePaths.route.updatedAt = "stale";
      await route.fulfill({ response, json: data });
    }, { times: 1 });
    await update();
    await expect(page.locator("[data-work-id]")).toHaveCount(0);
    await page.keyboard.press("Control+k");
    await search.fill(query);
    await expect(tasks).toHaveCount(0);
    await search.fill("分段校勘");
    await expect(buttons).toHaveCount(13);
    const more = tasks.getByRole("button", { name: /显示更多任务/ });
    for (let i = 0; i < 12; i++) await search.press("ArrowDown");
    await expect(more).toHaveClass(/kbd-active/);
    await search.press("Enter");
    await expect(buttons).toHaveCount(14);
    await expect(more).toHaveCount(0);
    await expect(buttons.nth(12)).toHaveClass(/kbd-active/);
    await expect(buttons.nth(12)).toBeInViewport();
    await search.press("ArrowUp");
    await expect(buttons.nth(11)).toHaveClass(/kbd-active/);
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect(tasks).toHaveCount(0);
    await button("应用设置").click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("outside");
    await button("关闭 (Esc)").click();
    await expect(button("返回我的视角")).toBeVisible();
    await page.keyboard.press("Control+k");
    for (const keyword of [query, "校对营地地图"]) {
      await search.fill(keyword);
      await expect(tasks).toHaveCount(0);
    }
    await button("返回我的视角").click();
    await page.setViewportSize({ width: 320, height: 568 });
    await page.keyboard.press("Control+k");
    await search.fill("分段校勘");
    await more.click();
    await expect(buttons).toHaveCount(14);
    await expect(search).toBeFocused();
    await expect(buttons.nth(12)).toBeInViewport();
    expect(await tasks.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    await search.press("Escape");
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect(search).toHaveCount(0);
  });
});

test("Ctrl+K never auto-selects recent projects after fast input or IME composition", async ({ page }) => {
  let switches = 0;
  await page.addInitScript(() => {
    Object.assign(window, { desktopAPI: {
      bootstrap: async () => ({ localUrl: location.origin, sessionToken: "timeline-synthetic" }),
      recent: {
        list: async () => ({ data: [{ name: "另一个项目", path: "/synthetic-recent" }] }),
        record: async () => ({ ok: true }),
      },
      draft: { read: async (scope: object) => ({ ok: true, data: { ...scope, revision: 0,
        body: "", selectedRoleIds: [], hadAttachments: false, attachmentDescriptions: [] } }) },
    } });
  });
  await page.route("**/api/workspace", route => {
    if (route.request().method() !== "POST") return route.continue();
    switches++;
    return route.fulfill({ status: 409, json: { error: "synthetic" } });
  });
  await withTimeline(page, async () => {
    await page.keyboard.press("Control+k");
    const search = page.getByLabel("搜索对话或项目");
    await search.dispatchEvent("compositionstart");
    await search.fill("另一个项目");
    await search.press("Enter");
    await search.dispatchEvent("compositionend");
    await search.press("Enter");
    await expect(page.getByLabel("匹配消息")).toContainText("无匹配消息");
    await search.press("Enter");
    const recent = page.locator(".nav-recent-item");
    await expect(recent).toBeVisible();
    await expect(recent).not.toHaveClass(/kbd-active/);
    await search.press("ArrowDown");
    await expect(recent).toHaveClass(/kbd-active/);
    await search.fill("另一个");
    await expect(page.getByLabel("匹配消息")).toContainText("无匹配消息");
    await expect(recent).not.toHaveClass(/kbd-active/);
    expect(switches).toBe(0);
    await search.press("ArrowUp");
    await search.press("Enter");
    await expect.poll(() => switches).toBe(1);
  });
});

test("project message search drops stale terms, wrong bindings and late owner responses", async ({ page }) => {
  await withTimeline(page, async () => {
    const search = page.getByLabel("搜索对话或项目");
    const results = page.getByRole("region", { name: "匹配消息" });
    let release!: () => void;
    const wait = new Promise<void>(done => { release = done; });
    let started = 0;
    await page.route("**/api/conversations/messages/search?*", async route => {
      const response = await route.fetch();
      const url = new URL(route.request().url());
      if (url.searchParams.get("q") === "错项目") {
        const data = await response.json();
        data.workspaceBinding.epoch++;
        data.hits = [{ id: "item-49", conversationId: "default", snippet: "私密采访" }];
        return route.fulfill({ response, json: data });
      }
      if (!url.searchParams.has("roleId") && url.searchParams.get("q") === "私密采访") {
        started++;
        await wait;
      }
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      await page.keyboard.press("Control+k");
      await search.fill("私密采访");
      await expect.poll(() => started).toBe(1);
      await search.fill("参考书目");
      await expect(results).toContainText("参考书目");
      await search.fill("错项目");
      await expect(results).toContainText("暂时无法搜索消息");
      await expect(results).not.toContainText("私密采访");
      await search.fill("私密采访");
      await expect.poll(() => started).toBe(2);
      await page.getByRole("button", { name: "应用设置" }).click();
      await page.getByRole("switch", { name: "开发者模式" }).click();
      await page.getByRole("tab", { name: "执行与诊断" }).click();
      await page.getByLabel("viewer-nav").selectOption("outside");
      await page.getByRole("button", { name: "关闭 (Esc)" }).click();
      await expect(page.getByRole("button", { name: "返回我的视角" })).toBeVisible();
    } finally { release(); }
    await page.keyboard.press("Control+k");
    await search.fill("私密采访");
    await expect(results).toContainText("无匹配消息");
    await expect(page.locator("body")).not.toContainText("私密采访");
  });
});

test("changing conversation aborts slow pages and switching viewer drops private hits", async ({ page }) => {
  await withTimeline(page, async () => {
    let release!: () => void;
    const wait = new Promise<void>(done => { release = done; });
    let started = false;
    await page.route("**/api/conversations/default/messages?before=*", async route => {
      const response = await route.fetch();
      started = true;
      await wait;
      await route.fulfill({ response }).catch(() => {});
    });
    const scroll = page.locator(".messages.stream-scroll");
    await page.getByRole("button", { name: /加载更早的消息/ }).click();
    await expect.poll(() => started).toBe(true);
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("附录", { exact: true }).click();
    await expect(scroll).toContainText("参考书目");
    release();
    await nav.getByText("正文", { exact: true }).click();
    await expect(scroll.locator('[data-entry-id^="msg:"]')).toHaveCount(50);
    await page.keyboard.press("Control+f");
    const input = page.getByRole("searchbox", { name: "消息关键词" });
    await input.fill("私密采访");
    await expect(scroll.locator(".at-found")).toContainText("私密采访");
    await input.press("Escape");
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("outside");
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByRole("button", { name: "返回我的视角" })).toBeVisible();
    await expect(scroll).not.toContainText("私密采访");
    await expect(page.locator(".masthead-title")).toHaveAttribute("title", "正文 · 350 条消息");
    await expect(page.locator(".studio-inspector")).not.toContainText("消息数");
    await page.setViewportSize({ width: 390, height: 840 });
    await page.getByRole("button", { name: "显示右侧栏" }).click();
    await expect(page.getByRole("dialog", { name: "右侧栏" })).not.toContainText("消息数");
    await expect(page.locator(".masthead-title")).toHaveAttribute("title", "正文 · 350 条消息");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+f");
    const result = page.waitForResponse(r => r.url().includes("/messages?q="));
    await input.fill("私密采访");
    expect((await (await result).json()).messageIds).toEqual([]);
    await expect(page.getByRole("search")).toContainText("0/0");
  });
});

async function controlEvents(page: Page) {
  await page.addInitScript(() => {
    const request = window.fetch.bind(window);
    let offline = false;
    window.addEventListener("test-reconnect", () => { offline = false; });
    window.fetch = (input, init) => {
      if (input !== "/api/events") return request(input, init);
      if (offline) return Promise.resolve(new Response(null, { status: 503 }));
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const push = ({ event, seq, scope }: { event: string; seq: number; scope: string }) => {
            if (!init?.signal?.aborted) controller.enqueue(new TextEncoder().encode(
              "event: " + event + "\ndata: " + JSON.stringify({ seq, scope }) + "\n\n",
            ));
          };
          const forward = (event: Event) => push((event as CustomEvent).detail);
          window.addEventListener("test-seq", forward);
          window.addEventListener("test-disconnect", () => {
            offline = true;
            window.removeEventListener("test-seq", forward);
            controller.close();
          }, { once: true });
          push({ event: "ready", seq: 0, scope: "state" });
        },
      }), { headers: { "content-type": "text/event-stream" } }));
    };
  });
}

test("coalesces workbench events, recovers a sequence gap, and reuses project-wide reads during switches", async ({ page }) => {
  await controlEvents(page);
  const paths: string[] = [];
  page.on("request", req => paths.push(new URL(req.url()).pathname));
  await withTimeline(page, async store => {
    const nav = page.getByLabel("对话列表", { exact: true });
    const scroll = page.locator(".messages.stream-scroll");
    await nav.getByText("附录", { exact: true }).click();
    await expect(scroll).toContainText("参考书目");
    await nav.getByText("正文", { exact: true }).click();
    await expect(scroll).toContainText("第350页");
    expect(paths.filter(path => path === "/api/collaboration/context-deliveries")).toHaveLength(1);
    expect(paths.filter(path => path === "/api/collaboration/members/runtime")).toHaveLength(1);
    paths.length = 0;
    const notify = (seqs: number[]) => page.evaluate(values => {
      for (const seq of values) window.dispatchEvent(new CustomEvent("test-seq", {
        detail: { event: "queue-changed", seq, scope: "workbench" },
      }));
    }, seqs);
    const project = page.getByTestId("message-body");
    await project.fill("断线也要保留");
    store.renameConversation("default", "正文修订");
    await notify([1, 2, 3]);
    await expect(nav).toContainText("正文修订");
    expect(paths.filter(path => path === "/api/workbench")).toHaveLength(1);
    expect(paths).not.toContain("/api/state");
    store.sendMessage({ conversationId: "default", author: "owner", body: "恢复后读取" });
    await notify([5]);
    await expect(scroll).toContainText("恢复后读取");
    expect(paths.filter(path => path === "/api/state")).toHaveLength(1);
    await expect(project).toHaveValue("断线也要保留");
  });
});

test("a pending review uses push, catches a late final commit and recovers offline", async ({ page }) => {
  await page.clock.install();
  await controlEvents(page);
  let reads = 0;
  let running = true;
  let reviewing = true;
  await page.route("**/api/state?**", async route => {
    reads++;
    const response = await route.fetch();
    const state = await response.json();
    // Keep an unrelated plan in progress without starting a model or a real job.
    if (reviewing) state.collaboration.plans = [{
      planId: "review", version: 1, state: "review_pending", title: "校对", sourceMessageId: "elsewhere",
    }];
    if (running) state.queue = [{ id: "review-job", state: "running" }];
    await route.fulfill({ response, json: state });
  });
  await withTimeline(page, async store => {
    const scroll = page.locator(".messages.stream-scroll");
    const publish = (body: string) => store.sendMessage({ conversationId: "default", author: "owner", body });
    reads = 0;
    await page.clock.runFor(8_000);
    expect(reads).toBe(0);

    running = false;
    publish("队列已结束");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("test-seq", {
      detail: { event: "queue-changed", seq: 1, scope: "state" },
    })));
    await expect(scroll).toContainText("队列已结束");
    expect(reads).toBe(1);
    publish("收尾事务稍后写入");
    await page.clock.runFor(2_200);
    await expect(scroll).toContainText("收尾事务稍后写入");
    expect(reads).toBe(2);

    // A review can outlive the job. A lost event is eventually observed
    // even if the stream stays open, without frequent full snapshots.
    await page.clock.runFor(12_000);
    expect(reads).toBe(2);
    publish("漏发的通知");
    await page.clock.runFor(20_500);
    await expect(scroll).toContainText("漏发的通知");
    expect(reads).toBe(3);

    await page.evaluate(() => window.dispatchEvent(new Event("test-disconnect")));
    reviewing = false;
    publish("断线期间");
    await page.clock.runFor(2_200);
    await expect(scroll).toContainText("断线期间");
    expect(reads).toBe(4);
    // With no active work, only the reconnect can reveal this change.
    publish("重连后同步");
    await page.evaluate(() => window.dispatchEvent(new Event("test-reconnect")));
    await page.clock.runFor(5_500);
    await expect(scroll).toContainText("重连后同步");
    expect(reads).toBe(5);
    await page.clock.runFor(35_000);
    expect(reads).toBe(5);
  });
});
