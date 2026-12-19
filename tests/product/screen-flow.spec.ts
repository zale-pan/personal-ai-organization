import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1432, height: 900 } });

async function withProject(page: Page, run: (store: WorkspaceStore) => Promise<void>) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "screen-"));
  writeFileSync(join(root, "sample.md"), "sample");
  const store = WorkspaceStore.initialize(root, "漫游手记", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "screen-fixture";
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
    host.store?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

// The server already created the chat. Hold its response so refreshes,
// shortcuts and later navigation can race it without sleeps.
async function withDelayedCreation(page: Page, run: (release: () => void, requests: unknown[]) => Promise<void>) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requests: unknown[] = [];
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(route.request().postDataJSON());
    const response = await route.fetch();
    await held;
    await route.fulfill({response});
  });
  try {
    await run(release, requests);
  } finally {
    release();
    await page.unrouteAll({behavior:"wait"});
  }
}

test("creating a chat locks the original draft through refresh, ignores extra shortcuts and focuses the new chat", async ({page}) => {
  await withProject(page, async store => {
    const input = page.getByTestId("message-body");
    const send = page.getByRole("button",{name:"发送",exact:true});
    const create = page.getByRole("button",{name:"新建",exact:true});
    await input.fill("留在原对话的草稿");
    await withDelayedCreation(page, async (release, requests) => {
      await create.click();
      await expect(input).toBeDisabled();
      await expect(send).toBeDisabled();
      await expect(create).toBeDisabled();
      await expect.poll(() => store.listConversations().length).toBe(2);
      const refresh = page.waitForResponse(r => r.url().includes("/api/state?"));
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await refresh;
      await expect(page.getByLabel("对话列表",{exact:true}).getByText("新对话",{exact:true})).toBeVisible();
      await expect(input).toBeDisabled();
      await page.keyboard.press("Control+n");
      await page.keyboard.press("Control+n");
      await page.keyboard.type("wrong draft");
      await page.keyboard.press("Enter");
      await expect(input).toHaveValue("留在原对话的草稿");
      expect(store.listMessages()).toHaveLength(0);
      release();
      await expect(page.getByRole("heading",{name:"新对话",exact:true})).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("");
      expect(requests).toEqual([expect.objectContaining({workspaceBinding:expect.objectContaining({projectId:store.projectId})})]);
      await input.fill("只发送到新对话");
      await send.click();
      await expect.poll(() => store.listMessages().length).toBe(1);
      const created = store.listConversations().find(c => c.id !== "default")!;
      expect(store.listMessages()[0]).toMatchObject({conversationId:created.id,body:"只发送到新对话"});
      await page.getByLabel("对话列表",{exact:true}).getByText("默认对话").click();
      await expect(input).toHaveValue("留在原对话的草稿");
      await expect(input).toBeEnabled();
    });
  });
});

test("a delayed new chat cannot override a later conversation choice or erase its input", async ({page}) => {
  await withProject(page, async store => {
    store.createConversation({title:"第二份笔记"});
    await page.reload();
    const nav = page.getByLabel("对话列表",{exact:true});
    await nav.getByText("默认对话").click();
    const input = page.getByTestId("message-body");
    await input.fill("旧稿");
    await withDelayedCreation(page, async (release, requests) => {
      const create = page.getByRole("button",{name:"新建",exact:true});
      await create.click();
      await expect.poll(() => requests.length).toBe(1);
      await nav.getByText("第二份笔记").click();
      await input.fill("后来选择的对话");
      release();
      await expect(create).toBeEnabled();
      await expect(page.getByRole("heading",{name:"第二份笔记",exact:true})).toBeVisible();
      await expect(input).toHaveValue("后来选择的对话");
      await expect(input).toBeEnabled();
      expect(store.listMessages()).toHaveLength(0);
    });
  });
});

test("a failed new chat preserves the current draft and can be retried with the shortcut", async ({page}) => {
  await withProject(page, async store => {
    const input = page.getByTestId("message-body");
    await input.fill("发起失败也保留");
    await page.route("**/api/conversations", route => route.fulfill({status:409,json:{error:"暂时无法新建"}}),{times:1});
    const create = page.getByRole("button",{name:"新建",exact:true});
    await create.click();
    await expect(page.getByRole("alert")).toContainText("暂时无法新建");
    await expect(input).toHaveValue("发起失败也保留");
    await expect(input).toBeEnabled();
    await expect(create).toBeEnabled();
    await page.keyboard.press("Control+n");
    await expect(page.getByRole("heading",{name:"新对话",exact:true})).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(page.getByText("暂时无法新建")).toHaveCount(0);
    expect(store.listConversations()).toHaveLength(2);
  });
});

