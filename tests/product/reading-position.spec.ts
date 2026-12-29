import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1366, height: 768 } });

async function withWorkspace(page: Page, setup: (store: WorkspaceStore) => void, run: (store: WorkspaceStore) => Promise<void>) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "reading-"));
  const store = WorkspaceStore.initialize(root, "阅读手记", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "reading-synthetic";
  setup(store);
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await expect(page.getByTestId("message-body")).toBeEnabled();
    await run(store);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

test("message marks isolate public questions, persist ids only, and preserve keyboard focus on narrow screens", async ({ page }, info) => {
  await withWorkspace(page, store => {
    store.addRole({ id: "reader", name: "明鉴", kind: "review", agentConfig: "none", backend: "none" });
    store.createConversation({ title: "附录" });
    store.renameConversation("default", "正文");
    store.sendMessage({ author: "owner", body: "把书签放在哪里？" });
    store.sendMessage({ author: "system", body: "记录" });
    store.sendMessage({ author: "owner", body: "私密说明", audience: ["reader"] });
    store.sendMessage({ author: "明鉴", roleId: "reader", body: "把书签放在**页边**，重读时直接跳回。\n~~~ts\ntype Sample = string;\n~~~" });
  }, async () => {
    const trigger = page.getByRole("button", { name: "已标记的消息", exact: true });
    const panel = page.getByRole("dialog", { name: "已标记的消息" });
    const field = page.getByTestId("message-body");
    const rows = page.locator(".messages .proof-entry");
    const marks = rows.getByRole("button", { name: "标记消息" });
    await expect(trigger).toHaveCount(0);
    await expect(marks).toHaveCount(2);
    await expect(rows.filter({ hasText: "私密说明" }).locator(".msg-mark")).toHaveCount(0);
    await marks.first().press("Enter");
    await expect(trigger).toHaveText("1");
    await marks.last().click();
    await expect(trigger).toHaveText("2");
    const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("atelier:message-marks:")));
    expect(stored).toHaveLength(1);
    expect(JSON.parse(stored[0][1])).toEqual((await rows.filter({ has: page.locator(".msg-mark") })
      .evaluateAll(items => items.map(el => el.getAttribute("data-entry-id")?.slice(4)))).reverse());
    await page.reload();
    await expect(trigger).toHaveText("2");
    await field.fill("待补充");
    await page.mouse.move(0, 0);
    await page.screenshot({ path: info.outputPath("marks-wide.png") });
    await page.setViewportSize({ width: 320, height: 690 });
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await trigger.press("Enter");
    await expect(panel.locator(".marks-link").first()).toBeFocused();
    await expect(panel.locator(".marks-link").first()).toContainText("明鉴");
    await expect(panel.locator(".marks-link").first()).toContainText("放在页边");
    await expect(panel).not.toContainText("type Sample");
    await expect(panel.locator(".role-identity")).toHaveCSS("color",
      await rows.locator(".msg-agent-name.role-identity").first().evaluate(el => getComputedStyle(el).color));
    await page.keyboard.press("ArrowDown");
    await expect(panel.locator(".marks-link").last()).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(panel.locator(".marks-link").first()).toBeFocused();
    await expect(panel.locator(".marks-link").last()).toContainText("把书签放在哪里？");
    await expect(panel).not.toContainText("私密说明");
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.screenshot({ path: info.outputPath("marks-narrow.png") });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(field).toHaveValue("待补充");
    await page.setViewportSize({ width: 1366, height: 768 });
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("附录", { exact: true }).click();
    await expect(page.locator(".masthead-title")).toHaveText("附录");
    await expect(trigger).toHaveCount(0);
    await nav.getByText("正文", { exact: true }).click();
    await expect(trigger).toHaveText("2");
    await trigger.click();
    await panel.getByRole("button", { name: "取消标记" }).first().click();
    await expect(panel.locator(".marks-link")).toBeFocused();
    await expect(panel.locator(".marks-link")).toContainText("把书签放在哪里");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("reader");
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByRole("button", { name: "返回我的视角" })).toBeVisible();
    await expect(trigger).toHaveCount(0);
    await expect(rows.locator(".msg-mark[aria-pressed=true]")).toHaveCount(0);
  });
});

test("message marks preserve consecutive clicks during a slow write and roll back failed changes", async ({ page }) => {
  await withWorkspace(page, store => {
    for (const body of ["甲段", "乙段", "丙段"]) store.sendMessage({ author: "owner", body });
  }, async () => {
    const marks = page.locator(".messages .msg-mark");
    const trigger = page.getByRole("button", { name: "已标记的消息" });
    await expect(marks).toHaveCount(3);
    await page.evaluate(() => {
      const replies: Array<(ok: boolean) => void> = [];
      const writes: string[][] = [];
      Object.assign(window, {
        desktopAPI: { recent: {
          messageMarks: ({ ids }: { ids: string[] }) => {
            writes.push(ids);
            return new Promise(resolve => replies.push(ok => resolve({ ok })));
          },
        } },
        markReply: (index: number, ok: boolean) => replies[index](ok),
        markWrites: writes,
      });
    });
    await marks.nth(0).click();
    await marks.nth(1).click();
    await expect(trigger).toHaveCount(0);
    const [first, second] = await page.evaluate(() => Reflect.get(window, "markWrites"));
    expect(second).toHaveLength(2);
    expect(second[1]).toBe(first[0]);
    await page.evaluate(() => {
      Reflect.get(window, "markReply")(0, true);
      Reflect.get(window, "markReply")(1, true);
    });
    await expect(trigger).toHaveText("2");
    await marks.nth(2).click();
    await page.evaluate(() => Reflect.get(window, "markReply")(2, false));
    await expect(page.getByText("标记未保存，请重试。")).toBeInViewport();
    await expect(trigger).toHaveText("2");
    await expect(marks.nth(2)).toHaveAttribute("aria-pressed", "false");
    await trigger.click();
    const panel = page.getByRole("dialog", { name: "已标记的消息" });
    await expect(panel.locator(".marks-link").first()).toContainText("乙段");
    await expect(panel.locator(".marks-link").last()).toContainText("甲段");
  });
});

