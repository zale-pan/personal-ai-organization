import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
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

test("coalesces workbench events, recovers a sequence gap, and reuses project-wide reads during switches", async ({ page }) => {
  await page.addInitScript(() => {
    const request = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (input !== "/api/events") return request(input, init);
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const push = ({ event, seq, scope }: { event: string; seq: number; scope: string }) => {
            if (!init?.signal?.aborted) controller.enqueue(new TextEncoder().encode(
              "event: " + event + "\ndata: " + JSON.stringify({ seq, scope }) + "\n\n",
            ));
          };
          window.addEventListener("test-seq", event => push((event as CustomEvent).detail));
          push({ event: "ready", seq: 0, scope: "state" });
        },
      }), { headers: { "content-type": "text/event-stream" } }));
    };
  });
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