test("a failed snapshot after creating a chat keeps input locked until reload and never duplicates the chat", async ({page}) => {
  await withProject(page, async store => {
    const input = page.getByTestId("message-body");
    await input.fill("保留旧稿");
    // A pending workspace update can trigger another GET between the error
    // and the click. Keep failing those reads until the user actually retries.
    await page.route("**/api/state?**", async route => {
      const target = new URL(route.request().url()).searchParams.get("conversationId");
      if (target && target !== "default" && !await page.locator("html").getAttribute("data-retry-requested")) {
        return route.fulfill({status:503,json:{error:"对话暂未加载"}});
      }
      await route.continue();
    });
    await page.getByRole("button",{name:"新建",exact:true}).click();
    await expect(page.getByText("对话暂未加载")).toBeVisible();
    await expect(input).toBeDisabled();
    await expect(page.getByRole("button",{name:"发送",exact:true})).toBeDisabled();
    await page.keyboard.press("Control+n");
    const retry = page.getByRole("button",{name:"重新加载",exact:true});
    await retry.evaluate(button => button.addEventListener("click", () => {
      document.documentElement.dataset.retryRequested = "true";
    }, {capture:true,once:true}));
    await retry.click();
    await expect(page.getByRole("heading",{name:"新对话",exact:true})).toBeVisible();
    await expect(input).toBeEnabled();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await page.getByLabel("对话列表",{exact:true}).getByText("默认对话").click();
    await expect(input).toHaveValue("保留旧稿");
    expect(store.listConversations()).toHaveLength(2);
    await page.unrouteAll({behavior:"wait"});
  });
});

test("a delayed new chat response from another project cannot replace the current draft", async ({page}) => {
  if (!process.env.PA_TEST_ROOT) throw new Error("Requires isolated test root");
  const other = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "creation-switch-"));
  try {
    await withProject(page, async store => {
      const input = page.getByTestId("message-body");
      const create = page.getByRole("button",{name:"新建",exact:true});
      await input.fill("原项目的草稿");
      await withDelayedCreation(page, async release => {
        await create.click();
        await expect.poll(() => store.listConversations().length).toBe(2);
        await page.locator(".toc-switcher-summary").click();
        await page.getByRole("button",{name:"输入路径",exact:true}).click();
        await page.getByLabel("switch-project-path").fill(other);
        await page.getByRole("button",{name:"打开目录",exact:true}).click();
        await expect(page.locator(".toc-switcher-summary")).toHaveAttribute("title", other);
        await expect(input).toHaveValue("");
        await input.fill("新项目的草稿");
        const settled = page.waitForResponse(r => r.url().endsWith("/api/conversations") && r.request().method() === "POST");
        release();
        await settled;
        await expect(create).toBeEnabled();
        await expect(input).toHaveValue("新项目的草稿");
        await expect(page.getByLabel("对话列表",{exact:true}).locator(".nav-conv-main")).toHaveCount(1);
      });
    });
  } finally {
    rmSync(other, {recursive:true, force:true, maxRetries:5, retryDelay:150});
  }
});