test("message marks locate an older page by id, return to the reader and remove unavailable messages", async ({ page }, info) => {
  await withWorkspace(page, store => {
    store.sendMessage({ author: "owner", body: "长篇开头" });
  }, async store => {
    const trigger = page.getByRole("button", { name: "已标记的消息", exact: true });
    const panel = page.getByRole("dialog", { name: "已标记的消息" });
    const scroll = page.locator(".messages.stream-scroll");
    const field = page.getByTestId("message-body");
    await scroll.getByRole("button", { name: "标记消息" }).click();
    await expect(trigger).toHaveText("1");
    store.db.exec("BEGIN");
    const insert = store.db.prepare("INSERT INTO messages(id,conversation_id,author,body,audience,created_at) VALUES (?, 'default','owner',?,'',?)");
    for (let i = 0; i < 120; i++) insert.run("item-" + i, "章节 " + i, new Date(Date.now() + i + 1000).toISOString());
    store.db.exec("COMMIT");
    await page.reload();
    const row = scroll.locator('[data-entry-id="msg:item-106"]');
    await expect(row).toBeVisible();
    await expect(scroll).not.toContainText("长篇开头");
    await field.fill("继续编辑");
    await row.evaluate(el => el.scrollIntoView({ block: "start" }));
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    await trigger.click();
    await panel.getByRole("button", { name: /长篇开头/ }).press("Enter");
    await expect(scroll.getByText("长篇开头", { exact: true })).toBeInViewport();
    const back = page.getByRole("button", { name: "返回原处", exact: true });
    await page.setViewportSize({ width: 320, height: 690 });
    await expect(back).toBeInViewport({ ratio: 1 });
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "会话流转", exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("marks-jump.png") });
    await back.click();
    await expect(row).toBeInViewport();
    await expect(field).toHaveValue("继续编辑");
    await page.route("**/messages?around=*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.messages[0].audience = ["private"];
      data.messages[0].body = "收回权限后不再可见";
      await route.fulfill({ response, json: data });
    });
    await trigger.click();
    await expect(panel.getByText(/暂时无法读取/)).toBeVisible();
    await expect(panel).not.toContainText("收回权限");
    await panel.getByRole("button", { name: "取消标记" }).click();
    await expect(panel).toHaveCount(0);
    await expect(trigger).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("recent conversations uses only visible visits, keeps unread while browsing, and resets for another viewer", async ({ page }) => {
  let other = "";
  await withWorkspace(page, store => {
    store.addRole({ id: "reader", name: "读者", kind: "implementation", agentConfig: "none", backend: "none" });
    store.createConversation({ title: "封面设计" });
    store.createConversation({ title: "0".repeat(48) });
    other = store.createConversation({ title: "附录" }).id;
    store.renameConversation("default", "正文");
    store.sendMessage({ conversationId: "default", author: "owner", body: "正文内容" });
  }, async store => {
    const nav = page.getByLabel("对话列表", { exact: true });
    const heading = page.locator("h1.masthead-title");
    const field = page.getByTestId("message-body");
    const picker = page.getByRole("dialog", { name: "最近访问" });
    const visit = async (title: string) => {
      await nav.getByText(title, { exact: true }).click();
      await expect(heading).toHaveText(title);
      await expect(field).toBeEnabled();
    };
    await visit("附录");
    await field.fill("附录草稿");
    await visit("正文");
    await page.keyboard.press("Control+Shift+k");
    await expect(picker.getByText("最近访问", { exact: true })).toBeVisible();
    await expect(picker.getByText("其他对话", { exact: true })).toBeVisible();
    await expect(picker.getByRole("option").first()).toHaveAccessibleName("附录");
    await expect(picker).not.toContainText("0 条");
    store.sendMessage({ conversationId: "default", author: "owner", body: "切换界面打开时的新消息" });
    store.sendMessage({ conversationId: other, author: "owner", body: "附录新内容" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(nav.locator("[data-unread]")).toHaveCount(2);
    await picker.getByRole("combobox").press("Enter");
    await expect(field).toHaveValue("附录草稿");
    await page.keyboard.press("Control+Shift+k");
    await expect(picker.getByRole("option", { selected: true })).toHaveAccessibleName("正文");
    await expect(nav.locator('[data-conversation-id="default"]')).toHaveAttribute("data-unread", "1");
    await page.keyboard.press("Escape");
    await visit("正文");
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("reader");
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByRole("button", { name: "返回我的视角" })).toBeVisible();
    await heading.getByRole("button").click();
    await expect(picker.getByText("其他对话", { exact: true })).toBeVisible();
    await expect(picker.getByText("最近访问", { exact: true })).toHaveCount(0);
    await expect(picker).not.toContainText("草稿");
  });
});

test("sidebar distinguishes duplicate names, follows one result through a reorder and cancels a missing match", async ({ page }, info) => {
  const ids: string[] = [];
  await withWorkspace(page, store => {
    store.renameConversation("default", "首页");
    for (let i = 0; i < 3; i++) {
      const id = store.createConversation().id;
      const time = new Date(1_760_000_000_000 + i).toISOString();
      store.db.prepare("UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?").run(time, time, id);
      ids.push(id);
    }
  }, async store => {
    const nav = page.getByLabel("对话列表", { exact: true });
    const row = (id: string) => nav.locator('[data-conversation-id="' + id + '"]');
    const search = page.getByRole("searchbox", { name: "搜索对话或项目" });
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
    const selected = nav.locator(".nav-conv-row.kbd-active");
    await row("default").locator(".nav-conv-main").click();
    await expect(nav.getByRole("button", { name: "新对话", exact: true })).toHaveCount(3);
    await expect(nav.locator(".nav-conv-ordinal")).toHaveText(["3", "2", "1"]);
    await page.mouse.move(600, 500);
    await nav.screenshot({ path: info.outputPath("sidebar-duplicates.png") });
    await page.keyboard.press("Control+k");
    await search.fill("新对话");
    await search.press("ArrowDown");
    await expect(selected).toHaveAttribute("data-conversation-id", ids[1]);
    store.sendMessage({ conversationId: ids[0], author: "system", body: "对话活动更新" });
    await refresh();
    await expect(nav.locator(".nav-conv-ordinal")).toHaveText(["1", "3", "2"]);
    await expect(selected).toHaveAttribute("data-conversation-id", ids[1]);
    await search.press("Enter");
    await expect(row(ids[1])).toHaveClass(/\bactive\b/);
    await expect(page.getByTestId("message-body")).toBeFocused();
    await page.keyboard.press("Control+k");
    await search.fill("新对话");
    await expect(selected).toHaveAttribute("data-conversation-id", ids[0]);
    store.renameConversation(ids[0], "另一个标题");
    await refresh();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(2);
    await expect(selected).toHaveCount(0);
    await search.press("Enter");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("新对话");
    await expect(row(ids[1])).toHaveClass(/\bactive\b/);
    store.renameConversation(ids[0], "新对话");
    await refresh();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(3);
    await expect(selected).toHaveCount(0);
    await search.press("ArrowDown");
    await expect(selected).toHaveAttribute("data-conversation-id", ids[0]);
    await search.press("ArrowDown");
    await expect(selected).toHaveAttribute("data-conversation-id", ids[2]);
    await search.press("Enter");
    await expect(row(ids[2])).toHaveClass(/\bactive\b/);
    await page.keyboard.press("Control+k");
    await search.fill("活动更新");
    const hit = page.getByRole("region", { name: "匹配消息" }).locator("button.kbd-active");
    await expect(hit.locator(".nav-conv-ordinal")).toHaveText("1");
    store.renameConversation(ids[2], "活动更新");
    await refresh();
    await expect(row(ids[2])).toBeVisible();
    await expect(hit).toContainText("对话活动更新");
    await search.press("Enter");
    await expect(page.locator(".stream-scroll .at-found")).toContainText("对话活动更新");
    await expect(row(ids[0])).toHaveClass(/\bactive\b/);
  });
});

test("draft filter keeps a stable sidebar, restores all after clearing the last draft, and hides private text", async ({ page }, info) => {
  let other = "";
  await withWorkspace(page, store => {
    store.renameConversation("default", "正文");
    store.createConversation({ title: "目录" });
    other = store.createConversation({ title: "附录" }).id;
  }, async () => {
    const nav = page.getByLabel("对话列表", { exact: true });
    const row = (id: string) => nav.locator('[data-conversation-id="' + id + '"] .nav-conv-main');
    const button = (name: string) => nav.getByRole("button", { name, exact: true });
    const input = page.getByTestId("message-body");
    const filter = nav.locator(".nav-drafts-filter");
    const position = () => row("default").locator(".nav-conv-title").boundingBox();
    await row("default").click();
    await expect(input).toBeEnabled();
    await expect(filter).toHaveCount(0);
    const before = await position();
    await input.fill("未发送正文");
    await expect(button("1 个草稿")).toBeVisible();
    expect(await position()).toEqual(before);
    await input.press("Control+s");
    await expect(input).toHaveValue("");
    await expect(button("1 个草稿")).toBeVisible();
    await input.fill("临时内容");
    await expect(button("1 个草稿")).toBeVisible();
    await input.fill("");
    await row(other).click();
    await expect(input).toHaveValue("");
    await page.reload();
    await expect(button("1 个草稿")).toBeVisible();
    await expect(row("default")).toHaveAccessibleDescription(/有未发送的草稿/);
    await row(other).click();
    await expect(input).toBeEnabled();
    await input.fill("未发送附录");
    await button("2 个草稿").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(2);
    await expect(nav).not.toContainText("未发送");
    await row("default").click();
    await expect(input).toHaveValue("");
    await page.getByRole("button", { name: "继续草稿", exact: true }).click();
    await expect(input).toHaveValue("未发送正文");
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await input.fill("");
    await expect(nav.locator(".nav-conv-row")).toHaveCount(1);
    await row(other).click();
    await expect(input).toHaveValue("未发送附录");
    await input.fill("");
    await expect(filter).toHaveCount(0);
    await expect(nav.locator(".nav-conv-row")).toHaveCount(3);
    await expect(input).toBeFocused();
    await input.fill("另一份内容");
    await page.setViewportSize({ width: 320, height: 720 });
    await page.getByRole("button", { name: "项目导航", exact: true }).click();
    await button("1 个草稿").click();
    await expect(row(other)).toBeInViewport();
    await nav.screenshot({ path: info.outputPath("sidebar-draft.png") });
    await button("显示全部").click();
    await expect(nav.locator(".nav-conv-row")).toHaveCount(3);
  });
});

test("F2 starts a selected inline rename from the sidebar title only, and Escape returns there", async ({ page }) => {
  let other = "";
  await withWorkspace(page, store => {
    store.renameConversation("default", "正文");
    other = store.createConversation({ title: "附录" }).id;
  }, async store => {
    const input = page.getByTestId("message-body");
    const editor = page.getByRole("textbox", { name: "重命名对话标题" });
    const row = page.locator('[data-conversation-id="' + other + '"] .nav-conv-main');
    await page.locator('[data-conversation-id="default"] .nav-conv-main').click();
    await input.fill("还没写完");
    await input.press("F2");
    await expect(editor).toHaveCount(0);
    await row.press("Shift+F2");
    await expect(editor).toHaveCount(0);
    await row.press("F2");
    await expect(editor).toBeFocused();
    expect(await editor.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart!, el.selectionEnd!))).toBe("附录");
    await editor.fill("  ");
    await editor.press("Enter");
    const error = page.getByText("对话标题不能为空", { exact: true });
    await expect(error).toBeVisible();
    await editor.press("Escape");
    await expect(error).toHaveCount(0);
    await expect(row).toBeFocused();
    await expect(row).toContainText("附录");
    await row.press("F2");
    await editor.fill("路线记录");
    await editor.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(editor).toBeFocused();
    await editor.press("Enter");
    await expect(row).toContainText("路线记录");
    await expect(row).toBeFocused();
    expect(store.getConversation(other)?.title).toBe("路线记录");
    await row.press("F2");
    const search = page.getByRole("searchbox", { name: "搜索对话或项目" });
    await search.fill("正文");
    await expect(editor).toHaveCount(0);
    await page.locator('[data-conversation-id="default"] .nav-conv-main').press("F2");
    await expect(editor).toHaveValue("正文");
    await editor.fill("新标题");
    await editor.press("Enter");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("正文");
    await search.press("Escape");
    await expect(row).toContainText("路线记录");
    await expect(input).toHaveValue("还没写完");
  });
});

