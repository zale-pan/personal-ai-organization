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
    const unread = page.getByRole("button", { name: /有新消息/ });
    await expect(unread).toBeVisible();
    await unread.click();
    await expect.poll(gap).toBeLessThan(2);
    await expect(unread).toHaveCount(0);

    await page.keyboard.press("Control+f");
    const search = page.getByRole("searchbox", { name: "消息关键词" });
    await search.fill("上册第12段");
    const found = scroll.locator(".at-found");
    await expect(found).toBeInViewport();
    await expect.poll(gap).toBeGreaterThan(500);
    const before = await offset();
    store.sendMessage({ conversationId: "default", author: "owner", body: "阅读期间更新" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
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
    await page.getByRole("button", { name: "中段" }).click();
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