async function expectCentered(page: Page, empty = true) {
  await expect.poll(() => page.evaluate(checkEmpty => {
    const center = (selector: string) => {
      const rect = document.querySelector(selector)?.getBoundingClientRect();
      return rect && rect.width ? rect.left + rect.width / 2 : Infinity;
    };
    const target = center(".chat");
    const parts = [".proofing-pinned-inner", ".stream-inner", ".composer-editor"];
    if (checkEmpty) parts.push(".studio-hero", ".onboarding-title", ".onboarding-prompts");
    return Math.max(...parts.map(p => Math.abs(center(p) - target)));
  }, empty)).toBeLessThanOrEqual(1);
  await expect(page.getByRole("button", { name: "会话流转", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test("empty projects support attached and modal inspectors; header, messages and composer stay centered", async ({ page }) => {
  await withProject(page, async () => {
    const panel = page.getByRole("complementary", { name: "会话详情" });
    const open = page.getByRole("button", { name: "显示右侧栏" });
    const hide = page.getByRole("button", { name: "隐藏右侧栏" });
    const input = page.getByTestId("message-body");
    await expect(panel.getByRole("button", { name: "添加第一位 AI 成员" })).toBeVisible();
    await expect(page.locator(".studio-hero .btn-primary")).toHaveCount(1);
    await expect(page.locator(".at-count:visible")).toHaveCount(0);
    const starters = page.locator(".studio-scenario-card");
    await expect(starters).toHaveCount(4);
    const positions = await starters.evaluateAll(buttons => buttons.map(button => {
      const preview = button.querySelector(".studio-scenario-preview")!;
      return { left: button.getBoundingClientRect().left, top: button.getBoundingClientRect().top,
        lines: Math.round(preview.getBoundingClientRect().height / parseFloat(getComputedStyle(preview).lineHeight)) };
    }));
    expect(new Set(positions.map(p => p.left)).size).toBe(2);
    expect(new Set(positions.map(p => p.top)).size).toBe(2);
    expect(positions.every(p => p.lines === 1)).toBe(true);
    await expect(starters.first()).toHaveAccessibleDescription(/核心模块/);
    await page.getByRole("button", { name: "架构讨论", exact: true }).click();
    await expect(input).toHaveValue(/目录结构/);
    await page.getByRole("button", { name: "问题排查", exact: true }).press("Enter");
    await expect(input).toHaveValue(/目录结构.*\n.*定位异常/);
    await input.clear();
    await expectCentered(page);
    await hide.click();
    await expect(panel).toHaveCount(0);
    await expectCentered(page);
    await page.reload();
    await expect(open).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".composer [role=radio]")).toHaveCount(2);
    await expect(page.getByText("双人协作")).toHaveCount(0);
    await expect(page.locator(".composer").getByRole("button", { name: "更多操作" })).toHaveCount(0);
    await page.getByRole("radio", { name: "快速修改" }).click();
    await expect(page.getByLabel("快速修改预检")).toContainText("添加实施成员");
    await expect(page.locator(".direct-preview .at-warning")).toHaveCount(0);
    await input.fill("稍后继续补充");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    for (const width of [1230, 1024, 390, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 690 });
      await expectCentered(page);
      if (width === 320) {
        const last = page.locator(".studio-scenario-card").last();
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 0.99 });
      }
      await open.click();
      const drawer = page.getByRole("dialog", { name: "右侧栏" });
      await expect(drawer.getByRole("heading", { name: "团队成员" })).toBeInViewport();
      await expect(drawer.getByRole("button", { name: "流转到其他对话" })).toBeEnabled();
      if (width > 400) await page.keyboard.press("Escape");
      else await drawer.getByRole("button", { name: "关闭右侧栏" }).click();
      await expect(drawer).toHaveCount(0);
      await expect(open).toBeFocused();
      await expect(input).toHaveValue("稍后继续补充");
    }
    await open.click();
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect(panel).toHaveCount(0);
    await open.click();
    await expect(panel).toBeVisible();
    await expectCentered(page);
    await page.setViewportSize({ width: 960, height: 720 });
    await expect(panel).toHaveCount(0);
  });
});

test("handoff is always available, even without AI members or a first message", async ({ page }) => {
  await withProject(page, async store => {
    const handoff = page.getByRole("button", { name: "会话流转", exact: true });
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    const content = dialog.getByLabel("交接内容");
    const submit = dialog.getByRole("button", { name: "确认流转并切换" });
    await handoff.click();
    await expect(dialog).toContainText("可以手写交接内容");
    await expect(submit).toBeDisabled();
    await dialog.getByLabel("新对话标题").fill("接手绘图");
    await content.fill("先核对图片比例");
    await submit.click();
    await expect(page.getByRole("heading", { name: "接手绘图" })).toBeVisible();
    await expect(page.locator(".messages")).toContainText("先核对图片比例");
    const actions = page.locator(".message .msg-action-bar").first();
    await page.mouse.move(4, 4);
    await expect(actions).toHaveCSS("opacity", "0");
    await page.locator(".message").first().hover();
    await expect(actions).toHaveCSS("opacity", "1");
    await page.mouse.move(4, 4);
    await actions.getByRole("button", { name: "复制" }).focus();
    await page.keyboard.press("Tab");
    await expect(actions.getByRole("button", { name: "整理为方案" })).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "1");
    await expectCentered(page, false);
    await page.getByRole("button", { name: "隐藏右侧栏" }).click();
    await expectCentered(page, false);
    await handoff.click();
    await expect(content).toHaveValue(/先核对图片比例/);
    await dialog.getByText("发送到已有对话").click();
    await content.fill("已核对，继续下一步");
    await submit.click();
    await expect(page.locator(".messages")).toContainText("已核对，继续下一步");
    expect(store.listMessages().length).toBe(2);
  });
});