test("recent conversations distinguishes duplicate titles without exposing messages, including at 320px", async ({ page }) => {
  const ids: string[] = [];
  const title = "阅读页排版";
  await withWorkspace(page, store => {
    store.renameConversation("default", "正文");
    store.createConversation({ title: "目录" });
    for (let i = 0; i < 3; i++) ids.push(store.createConversation({ title }).id);
    store.sendMessage({ conversationId: ids[2], author: "owner", body: "私有正文" });
  }, async () => {
    await page.route("**/api/state?**", async route => {
      const response = await route.fetch();
      const state = await response.json();
      for (const item of state.conversations) {
        const i = ids.indexOf(item.id);
        if (i < 0) continue;
        item.createdAt = "2026-01-01T08:00:0" + i + "Z";
        item.updatedAt = "2026-01-01T08:12:00Z";
      }
      await route.fulfill({ response, json: state });
    });
    const field = page.getByTestId("message-body");
    const visit = async (id: string) => {
      await page.locator('[data-conversation-id="' + id + '"] .nav-conv-main').click();
      await expect(field).toBeEnabled();
    };
    await visit(ids[0]);
    await field.fill("私有草稿");
    await visit("default");
    await page.setViewportSize({ width: 320, height: 580 });
    const picker = page.getByRole("dialog", { name: "最近访问" });
    const input = picker.getByRole("combobox");
    const selected = picker.getByRole("option", { selected: true });
    await page.keyboard.press("Control+Shift+k");
    await expect(picker.getByRole("option", { name: "目录", exact: true })).toHaveText("目录");
    await input.fill(title);
    await expect(picker.getByRole("option")).toHaveCount(3);
    await expect(selected).toHaveAccessibleName(/^阅读页排版，.*0 条消息 · 第 1 个$/);
    await expect(selected).toContainText("草稿");
    await expect(picker.getByRole("option", { name: /第 2 个$/ })).toHaveCount(1);
    await expect(picker.getByRole("option", { name: /1 条消息$/ })).toHaveCount(1);
    await expect(picker).not.toContainText("私有");
    for (const id of ids) await expect(picker).not.toContainText(id);
    expect(await picker.locator(".recent-detail").evaluateAll(nodes => nodes.every(el =>
      el.scrollWidth <= el.clientWidth && el.clientHeight < 26))).toBe(true);
    await input.press("Enter");
    await expect(field).toHaveValue("私有草稿");
    await page.keyboard.press("Control+Shift+k");
    await input.fill(title);
    await expect(picker.getByRole("option", { name: /第 2 个$/ })).toHaveCount(1);
    await input.press("Escape");
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("recent conversations accepts one reopen during its own delayed switch and drops cancelled requests", async ({ page }) => {
  let other = "";
  await withWorkspace(page, store => {
    store.renameConversation("default", "正文");
    other = store.createConversation({ title: "附录" }).id;
  }, async () => {
    const heading = page.locator("h1.masthead-title");
    const trigger = heading.getByRole("button", { name: "最近访问" });
    const picker = page.getByRole("dialog", { name: "最近访问" });
    const field = page.getByTestId("message-body");
    const nav = page.getByLabel("对话列表", { exact: true });
    const shortcut = () => page.keyboard.press("Control+Shift+k");
    const visit = async (title: string) => {
      await nav.getByText(title, { exact: true }).click();
      await expect(heading).toHaveText(title);
      await expect(field).toBeEnabled();
    };
    await visit("附录");
    await field.fill("草稿保留");
    await visit("正文");
    const delayed = async (id: string, action: () => Promise<void>, cancel?: () => Promise<void>) => {
      let release!: () => void;
      const wait = new Promise<void>(done => { release = done; });
      await page.route("**/api/state?**", async route => {
        if (new URL(route.request().url()).searchParams.get("conversationId") === id) await wait;
        await route.continue();
      });
      try {
        await action();
        await expect(trigger).toBeDisabled();
        await shortcut();
        await expect(picker).toHaveCount(0);
        await cancel?.();
      } finally { release(); }
      await expect(trigger).toBeEnabled();
      await page.unrouteAll({ behavior: "wait" });
    };
    const choose = async () => {
      await shortcut();
      await picker.getByRole("combobox").press("Enter");
    };
    await field.focus();
    await delayed(other, choose);
    await expect(picker.getByRole("option", { selected: true })).toHaveAccessibleName("正文");
    await expect(picker.getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(heading).toHaveText("附录");
    await expect(field).toHaveValue("草稿保留");
    await delayed("default", choose, () => page.keyboard.press("Escape"));
    await expect(heading).toHaveText("正文");
    await expect(picker).toHaveCount(0);
    await delayed(other, () => nav.getByText("附录", { exact: true }).click());
    await expect(heading).toHaveText("附录");
    await expect(picker).toHaveCount(0);
    await delayed("default", choose, () => page.getByRole("button", { name: "应用设置" }).focus());
    await expect(heading).toHaveText("正文");
    await expect(picker).toHaveCount(0);
  });
});

test("recent conversations remembers visits separately from Back and keeps the draft, position and focus", async ({ page }) => {
  await withWorkspace(page, store => {
    store.createConversation({ title: "附录" });
    store.createConversation({ title: "索引" });
    store.renameConversation("default", "正文");
    for (let i = 0; i < 20; i++) store.sendMessage({ conversationId: "default", author: "owner",
      body: "正文第" + i + "段 · " + "山间的花逐渐开了。".repeat(9) });
  }, async () => {
    const heading = page.locator("h1.masthead-title");
    const nav = page.getByLabel("对话列表", { exact: true });
    const draft = page.getByTestId("message-body");
    const stream = page.locator(".messages.stream-scroll");
    const visit = async (title: string) => {
      await nav.getByText(title, { exact: true }).click();
      await expect(heading).toHaveText(title);
      await expect(draft).toBeEnabled();
    };
    await visit("正文");
    await draft.fill("未发出的正文草稿");
    await stream.evaluate(el => { el.scrollTop = 756; });
    await expect(page.getByRole("button", { name: /回到最新/ })).toBeVisible();
    await visit("附录");
    await draft.fill("附录草稿");
    await visit("索引");
    await page.getByRole("button", { name: "后退到「附录」" }).click();
    await expect(draft).toHaveValue("附录草稿");
    await draft.focus();
    await page.keyboard.press("Control+Shift+k");
    const picker = page.getByRole("dialog", { name: "最近访问" });
    const input = picker.getByRole("combobox", { name: "筛选对话" });
    const selected = picker.getByRole("option", { selected: true });
    await expect(input).toBeFocused();
    await expect(selected).toHaveAccessibleName("索引");
    await expect(picker.getByRole("option")).toHaveCount(2);
    await input.press("ArrowDown");
    await expect(selected).toHaveAccessibleName("正文");
    await expect(selected).toContainText("草稿");
    await input.fill("不存在");
    await input.press("Enter");
    await expect(picker.getByRole("status")).toHaveText("没有匹配的对话");
    await input.press("Escape");
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("附录草稿");
    await expect(page.getByRole("button", { name: "前进到「索引」" })).toBeEnabled();
    await page.keyboard.press("Control+Shift+k");
    await input.press("Enter");
    await expect(heading).toHaveText("索引");
    await expect(draft).toBeFocused();
    await page.setViewportSize({ width: 360, height: 652 });
    await heading.getByRole("button", { name: "最近访问" }).click();
    await expect(picker).toBeInViewport({ ratio: 1 });
    await input.fill("正文");
    await expect(picker.getByRole("option")).toHaveCount(1);
    await selected.click();
    await expect(heading).toHaveText("正文");
    await expect(draft).toHaveValue("未发出的正文草稿");
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect.poll(() => stream.evaluate(el => el.scrollTop)).toBe(756);
  });
});

test("recent conversations observes removals and modal, IME and active chat boundaries", async ({ page }) => {
  let other = "";
  await withWorkspace(page, store => {
    store.createConversation({ title: "正文目录" });
    other = store.createConversation({ title: "附录" }).id;
    store.renameConversation("default", "正文");
  }, async store => {
    const heading = page.locator("h1.masthead-title");
    const picker = page.getByRole("dialog", { name: "最近访问" });
    const nav = page.getByLabel("对话列表", { exact: true });
    const input = page.getByTestId("message-body");
    const shortcut = () => page.keyboard.press("Control+Shift+k");
    await nav.getByText("附录", { exact: true }).click();
    await expect(heading).toHaveText("附录");
    await nav.getByText("正文", { exact: true }).click();
    await expect(heading).toHaveText("正文");
    await input.focus();
    await input.dispatchEvent("keydown", { key: "K", ctrlKey: true, shiftKey: true, isComposing: true });
    await expect(picker).toHaveCount(0);
    await page.keyboard.press("Control+/");
    await expect(page.getByRole("dialog", { name: "快捷键与模式说明" })).toBeVisible();
    await shortcut();
    await expect(picker).toHaveCount(0);
    await page.keyboard.press("Escape");
    await heading.getByRole("button").click();
    const selected = picker.getByRole("option", { selected: true });
    await expect(selected).toHaveAccessibleName("附录");
    const search = picker.getByRole("combobox");
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(search).toBeFocused();
    store.renameConversation(other, "附录新名");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(selected).toHaveAccessibleName("附录新名");
    await search.fill("录");
    await expect(selected).toHaveAccessibleName("附录新名");
    store.deleteConversation(other);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(picker.getByRole("option")).toHaveCount(1);
    await expect(selected).toHaveCount(0);
    await search.press("Enter");
    await expect(picker).toBeVisible();
    await search.press("Escape");
    await expect(heading.getByRole("button")).toBeFocused();
    await expect(heading).toHaveText("正文");
    await page.getByRole("button", { name: "项目任务" }).click();
    await shortcut();
    await expect(picker).toHaveCount(0);
  });
});

test("Atelier restores independent reading anchors after chat switches and background updates", async ({ page }) => {
  await withWorkspace(page, store => {
    store.renameConversation("default", "上册");
    const other = store.createConversation({ title: "下册" });
    for (const [volume, conversationId] of [["下", other.id], ["上", "default"]]) {
      for (let i = 0; i < 26; i++) {
        store.sendMessage({ conversationId, author: "owner", body: volume + "册第" + i + "段 · " + "山间的花逐渐开了。".repeat(9) });
      }
    }
  }, async store => {
    const scroll = page.locator(".messages.stream-scroll");
    const nav = page.getByLabel("对话列表", { exact: true });
    const switchTo = async (title: string) => {
      await nav.getByText(title, { exact: true }).click();
      await expect(scroll.locator(".stream-inner:not(.switching)")).toContainText(title + "第25段");
    };
    const offset = () => scroll.evaluate(el => el.scrollTop);
    const gap = () => scroll.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    const setOffset = async (top: number) => {
      await scroll.evaluate((el, px) => { el.scrollTop = px; }, top);
      await expect(page.getByRole("button", { name: /回到最新/ })).toBeVisible();
      await expect.poll(offset).toBe(top);
    };
    await switchTo("上册");
    await expect.poll(gap).toBeLessThan(2);
    await setOffset(760);
    await switchTo("下册");
    await expect.poll(gap).toBeLessThan(2);
    await setOffset(1350);
    await switchTo("上册");
    await expect.poll(offset).toBe(760);
    await switchTo("下册");
    await expect.poll(offset).toBe(1350);
    await switchTo("上册");
    await expect.poll(offset).toBe(760);
    const field = page.getByTestId("message-body");
    await field.fill("未发出的草稿");
    await page.getByRole("button", { name: /项目任务/ }).click();
    await expect(page.getByRole("button", { name: "返回对话" })).toBeVisible();
    store.sendMessage({ conversationId: "default", author: "owner", body: "隐藏时更新" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(scroll).toContainText("隐藏时更新");
    await page.getByRole("button", { name: "返回对话" }).click();
    await expect.poll(offset).toBe(760);
    await expect(field).toHaveValue("未发出的草稿");
    const latest = page.getByRole("button", { name: "回到最新", exact: true });
    const firstUnread = page.getByRole("button", { name: "定位首条未读消息" });
    await expect(firstUnread).toHaveText("1 条新消息");
    await expect(latest).toBeVisible();
    await latest.click();
    await expect.poll(gap).toBeLessThan(2);
    await expect(latest).toHaveCount(0);
    await expect(firstUnread).toHaveCount(0);

    await page.keyboard.press("Control+f");
    const search = page.getByRole("searchbox", { name: "消息关键词" });
    await search.fill("上册第12段");
    const found = scroll.locator(".at-found");
    await expect(found).toBeInViewport();
    await expect.poll(gap).toBeGreaterThan(500);
    const before = await offset();
    store.sendMessage({ conversationId: "default", author: "owner", body: "阅读期间更新" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const unread = page.getByRole("button", { name: /有新消息/ });
    await expect(unread).toBeVisible();
    await expect.poll(offset).toBe(before);
    await expect(found).toBeInViewport();
    await search.press("Escape");
    await unread.click();
    await expect.poll(gap).toBeLessThan(2);
  });
});

test("the latest message stays visible through continuous resizing without moving a reader or clearing unread", async ({ page }) => {
  const resize = (width: number, height: number) => page.setViewportSize({ width, height });
  await resize(1330, 810);
  await withWorkspace(page, store => {
    for (let i = 0; i < 18; i++) {
      store.sendMessage({ author: "owner", body: "段落" + i + " · " + "午后的小径穿过山谷。".repeat(11) });
    }
    store.sendMessage({ author: "owner", body: "最新一条" });
  }, async store => {
    const stream = page.locator(".messages.stream-scroll");
    const gap = () => stream.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
    const pinned = async () => {
      await expect.poll(gap).toBeLessThan(2);
      await expect(stream.getByText("最新一条", { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(page.locator(".new-msg-pill")).toBeHidden();
    };
    await pinned();
    await resize(920, 635);
    await pinned();
    await resize(760, 620);
    await resize(650, 600);
    await resize(540, 590);
    await pinned();
    const field = page.getByTestId("message-body");
    await field.fill("第一行\n第二行\n第三行\n第四行\n第五行");
    await pinned();
    await resize(1330, 810);
    const inspector = page.getByRole("button", { name: /显示右侧栏|隐藏右侧栏/ });
    await inspector.click();
    await pinned();
    await inspector.click();
    await pinned();
    await resize(920, 635);
    await resize(710, 570);
    await resize(1320, 810);
    await resize(540, 590);
    await pinned();

    await stream.evaluate(el => { el.scrollTop = 0; });
    await expect(page.getByRole("button", { name: /回到最新/ })).toBeVisible();
    store.sendMessage({ author: "owner", body: "缩放前的新消息" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const unread = page.getByRole("button", { name: /有新消息/ });
    await expect(unread).toBeVisible();
    await resize(920, 635);
    await resize(710, 570);
    await field.fill("草稿");
    await expect(stream.getByText(/^段落0 ·/)).toBeInViewport();
    await expect(unread).toBeVisible();
    await unread.click();
    await expect.poll(gap).toBeLessThan(2);
    await expect(stream.getByText("缩放前的新消息")).toBeInViewport({ ratio: 1 });
  });
});

test("settings loads on demand, protects the editor during a slow load and never reopens after dismissal", async ({ page }) => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route("**/assets/GroupSettings-*.js", async route => {
    requests++;
    await wait;
    await route.continue();
  });
  await withWorkspace(page, () => {}, async store => {
    const input = page.getByTestId("message-body");
    const open = page.getByRole("button", { name: "应用设置" });
    const close = page.getByRole("button", { name: "关闭 (Esc)" });
    const pending = page.getByRole("dialog", { name: "打开设置" });
    expect(requests).toBe(0);
    await input.fill("保留这段文字");
    const response = page.waitForResponse(r => /\/assets\/GroupSettings-.*\.js$/.test(r.url()));
    try {
      await page.keyboard.press("Control+,");
      await expect(pending.getByRole("status")).toBeFocused();
      await expect.poll(() => requests).toBe(1);
      await page.keyboard.press("Enter");
      await expect(pending).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(input).toBeFocused();
    } finally { release(); }
    await response;
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(input).toHaveValue("保留这段文字");
    expect(store.listMessages()).toHaveLength(0);
    for (let i = 0; i < 2; i++) {
      await open.click();
      await expect(close).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(open).toBeFocused();
    }
    expect(requests).toBe(1);
  });
});

test("settings accepts Escape as soon as the lazy panel takes focus", async ({ page }) => {
  await withWorkspace(page, () => {}, async () => {
    const open = page.getByRole("button", { name: "应用设置" });
    // Dispatch on the first committed panel, before passive effects can run.
    // A second Playwright round-trip can otherwise mask a missing listener.
    const handled = await open.evaluate(opener => new Promise<boolean>(resolve => {
      if (!(opener instanceof HTMLButtonElement)) throw new Error("Expected a settings button");
      const observer = new MutationObserver(() => {
        const drawer = document.querySelector(".drawer-backdrop");
        if (!drawer || !drawer.contains(document.activeElement)) return;
        observer.disconnect();
        const key = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        document.activeElement!.dispatchEvent(key);
        resolve(key.defaultPrevented);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      opener.focus();
      opener.click();
    }));
    expect(handled).toBe(true);
    await expect(page.locator(".drawer-backdrop")).toHaveCount(0);
    await expect(open).toBeFocused();
  });
});

test("a failed settings import can be retried without reloading or losing the draft", async ({ page }) => {
  let requests = 0;
  await page.route("**/assets/GroupSettings-*.js", route => ++requests === 1 ? route.abort() : route.continue());
  await withWorkspace(page, () => {}, async () => {
    const input = page.getByTestId("message-body");
    await input.fill("还没写完");
    await page.keyboard.press("Control+,");
    await expect(page.getByRole("alert")).toContainText("设置加载失败");
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByRole("button", { name: "关闭 (Esc)" })).toBeFocused();
    await expect(page.getByRole("tablist", { name: "应用设置分区" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("还没写完");
    expect(requests).toBe(2);
  });
});

test("Atelier shows the first member action and a compact tab bar on narrow screens", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await withWorkspace(page, () => {}, async () => {
    for (const width of [320, 375]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 690 });
      const add = page.getByRole("button", { name: "添加成员", exact: true });
      await expect(add).toBeInViewport({ ratio: 1 });
      await add.click();
      const rail = page.getByRole("tablist", { name: "应用设置分区" });
      await expect(rail.getByRole("tab", { name: "成员与模型" })).toHaveAttribute("aria-selected", "true");
      await expect.poll(() => rail.evaluate(el => el.getBoundingClientRect().height)).toBeLessThanOrEqual(60);
      await expect(rail.getByRole("switch", { name: "开发者模式" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(rail).toHaveCount(0);
    }
    await page.keyboard.press("Control+/");
    const help = page.getByRole("dialog", { name: "快捷键与模式说明" });
    await expect(help).toContainText("查找当前对话");
    await expect(help).toContainText("快速修改");
    await expect(help).toContainText("会话流转");
    await expect(help).toContainText("整理为方案");
  });
});

test("Atelier navigates a long reply outline and reports clipboard rejection", async ({ page }) => {
  const body = ["开头", "中段", "结尾"]
    .map(title => "## " + title + "\n\n" + "种一排玫瑰，等明年春天。".repeat(72)).join("\n\n");
  await withWorkspace(page, store => {
    store.addRole({ id: "reader", name: "读者", kind: "implementation", agentConfig: "none", backend: "none" });
    store.sendMessage({ roleId: "reader", author: "读者", body });
  }, async () => {
    await page.getByText("回复目录 · 3 节").click();
    await page.locator(".timeline-outline").getByRole("button", { name: "中段", exact: true }).click();
    const heading = page.getByRole("heading", { name: "中段" });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect(page.getByText("回复目录 · 3 节")).toBeInViewport();
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      document.execCommand = () => false;
    });
    await page.getByRole("button", { name: "复制", exact: true }).click();
    await expect(page.getByText("复制失败，请手动复制")).toBeVisible();
    await expect(page.getByText("已复制", { exact: true })).toHaveCount(0);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
      });
    });
    await page.getByRole("button", { name: "复制失败，请手动复制" }).click();
    await expect(page.getByText("已复制", { exact: true })).toBeVisible();
    expect(await page.locator("body").getAttribute("data-copied")).toBe(body);
  });
});


test("Atelier keeps the chosen density after reload and supports reading and writing at each size", async ({ page }) => {
  test.setTimeout(75_000);
  await withWorkspace(page, store => {
    store.addRole({ id: "reader", name: "读者", kind: "implementation", agentConfig: "none", backend: "none" });
    for (let i = 0; i < 10; i++) {
      store.sendMessage({ author: "owner", body: "第 " + (i + 1) + " 轮。保留日期分组，能把手机上的短注移到照片下方吗？" });
      store.sendMessage({ roleId: "reader", author: "读者", body: "已把短注放到照片下方。平板上暂时保留双栏。\n\n下一步检查图片加载失败时的版式，以及跨天的游记。" });
    }
  }, async store => {
    const input = page.getByTestId("message-body");
    const html = page.locator("html");
    const scroll = page.locator(".messages.stream-scroll");
    await expect(html).toHaveAttribute("data-density", "compact");
    const open = page.getByRole("button", { name: "应用设置", exact: true });
    const group = page.getByRole("group", { name: "界面密度" });
    const change = async (name: string) => {
      await open.click();
      await page.getByRole("tab", { name: "外观", exact: true }).click();
      await expect(page.getByRole("group", { name: "主题模式" })).toBeVisible();
      const choice = group.getByRole("button", { name });
      await choice.click();
      await expect(choice).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Escape");
      await expect(group).toHaveCount(0);
    };
    const inspect = async (density: "compact" | "comfortable") => {
      for (const [width, height] of [[320, 568], [390, 812], [683, 384], [1366, 768]]) {
        await page.setViewportSize({ width, height });
        await expect(html).toHaveAttribute("data-density", density);
        await input.fill("阅读草稿" + width);
        await expect(input).toHaveValue("阅读草稿" + width);
        await expect(input).toBeInViewport();
        await expect(scroll.locator(".msg-agent-body p").first()).toHaveCSS("font-size",
          width < 760 ? (density === "compact" ? "15px" : "16px") : (density === "compact" ? "14px" : "15px"));
        expect(await page.evaluate(() => {
          const tiny = Array.from(document.querySelectorAll(".header-action-btn, .nav-conv-action-btn, .inspector-link-btn"))
            .filter(el => el.clientWidth > 0 && (el.getBoundingClientRect().width < 24 || el.getBoundingClientRect().height < 24));
          return { overflow: document.documentElement.scrollWidth - innerWidth, tiny: tiny.map(el => el.className) };
        })).toEqual({ overflow: 0, tiny: [] });
      }
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const box = await scroll.boundingBox();
      expect(box).not.toBeNull();
      return scroll.evaluate(el => {
        const { top, bottom } = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll("[data-entry-id]")).filter(entry => {
          const row = entry.getBoundingClientRect();
          return row.top >= top - 1 && row.bottom <= bottom + 1;
        }).length;
      });
    };
    const compact = await inspect("compact");
    await page.setViewportSize({ width: 320, height: 568 });
    await change("舒展");
    await expect(input).toHaveValue("阅读草稿1366");
    await page.reload();
    await expect(input).toBeEnabled();
    const comfortable = await inspect("comfortable");
    expect(compact).toBeGreaterThan(comfortable);

    for (const [label, value] of [["舒展", "comfortable"], ["紧凑", "compact"]]) {
      await change(label);
      await page.reload();
      await expect(input).toBeEnabled();
      await expect(html).toHaveAttribute("data-density", value);
      await input.fill(label + "发送成功");
      await page.getByRole("button", { name: "发送", exact: true }).click();
      await expect(scroll).toContainText(label + "发送成功");
      await expect.poll(() => store.listMessages().at(-1)?.body).toBe(label + "发送成功");
    }
  });
});

test("new member replies reach an older reading window without stealing its position or the draft", async ({ page }) => {
  const actors = [{ id: "review", name: "明鉴" }, { id: "edit", name: "知行" }];
  await withWorkspace(page, store => {
    for (const actor of actors) store.addRole({ ...actor, kind: "review", backend: "none", agentConfig: "none" });
    store.db.exec("BEGIN");
    const insert = store.db.prepare(
      "INSERT INTO messages(id,conversation_id,author,body,audience,created_at) VALUES (?, 'default','owner',?,'',?)");
    for (let i = 0; i < 161; i++) insert.run("line-" + i, "第" + i + "节 " +
      (i === 17 ? "琥珀色批注" : "正文"), new Date(1_760_000_000_000 + i).toISOString());
    store.db.exec("COMMIT");
  }, async store => {
    const draft = page.getByTestId("message-body");
    await draft.fill("保留这条草稿");
    const find = page.getByRole("searchbox", { name: "消息关键词" });
    await page.keyboard.press("Control+f");
    await find.fill("琥珀色批注");
    const old = page.locator('[data-entry-id="msg:line-17"]');
    const position = () => old.evaluate(el => el.getBoundingClientRect().top -
      el.closest(".messages")!.getBoundingClientRect().top);
    const current = page.locator('.question-list [aria-current="location"]');
    await expect(old).toBeInViewport();
    await expect(current).toContainText("第17节");
    await find.press("Escape");
    await expect(find).toHaveCount(0);
    await expect(current).toContainText("第17节");
    const start = await position();
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
    const badge = page.locator(".incoming-reply");
    await expect(badge).toHaveCount(0);
    const first = store.sendMessage({ author: "明鉴", roleId: "review", body: "批注的审核反馈" });
    await refresh();
    await expect(badge).toContainText("明鉴");
    await expect(badge).toContainText("1 条新回复");
    store.sendMessage({ author: "知行", roleId: "edit", body: "后续实现步骤" });
    await refresh();
    await expect(badge).toContainText("明鉴等");
    await expect(badge).toContainText("2 条新回复");
    await refresh();
    await expect.poll(position).toBeCloseTo(start, 0);
    await expect(current).toContainText("第17节");
    await page.route("**/api/conversations/default/messages?*", async route => {
      if (new URL(route.request().url()).searchParams.get("around") === first.id) {
        await route.fulfill({ status: 503, json: {} });
      } else await route.continue();
    });
    await badge.click();
    await expect(badge).toContainText("重试定位");
    await expect.poll(position).toBeCloseTo(start, 0);
    await page.unroute("**/api/conversations/default/messages?*");
    await badge.click();
    await expect(page.locator('[data-entry-id="msg:' + first.id + '"]')).toBeFocused();
    await expect(page.getByText("批注的审核反馈", { exact: true })).toBeInViewport();
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect.poll(position).toBeCloseTo(start, 0);
    await expect(current).toContainText("第17节");
    await expect(draft).toHaveValue("保留这条草稿");
    await expect(badge).toHaveCount(0);
    await expect(page.locator(".new-msg-pill")).toContainText("回到最新");
    await draft.press("Enter");
    await expect(page.locator(".messages")).toContainText("保留这条草稿");
    await expect(badge).toHaveCount(0);
  });
});

test("Ctrl+F keeps the question for a matched reply through Escape and a second jump", async ({ page }) => {
  await withWorkspace(page, store => {
    store.addRole({ id: "review", name: "明鉴", kind: "review", backend: "none", agentConfig: "none" });
    for (let i = 0; i < 25; i++) {
      store.sendMessage({ author: "owner", body: "第" + i + "个问题" });
      if (i === 5) store.sendMessage({ author: "明鉴", roleId: "review", body: "查找我这条评语" });
    }
  }, async store => {
    const stream = page.locator(".messages.stream-scroll");
    const offset = () => stream.evaluate(el => el.scrollTop);
    await stream.evaluate(el => { el.scrollTop = 1050; });
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    await page.keyboard.press("Control+f");
    const find = page.getByRole("searchbox", { name: "消息关键词" });
    await find.fill("查找我这条评语");
    await expect(stream.locator(".at-found")).toBeInViewport();
    const current = page.locator('.question-list [aria-current="location"]');
    await expect(current).toContainText("第5个问题");
    await find.press("Escape");
    await expect(current).toContainText("第5个问题");
    await page.setViewportSize({ width: 390, height: 768 });
    await expect(current).toHaveCount(0);
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect(current).toContainText("第5个问题");
    store.sendMessage({ author: "明鉴", roleId: "review", body: "下一条评语" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.locator(".incoming-reply").click();
    await expect(stream.getByText("下一条评语", { exact: true })).toBeInViewport();
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect.poll(offset).toBe(1050);
    await expect(page.locator(".new-msg-pill")).toContainText("回到最新");
  });
});

test("reply notices exclude progress and track individual answers read through another jump", async ({ page }) => {
  await withWorkspace(page, store => {
    store.addRole({ id: "edit", name: "知行", kind: "implementation", backend: "none", agentConfig: "none" });
    store.addRole({ id: "review", name: "明鉴", kind: "review", backend: "none", agentConfig: "none" });
    for (let i = 0; i < 15; i++) store.sendMessage({ author: "owner", body: "阅读章节 " + i });
  }, async store => {
    const stream = page.locator(".messages.stream-scroll");
    const badge = page.locator(".incoming-reply");
    await stream.evaluate(el => { el.scrollTop = 300; });
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    const pending = new Set<string>();
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const state = await response.json();
      for (const message of state.messages) if (pending.has(message.id)) message.progress = true;
      await route.fulfill({ response, json: state });
    });
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
    const progress = store.sendMessage({ author: "知行", roleId: "edit", body: "正在检查" });
    pending.add(progress.id);
    const final = store.sendMessage({ author: "知行", roleId: "edit", body: "十段检查结果。".repeat(330) });
    pending.add(final.id);
    await refresh();
    const answer = page.locator('[data-entry-id="msg:' + final.id + '"]');
    await expect(answer).toBeAttached();
    await expect(badge).toHaveCount(0);
    pending.delete(final.id);
    await refresh();
    await expect(badge).toContainText("1 条新回复");
    const review = store.sendMessage({ author: "明鉴", roleId: "review", body: "复核完毕" });
    for (let i = 0; i < 9; i++) store.sendMessage({ author: "owner", body: "后续问题 " + i });
    await refresh();
    await expect(badge).toContainText("2 条新回复");
    await expect(badge).toContainText("知行等");
    await answer.evaluate(row => row.scrollIntoView({ block: "start" }));
    await expect(answer).toBeInViewport();
    await expect(badge).toContainText("2 条新回复");
    await answer.evaluate(row => row.scrollIntoView({ block: "end" }));
    await expect(badge).toContainText("1 条新回复");
    await expect(badge).toContainText("明鉴");
    await badge.click();
    await expect(page.locator('[data-entry-id="msg:' + review.id + '"]')).toBeFocused();
    await expect(badge).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("a burst beyond the last page avoids a false count and keeps its jump through a refresh", async ({ page }) => {
  await withWorkspace(page, store => {
    store.addRole({ id: "edit", name: "知行", kind: "implementation", backend: "none", agentConfig: "none" });
    for (let i = 0; i < 90; i++) store.sendMessage({ author: "owner", body: "原文 " + i });
  }, async store => {
    const badge = page.locator(".incoming-reply");
    await page.keyboard.press("Control+f");
    const find = page.getByRole("searchbox", { name: "消息关键词" });
    await find.fill("原文 11");
    const old = page.locator(".messages .at-found");
    await expect(old).toBeInViewport();
    await find.press("Escape");
    await expect(badge).toHaveCount(0);
    const post = (i: number) => store.sendMessage({ author: "知行", roleId: "edit", body: "离线期间收到的回复 " + i });
    const replies = Array.from({ length: 55 }, (_, i) => post(i));
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
    await refresh();
    await expect(badge).toContainText("有新回复");
    await expect(badge).not.toContainText(/\d+ 条|知行/);
    await expect(badge).toHaveAttribute("title", /仅检查最近一页/);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let target: string | null = null;
    await page.route("**/api/conversations/default/messages?*", async route => {
      const around = new URL(route.request().url()).searchParams.get("around");
      if (around) { target = around; await blocked; }
      await route.continue();
    });
    try {
      await badge.click();
      await expect.poll(() => target).toBe(replies[5].id);
      post(55);
      const refreshed = page.waitForResponse(response => response.url().includes("/api/state?"));
      await refresh();
      await refreshed;
      await expect(badge).toBeDisabled();
    } finally { release(); }
    await expect(page.locator('[data-entry-id="msg:' + replies[5].id + '"]')).toBeFocused();
    await expect(badge).toBeEnabled();
    await expect(badge).toContainText("有新回复");
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("member identity colors survive collisions, renaming and both reading themes", async ({ page }) => {
  // writer and reader share the same hash, as do impl and implementation.
  const ids = ["review", "impl", "implementation", "designer", "writer", "reader"];
  await withWorkspace(page, store => {
    store.sendMessage({ author: "owner", body: "检查这段笔记" });
    store.sendMessage({ author: "system", body: "系统提示" });
    for (const id of ids) {
      store.addRole({ id, name: id, kind: "discussion", backend: "none", agentConfig: "none" });
      const body = id === "impl" ? "## 总览\n\n**重点**\n\n### 目录\n\n" + "正文".repeat(160) + "\n\n### 结语" : "来自 " + id;
      store.sendMessage({ roleId: id, author: id, body });
    }
  }, async () => {
    const stream = page.locator(".messages.stream-scroll");
    const rows = stream.locator(".msg-agent-row");
    await expect(rows).toHaveCount(ids.length);
    await expect(stream.locator(":is(.msg-user-meta, .msg-system-wrap) .role-identity")).toHaveCount(0);
    const identities = () => rows.evaluateAll(nodes => Object.fromEntries(nodes.map(row => [
      row.querySelector(".msg-agent-name")!.textContent!.replace(/^新名-/, ""), row.getAttribute("data-role-tone"),
    ])));
    const before = await identities();
    expect(new Set(Object.values(before)).size).toBe(ids.length);
    for (const theme of ["dark", "light"]) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      const samples = await rows.evaluateAll(nodes => {
        const luminance = (rgb: string) => rgb.match(/\d+/g)!.slice(0, 3).reduce((sum, channel, i) => {
          const v = Number(channel) / 255;
          return sum + [0.2126, 0.7152, 0.0722][i] * (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
        }, 0);
        return nodes.map(row => {
          const name = row.querySelector(".msg-agent-name")!;
          const color = getComputedStyle(name).color;
          let paper = name;
          while (paper.parentElement && getComputedStyle(paper).backgroundColor === "rgba(0, 0, 0, 0)") paper = paper.parentElement;
          const ink = luminance(color), bg = luminance(getComputedStyle(paper).backgroundColor);
          return { color, body: getComputedStyle(row.querySelector(".msg-agent-body")!).color,
            ratio: (Math.max(ink, bg) + .05) / (Math.min(ink, bg) + .05) };
        });
      });
      expect(new Set(samples.map(s => s.color)).size).toBe(ids.length);
      expect(new Set(samples.map(s => s.body)).size).toBe(1);
      expect(Math.min(...samples.map(s => s.ratio))).toBeGreaterThanOrEqual(5);
    }
    const sizes = await stream.locator(".md-reading:has(.timeline-outline)").evaluate(el =>
      ["h2", "h3", "p strong"].map(tag => parseFloat(getComputedStyle(el.querySelector(tag)!).fontSize)));
    expect(sizes[0]).toBeGreaterThan(sizes[1]);
    expect(sizes[1]).toBeGreaterThan(sizes[2]);
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const state = await response.json();
      for (const role of state.roles.reverse()) role.name = "新名-" + role.name;
      await route.fulfill({ response, json: state });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(stream.locator(".msg-agent-name").filter({ hasText: "新名-" })).toHaveCount(ids.length);
    expect(await identities()).toEqual(before);
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("long replies keep the visible paragraph or list item across reflow, return and conversation changes", async ({ page }) => {
  await withWorkspace(page, store => {
    store.renameConversation("default", "深度阅读");
    const other = store.createConversation({ title: "临时讨论" });
    store.sendMessage({ conversationId: other.id, author: "owner", body: "另一处的讨论" });
    store.addRole({ id: "review", name: "明鉴", kind: "review", agentConfig: "none", backend: "none" });
    const section = "河岸的草木随季节变色，水位下降时能看见旧时的石阶。".repeat(6);
    const body = [
      "## 山间的早晨",
      ...Array.from({ length: 16 }, (_, i) => "段落 " + i + " · " + section),
      "## 河畔漫步",
      Array.from({ length: 24 }, (_, i) => "- 路标 " + i + " · " + section).join("\n"),
      "## 暮色归途",
      "末尾的检索目标",
    ].join("\n\n");
    store.sendMessage({ conversationId: "default", author: "明鉴", roleId: "review", body });
  }, async () => {
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("深度阅读", { exact: true }).click();
    const stream = page.locator(".messages.stream-scroll");
    const paragraph = stream.locator(".md-reading > p").filter({ hasText: "段落 13 ·" });
    const item = stream.locator(".md-reading > ul > li").filter({ hasText: "路标 14 ·" });
    const offset = (target: typeof paragraph) => target.evaluate(el =>
      el.getBoundingClientRect().top - el.closest(".messages")!.getBoundingClientRect().top);
    const read = async (target: typeof paragraph, y = -8) => {
      await target.evaluate((el, desired) => new Promise<void>(resolve => {
        const viewport = el.closest(".messages")!;
        // The jump button can already be visible. Let reflow finish, then
        // commit this new scroll anchor before the next viewport change.
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          const before = viewport.scrollTop;
          const done = () => {
            viewport.removeEventListener("scroll", done);
            resolve();
          };
          viewport.addEventListener("scroll", done);
          viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - desired;
          if (viewport.scrollTop === before) done();
        });
        observer.observe(viewport);
      }), y);
      await expect(page.locator(".new-msg-pill")).toBeVisible();
      await expect.poll(async () => Math.abs(await offset(target) - y)).toBeLessThan(2);
    };
    const stillReading = async (target: typeof paragraph, y = -8) => {
      await expect.poll(async () => Math.abs(await offset(target) - y)).toBeLessThan(2);
      await expect(target).toBeInViewport();
    };
    await page.setViewportSize({ width: 1460, height: 780 });
    await read(paragraph, 18);
    for (const width of [750, 590, 390]) {
      await page.setViewportSize({ width, height: 780 });
      await stillReading(paragraph, 18);
    }
    await read(item);
    await page.setViewportSize({ width: 1330, height: 780 });
    await stillReading(item);
    await page.getByRole("button", { name: "隐藏右侧栏" }).click();
    await stillReading(item);
    await page.keyboard.press("Control+f");
    const search = page.getByRole("searchbox", { name: "消息关键词" });
    await expect(search).toBeVisible();
    await search.fill("末尾的检索目标");
    await expect(stream.getByText("末尾的检索目标", { exact: true })).toBeInViewport();
    await search.press("Escape");
    await page.setViewportSize({ width: 720, height: 740 });
    await page.getByRole("button", { name: "返回原处" }).click();
    await stillReading(item);
    await expect(stream.locator(".proof-entry:focus")).toHaveCount(1);
    await page.setViewportSize({ width: 1366, height: 780 });
    await stillReading(item);
    await nav.getByText("临时讨论", { exact: true }).click();
    await expect(stream).toContainText("另一处的讨论");
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.getByRole("tab", { name: "外观", exact: true }).click();
    await page.getByRole("group", { name: "界面密度" }).getByRole("button", { name: "舒展" }).click();
    await page.keyboard.press("Escape");
    await nav.getByText("深度阅读", { exact: true }).click();
    await stillReading(item);
  });
});

test("chapter picker follows the current long reply, jumps by keyboard and returns to the same paragraph", async ({ page }, info) => {
  await withWorkspace(page, store => {
    store.renameConversation("default", "山间札记");
    const other = store.createConversation({ title: "旁注" });
    store.sendMessage({ conversationId: other.id, author: "owner", body: "无章节的普通对话" });
    store.addRole({ id: "review", name: "明鉴", kind: "review", agentConfig: "none", backend: "none" });
    const body = Array.from({ length: 20 }, (_, i) =>
      "## 第" + (i + 1) + "节 · 核对不同章节的阅读进度与返回位置\n\n" +
      "这条旧路通向山谷上方的一处湖泊。".repeat(5) + "\n\n原处 " + (i + 1) + " · " +
      "雨后的碎石路穿过一片枫林。".repeat(7)).join("\n\n");
    store.sendMessage({ conversationId: "default", author: "明鉴", roleId: "review", body });
    for (let i = 0; i < 10; i++) store.sendMessage({ conversationId: "default", author: "owner", body: "尾声 " + i });
  }, async () => {
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("山间札记", { exact: true }).click();
    const stream = page.locator(".messages.stream-scroll");
    const trigger = page.getByRole("button", { name: /跳转回复章节/ });
    const menu = page.getByRole("menu", { name: "回复章节" });
    const here = stream.locator(".md-reading > p").filter({ hasText: "原处 13 ·" });
    const offset = () => here.evaluate(el => el.getBoundingClientRect().top - el.closest(".messages")!.getBoundingClientRect().top);
    await stream.evaluate(el => { el.scrollTop = 0; });
    await expect(stream.locator(".timeline-outline")).toBeInViewport();
    await expect(trigger).toHaveCount(0);
    await here.evaluate(el => {
      const viewport = el.closest(".messages")!;
      viewport.scrollTop += el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 18;
    });
    await expect(trigger).toHaveAccessibleName(/第13节/);
    const before = await offset();
    await trigger.press("Enter");
    const current = menu.locator('[aria-current="location"]');
    await expect(current).toBeFocused();
    await expect(current).toContainText("第13节");
    await page.screenshot({ path: info.outputPath("reply-chapters.png") });
    // Close and reopen within a single task. Chromium coalesces the pending
    // toggle events, so React may never observe the intermediate closed state.
    const reopened = await trigger.evaluate(async (button: HTMLButtonElement) => {
      const panel = button.popoverTargetElement as HTMLElement;
      const toggled = new Promise<void>(done => panel.addEventListener("toggle", () => done(), { once: true }));
      panel.hidePopover();
      document.querySelector<HTMLElement>('[data-testid="message-body"]')!.focus();
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      await toggled;
      return panel.matches(":popover-open");
    });
    expect(reopened).toBe(true);
    await expect(current).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(menu).toBeHidden();
    await trigger.click();
    await expect(menu).toBeVisible();
    await page.getByTestId("message-body").click();
    await expect(menu).toBeHidden();
    await trigger.press("ArrowDown");
    await expect(current).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const heading = stream.getByRole("heading", { name: /第14节/ });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    await expect(trigger).toHaveAccessibleName(/第14节/);
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect.poll(offset).toBeCloseTo(before, 0);
    await expect(trigger).toHaveAccessibleName(/第13节/);
    await page.setViewportSize({ width: 390, height: 780 });
    await expect(trigger).toBeVisible();
    await expect(trigger.locator("span")).toBeHidden();
    await trigger.click();
    await expect(current).toBeInViewport();
    await page.screenshot({ path: info.outputPath("reply-chapters-narrow.png") });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 320, height: 620 });
    await expect(page.locator(".masthead-title")).toBeInViewport();
    await expect(page.locator(".new-msg-pill")).toBeInViewport();
    expect(await page.locator(".proofing-masthead").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1366, height: 780 });
    await trigger.click();
    await expect(menu).toBeVisible();
    await nav.getByText("旁注", { exact: true }).click();
    await expect(stream).toContainText("无章节的普通对话");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toHaveCount(0);
  });
});

test("chapter picker works while following the last reply and closes across replies and resizing", async ({ page }) => {
  await withWorkspace(page, store => {
    store.addRole({ id: "review", name: "明鉴", kind: "review", agentConfig: "none", backend: "none" });
    for (const part of ["上册", "下册"]) {
      const body = Array.from({ length: 12 }, (_, i) =>
        "## " + part + "第" + (i + 1) + "节\n\n" + "海边的木屋里有一张手绘的航海图。".repeat(i >= 10 ? 1 : 13)).join("\n\n");
      store.sendMessage({ author: "明鉴", roleId: "review", body });
    }
  }, async store => {
    const stream = page.locator(".messages.stream-scroll");
    const trigger = page.getByRole("button", { name: /跳转回复章节/ });
    const menu = page.getByRole("menu", { name: "回复章节" });
    const gap = () => stream.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect.poll(gap).toBeLessThan(2);
    await expect(trigger).toHaveAccessibleName(/下册/);
    // The popover is visible before its asynchronous toggle event. Reproduce
    // a resize in that gap, then exercise a real viewport change below.
    const opened = await trigger.evaluate((button: HTMLButtonElement) => {
      button.click();
      const visible = button.popoverTargetElement?.matches(":popover-open");
      window.dispatchEvent(new Event("resize"));
      return visible;
    });
    expect(opened).toBe(true);
    await expect(menu).toBeHidden();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    // Both short final sections fit at the bottom. Choosing either of them
    // changes the active chapter without causing a scroll event.
    await expect(trigger).not.toHaveAccessibleName(/下册第1[12]节/);
    for (const chapter of ["下册第12节", "下册第11节"]) {
      await trigger.click();
      await menu.getByRole("menuitem", { name: chapter, exact: true }).click();
      await expect(trigger).toHaveAccessibleName("跳转回复章节，当前为" + chapter);
      await expect.poll(gap).toBeLessThan(2);
      await trigger.click();
      const selected = menu.getByRole("menuitem", { name: chapter, exact: true });
      await expect(selected).toHaveAttribute("aria-current", "location");
      await expect(selected).toBeFocused();
      await page.keyboard.press("Escape");
    }
    await stream.evaluate(el => { el.scrollTop -= 48; });
    await expect(trigger).not.toHaveAccessibleName(/下册第1[12]节/);
    await page.locator(".new-msg-pill").click();
    await expect.poll(gap).toBeLessThan(2);
    await expect(trigger).not.toHaveAccessibleName(/下册第1[12]节/);
    await trigger.click();
    await expect(menu).toBeVisible();
    await page.setViewportSize({ width: 390, height: 720 });
    await expect(menu).toBeHidden();
    await expect.poll(gap).toBeLessThan(2);
    await expect(page.locator(".reading-return")).toHaveCount(0);
    await trigger.click();
    await menu.getByRole("menuitem", { name: "下册第3节", exact: true }).click();
    await expect(stream.getByRole("heading", { name: "下册第3节", exact: true })).toBeFocused();
    await expect(page.locator(".reading-return")).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName(/下册第3节/);
    await trigger.click();
    await menu.getByRole("menuitem", { name: "下册第12节", exact: true }).click();
    await expect(trigger).toHaveAccessibleName(/下册第12节/);
    await page.getByRole("button", { name: "返回原处" }).click();
    await expect(trigger).toHaveAccessibleName(/下册第3节/);
    await trigger.click();
    await expect(menu).toBeVisible();
    await stream.getByRole("heading", { name: "上册第5节", exact: true })
      .evaluate(el => el.scrollIntoView({ block: "start" }));
    await expect(trigger).toHaveAccessibleName(/上册第5节/);
    await expect(menu).toBeHidden();
    await trigger.click();
    await expect(menu.getByRole("menuitem", { name: /下册/ })).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: /上册/ })).toHaveCount(12);
    await page.keyboard.press("Escape");
    await page.locator(".new-msg-pill").click();
    await expect.poll(gap).toBeLessThan(2);
    store.sendMessage({ author: "明鉴", roleId: "review", body: "阅读结束" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(stream.getByText("阅读结束", { exact: true })).toBeInViewport();
    await expect.poll(gap).toBeLessThan(2);
    await expect(page.locator(".new-msg-pill, .reading-return")).toHaveCount(0);
  });
});

test("long code remembers manual folding, wrapping and scroll per block, independently of search", async ({ page }) => {
  const code = (tag: string) => ["~~~js", ...Array.from({ length: 100 }, (_, i) =>
    "const row" + i + " = '" + (i === 84 ? tag : "x".repeat(190)) + "';"), "~~~"].join("\n");
  await withWorkspace(page, store => {
    store.renameConversation("default", "代码甲");
    const other = store.createConversation({ title: "代码乙" });
    store.addRole({ id: "reader", name: "读者", kind: "implementation", agentConfig: "none", backend: "none" });
    for (const [conversationId, label] of [["default", "甲"], [other.id, "乙"]]) {
      store.sendMessage({ conversationId, author: "读者", roleId: "reader",
        body: label + "的示例\n\n" + code("手动定位") + "\n\n" + code("查找第八十五行") });
    }
  }, async () => {
    const nav = page.getByLabel("对话列表", { exact: true });
    const stream = page.locator(".messages .stream-inner:not(.switching)");
    const open = async (label: string) => {
      await nav.getByText("代码" + label, { exact: true }).click();
      await expect(stream).toContainText(label + "的示例");
    };
    const block = stream.locator(".message-code");
    const button = (index: number) => block.nth(index).locator("button[aria-expanded]");
    const wrap = block.first().getByRole("button", { name: "自动换行" });
    const pre = block.first().locator("pre");
    await open("甲");
    await button(0).click();
    await wrap.click();
    const position = await pre.evaluate(el => {
      el.scrollTop = 1450;
      el.scrollLeft = 125;
      return [el.scrollTop, el.scrollLeft];
    });
    expect(position[0]).toBeGreaterThan(1000);
    expect(position[1]).toBe(125);
    await open("乙");
    await expect(button(0)).toHaveAttribute("aria-expanded", "false");
    await expect(wrap).toHaveAttribute("aria-pressed", "true");
    await open("甲");
    await expect(button(0)).toHaveAttribute("aria-expanded", "true");
    await expect(wrap).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => pre.evaluate(el => [el.scrollTop, el.scrollLeft])).toEqual(position);
    await expect(button(1)).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Control+f");
    const search = page.getByRole("searchbox", { name: "消息关键词" });
    await search.fill("查找第八十五行");
    await expect(button(1)).toHaveAttribute("aria-expanded", "true");
    await search.press("Escape");
    await expect(button(1)).toHaveAttribute("aria-expanded", "false");
    await expect(button(0)).toHaveAttribute("aria-expanded", "true");
    // Searching inside an already expanded fence moves the inner scroller
    // temporarily. Escape should return to the position the reader chose.
    await page.keyboard.press("Control+f");
    await search.fill("手动定位");
    await expect.poll(() => pre.evaluate(el => [el.scrollTop, el.scrollLeft])).not.toEqual(position);
    await search.press("Escape");
    await expect.poll(() => pre.evaluate(el => [el.scrollTop, el.scrollLeft])).toEqual(position);
    await button(0).click();
    await open("乙");
    await open("甲");
    await expect(button(0)).toHaveAttribute("aria-expanded", "false");
    await expect(button(1)).toHaveAttribute("aria-expanded", "false");
    await expect(wrap).toHaveAttribute("aria-pressed", "false");
    await page.reload();
    await open("甲");
    await expect(wrap).toHaveAttribute("aria-pressed", "true");
  });
});