test.describe("touch message controls", () => {
  test.use({ hasTouch: true });
  test("message actions stay available without a hover gesture", async ({ page }) => {
    await withProject(page, async store => {
      store.sendMessage({ author: "owner", body: "请看一看" });
      await page.reload();
      await expect(page.locator(".message .msg-action-bar").first()).toHaveCSS("opacity", "1");
      await page.getByRole("button", { name: "流转", exact: true }).tap();
      await expect(page.getByRole("dialog", { name: "会话流转" })).toBeVisible();
    });
  });
});

test("handoff reads task messages beyond the current page and preserves each edited draft", async ({ page }) => {
  await withProject(page, async store => {
    const source = "核对旧方案中的图片";
    store.sendMessage({ author: "owner", body: source });
    await page.reload();
    await page.getByRole("button", { name: "整理为方案" }).click();
    await page.getByPlaceholder("项目内的相对文件路径").fill("sample.md");
    await page.getByPlaceholder("每行一个可检查的结果").fill("图文一致");
    await page.getByRole("button", { name: "保存方案" }).click();
    await expect(page.getByTestId("plan-card")).toBeVisible();
    for (let i = 0; i < 60; i++) store.sendMessage({ author: "owner", body: "普通消息 " + i });
    await page.reload();
    await expect(page.locator(".messages")).toContainText("普通消息 59");
    await page.getByRole("button", { name: "会话流转", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    const task = dialog.getByRole("combobox").first();
    const content = dialog.getByLabel("交接内容");
    await expect(content).toHaveValue(/普通消息 54[\s\S]*普通消息 59/);
    await content.fill("编辑过的交接草稿");
    await page.route("**/api/conversations/*/messages?*taskId=*", route => route.abort(), { times: 1 });
    await task.selectOption({ index: 1 });
    await expect(dialog.getByRole("alert")).toContainText("未能读取");
    await expect(dialog.getByRole("button", { name: "确认流转并切换" })).toBeDisabled();
    await dialog.getByRole("button", { name: "重试" }).click();
    await expect(content).toHaveValue(source);
    await content.fill("只交接图片");
    await task.selectOption("");
    await expect(content).toHaveValue("编辑过的交接草稿");
    await task.selectOption({ index: 1 });
    await expect(content).toHaveValue("只交接图片");
  });
});

test("handoff retries reuse the exact request after a lost response for new and existing targets", async ({ page }) => {
  await withProject(page, async store => {
    const handoff = page.getByRole("button", { name: "会话流转", exact: true });
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    const body = dialog.getByLabel("交接内容");
    const submit = dialog.getByRole("button", { name: "确认流转并切换" });
    const attempts: Array<{ requestId: string; content: string }> = [];
    await page.route("**/api/conversations/*/handoff", async route => {
      attempts.push(route.request().postDataJSON());
      if (attempts.length === 3) return route.abort(); // User edits this attempt before retrying.
      if (attempts.length === 1 || attempts.length === 4) {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        return route.abort("failed");
      }
      await route.continue();
    });
    await handoff.click();
    await dialog.getByLabel("新对话标题").fill("移动端交接");
    await body.fill("修正图文布局");
    await dialog.locator("form").evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(dialog.getByRole("alert")).toContainText("重试");
    await expect(submit).toBeEnabled();
    expect(attempts).toHaveLength(1);
    expect(store.listConversations()).toHaveLength(2);
    expect(store.listMessages()).toHaveLength(1);
    await body.fill(" 修正图文布局 ");
    await submit.click();
    await expect(page.getByRole("heading", { name: "移动端交接", exact: true })).toBeVisible();
    expect(attempts[0].requestId).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(store.listConversations()).toHaveLength(2);
    expect(store.listMessages()).toHaveLength(1);

    await handoff.click();
    await dialog.getByText("发送到已有对话").click();
    await body.fill("返回草稿");
    await submit.click();
    await expect(dialog.getByRole("alert")).toContainText("重试");
    await body.fill("返回定稿");
    await submit.click();
    await expect(submit).toBeEnabled();
    await expect(dialog.getByRole("alert")).toContainText("重试");
    expect(attempts[3].requestId).not.toBe(attempts[2].requestId);
    await submit.click();
    await expect(page.locator(".messages")).toContainText("返回定稿");
    expect(attempts[4]).toEqual(attempts[3]);
    expect(attempts).toHaveLength(5);
    expect(store.listConversations()).toHaveLength(2);
    expect(store.listMessages()).toHaveLength(2);
  });
});
