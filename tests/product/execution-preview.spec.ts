import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import type { State } from "../../apps/web/src/types.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1366, height: 768 } });

async function withWorkspace(page: Page, withModel: boolean, run: (
  store: WorkspaceStore, post: (data: object) => Promise<number>, other: string, state: State,
) => Promise<void>) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { waitForActiveDirectBuilds } = await import(moduleURL("packages/collaboration/direct-build.ts"));
  const base = mkdtempSync(join(resolve(PA_TEST_ROOT), "execution-"));
  const root = join(base, "project");
  const other = join(base, "other");
  mkdirSync(root);
  mkdirSync(other);
  writeFileSync(join(root, "input.txt"), "initial");
  const store = WorkspaceStore.initialize(root, "校对", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  if (withModel) {
    store.addRole({ id: "dev", name: "小林", kind: "implementation", backend: "deepseek-harness",
      model: "deepseek-v4-flash", provider: "deepseek-official", effort: "low" });
    store.addRole({ id: "rev", name: "小周", kind: "review", backend: "none", agentConfig: "none" });
    host.dshConfig = {
      executable: process.execPath,
      dshArgs: [resolve("tests/product/fixtures/dsh-runtime.ts"), "direct-files", join(base, "trace.jsonl")],
    };
  } else {
    store.renameConversation("default", "第一章");
    store.createConversation({ title: "下一章" });
  }
  const token = "execution-preview-fixture";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  const headers = { "x-pa-token": token, origin: server.url };
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await expect(page.getByTestId("message-body")).toBeEnabled();
    const state = await (await page.request.get(server.url + "/api/state", { headers })).json();
    await run(store, async data => (await page.request.post(server.url + "/api/messages", { headers, data })).status(),
      other, state);
  } finally {
    await waitForActiveDirectBuilds();
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    await host.dsh?.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

test("Atelier verifies the direct executor, blocks invalid selections and accounts for metadata before encoding", async ({ page }) => {
  await withWorkspace(page, true, async (store, post, _other, state) => {
    const field = page.getByTestId("message-body");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const preview = page.getByLabel("快速修改预检");
    for (const name of ["小林", "小周"]) {
      await page.getByRole("button", { name: "@ 提及" }).click();
      await page.getByRole("option", { name: new RegExp(name) }).click();
    }
    await expect(send).toBeEnabled();
    await page.getByRole("radio", { name: "快速修改" }).click();
    await expect(send).toBeDisabled();
    await expect(preview).toContainText("只能指定一位");
    await field.press("Enter");
    await page.getByRole("button", { name: "移除 小林" }).click();
    await expect(preview).toContainText("实施 · 小周");
    await expect(preview).toContainText("请先为成员选择模型服务");
    await expect(send).toBeDisabled();
    await preview.getByRole("button", { name: "成员设置" }).click();
    await expect(page.getByRole("tab", { name: "成员与模型" })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "移除 小周" }).click();
    await field.fill("修改 input.txt");
    await expect(preview).toContainText("实施 · 小林");
    await expect(preview).toContainText("隔离副本");
    await expect(preview).toContainText("下一条快速修改未经独立验收");
    await expect(send).toBeEnabled();
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(preview).toBeInViewport();
    await expect(field).toBeInViewport();
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "a.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(2_999_760),
    });
    await expect(send).toBeDisabled();
    await expect(page.locator(".composer-status-row")).toContainText("4 MB");
    const envelope = { mode: "build", author: "user", body: "修改 input.txt", workspaceBinding: state.workspaceBinding };
    expect(await post({ ...envelope, mentions: ["dev", "rev"] })).toBe(400);
    expect(await post({ ...envelope, directExecution: { roleId: "rev", configVersion: 1 } })).toBe(409);
    expect(await post({ ...envelope, directExecution: { roleId: "dev", configVersion: 999 } })).toBe(409);
    expect(store.listMessages()).toHaveLength(0);
  });
});

test("Atelier reuses the same quick change after concurrent submissions and a lost HTTP response", async ({ page }) => {
  test.setTimeout(45_000);
  await withWorkspace(page, true, async store => {
    const field = page.getByTestId("message-body");
    await page.getByRole("radio", { name: "快速修改" }).click();
    await field.fill("请修改 input.txt 并新增 new.txt");
    const dispatches: string[] = [];
    const sent: unknown[] = [];
    await page.route("**/api/messages", async route => {
      sent.push(route.request().postDataJSON());
      if (sent.length === 1) {
        const responses = await Promise.all([route.fetch(), route.fetch()]);
        for (const response of responses) dispatches.push((await response.json()).dispatch?.directBuildId);
        return route.abort("failed");
      }
      const response = await route.fetch();
      dispatches.push((await response.json()).dispatch?.directBuildId);
      return route.fulfill({ response });
    });
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByTestId("pending-message")).toHaveCount(0);
    await expect(page.getByTestId("direct-build-card").getByRole("button", { name: "审查改动" })).toBeVisible({ timeout: 20000 });
    expect(sent[0]).toMatchObject({ directExecution: { roleId: "dev", configVersion: 1 } });
    expect(sent[1]).toEqual(sent[0]);
    expect(dispatches).toHaveLength(3);
    expect(dispatches[0]).toBeTruthy();
    expect(new Set(dispatches).size).toBe(1);
    for (const table of ["direct_builds", "agent_requests"]) {
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM " + table).get()?.n).toBe(1);
    }
  });
});

test("Atelier moves keyboard focus immediately, reports retry delivery, and refuses a switch if saving fails", async ({ page }) => {
  await withWorkspace(page, false, async (store, _post, other) => {
    const field = page.getByTestId("message-body");
    const search = page.getByLabel("搜索对话或项目");
    for (const title of ["第一章", "下一章", "第一章"]) {
      await page.keyboard.press("Control+k");
      await search.fill(title);
      await search.press("Enter");
      await expect(field).toBeFocused();
      await expect(page.locator(".masthead-title")).toHaveText(title);
    }
    await page.route("**/api/messages", route => route.abort("failed"), { times: 1 });
    await field.fill("网络重试");
    await field.press("Enter");
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.locator(".error-text")).toContainText("暂未投递");
    expect(store.listMessages().filter(message => message.body === "网络重试")).toHaveLength(1);
    await page.keyboard.press("Control+n");
    await expect(field).toBeFocused();
    await expect(page.locator(".masthead-title")).toHaveText("新对话");
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("pa_composer_draft:")) throw new Error("模拟写入受阻");
        write.call(this, key, value);
      };
    });
    await field.fill("需保留的输入");
    await page.getByText("切换项目", { exact: true }).click();
    await page.getByRole("button", { name: "输入路径", exact: true }).click();
    const target = page.getByLabel("switch-project-path");
    await target.fill(other);
    await target.press("Enter");
    await expect(page.locator(".error-text")).toContainText("未切换项目");
    await expect(page.locator(".toc-project-title")).toContainText("校对");
    await expect(field).toHaveValue("需保留的输入");
  });
});


test("Atelier keeps a confirmed message visible while refresh is stalled or fails without offering retry", async ({ page }) => {
  await withWorkspace(page, false, async store => {
    const field = page.getByTestId("message-body");
    const text = "已经保存的一条消息";
    const pending = page.getByTestId("pending-message");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let posts = 0;
    let refreshes = 0;
    await page.route("**/api/messages", route => {
      posts++;
      return route.continue();
    });
    await page.route("**/api/state?*", async route => {
      if (!posts) return route.continue();
      refreshes++;
      await gate;
      await route.fulfill({ status: 503, json: { error: "稍后刷新记录" } });
    });
    const response = page.waitForResponse(r => r.url().endsWith("/api/messages") && r.status() === 201);
    await field.fill(text);
    await field.press("Enter");
    const { id } = await (await response).json();
    const confirmed = page.locator('[data-entry-id="msg:' + id + '"]');
    try {
      await expect.poll(() => refreshes).toBeGreaterThan(0);
      await expect(confirmed).toContainText(text);
      await expect(pending).toHaveCount(0);
      expect(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
      await field.fill("新的输入");
    } finally {
      release();
    }
    await expect(page.locator(".error-text")).toContainText("稍后刷新记录");
    await expect(confirmed).toHaveCount(1);
    await expect(pending).toHaveCount(0);
    await expect(field).toHaveValue("新的输入");
    expect(posts).toBe(1);
    expect(store.listMessages().filter(message => message.body === text)).toHaveLength(1);
  });
});

test("Atelier shows only one copy when an SSE snapshot arrives before the send acknowledgement", async ({ page }) => {
  await withWorkspace(page, false, async store => {
    store.addRole({ id: "guest", name: "旁观者", kind: "review", backend: "none", agentConfig: "none" });
    const body = "比发送响应先到的消息";
    const earlier = store.sendMessage({ author: "user", conversationId: "default", body, requestId: "fixture-not-a-ui-request" });
    await page.locator(".nav-conv-row").filter({ hasText: "第一章" }).click();
    await expect(page.locator(".masthead-title")).toHaveText("第一章");
    const field = page.getByTestId("message-body");
    const bubbles = page.locator(".msg-user-body").filter({ hasText: body });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const posts: { requestId: string }[] = [];
    await page.route("**/api/messages", async route => {
      posts.push(route.request().postDataJSON());
      if (posts.length !== 1) return route.continue();
      await route.fetch();
      await gate;
      await route.abort("failed");
    });
    const snapshot = page.waitForResponse(async response => response.url().includes("/api/state?") &&
      (await response.json()).messages?.some((item: { body: string; id: string }) => item.body === body && item.id !== earlier.id));
    await field.fill(body);
    await field.press("Enter");
    try {
      const owner = await (await snapshot).json() as State;
      const message = owner.messages?.find(m => m.body === body && m.id !== earlier.id);
      const requestId = posts[0].requestId;
      expect(message?.id).toBeTruthy();
      expect(owner.sendReceipts).toEqual({ [requestId]: message!.id });
      expect(JSON.stringify(owner.messages)).not.toContain(requestId);
      const headers = { "x-pa-token": "execution-preview-fixture", origin: new URL(page.url()).origin };
      const path = new URL("/api/state?messages=active&limit=50", page.url()).href;
      expect([401, 403]).toContain((await page.request.get(path)).status());
      const guest = await page.request.get(path + "&roleId=guest", { headers });
      expect(guest.ok()).toBeTruthy();
      expect(await guest.text()).not.toContain(requestId);
      const history = await page.request.get(new URL("/api/conversations/default/messages?limit=50", page.url()).href, { headers });
      expect(history.ok()).toBeTruthy();
      expect(await history.text()).not.toContain(requestId);
      await expect(page.getByTestId("pending-message")).toContainText("已保存，正在确认投递");
      // Two intentionally identical submissions must never be merged by body.
      await expect(bubbles).toHaveCount(2);
    } finally {
      release();
    }
    const retry = page.getByRole("button", { name: "重试", exact: true });
    await expect(retry).toBeVisible();
    await expect(page.getByTestId("pending-message")).toContainText("消息已保存，投递结果未确认");
    await expect(bubbles).toHaveCount(2);
    await retry.click();
    await expect(page.getByTestId("pending-message")).toHaveCount(0);
    await expect(bubbles).toHaveCount(2);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
    expect(store.listMessages().filter(message => message.body === body)).toHaveLength(2);
  });
});

test("Atelier locates a failed message after returning, copies only its body and retries once with the pinned payload", async ({ page }) => {
  await withWorkspace(page, false, async store => {
    await page.setViewportSize({ width: 1024, height: 705 });
    store.addRole({ id: "rev", name: "小周", kind: "review", backend: "none", agentConfig: "none" });
    for (let i = 0; i < 16; i++) store.sendMessage({ author: "owner", body: "历史记录 " + i });
    await page.reload();
    const field = page.getByTestId("message-body");
    const pending = page.getByTestId("pending-message");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const locate = button("未确认的消息");
    const body = "@小周 保留 **原始正文**，不要复制附件";
    const draft = "稍后再发的新草稿";
    await page.evaluate(() => {
      let copied = "";
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (text: string) => { copied = text; }, readText: async () => copied },
      });
    });
    const requests: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/messages", async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) return route.abort("failed");
      await gate;
      await route.continue();
    });
    await page.getByRole("radio", { name: "讨论" }).click();
    await button("@ 提及").click();
    await page.getByRole("option", { name: /小周/ }).click();
    await field.fill(body);
    await expect(button("移除 小周")).toBeVisible();
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "sample.txt", mimeType: "text/plain", buffer: Buffer.from("isolated sample"),
    });
    await field.press("Enter");
    await expect(pending).toContainText("sample.txt");
    await expect(button("复制正文")).toBeInViewport({ ratio: 1 });
    await expect(locate).toHaveCount(0);
    await field.fill(draft);
    await page.locator(".stream-scroll").evaluate(el => { el.scrollTop = 0; });
    await expect(locate).toBeVisible();
    for (const name of ["下一章", "第一章"]) {
      await page.locator(".nav-conv-row").filter({ hasText: name }).click();
      await expect(page.locator(".masthead-title")).toHaveText(name);
      if (name === "下一章") {
        await expect(locate).toHaveCount(0);
        await expect(pending).toHaveCount(0);
      }
    }
    await expect(field).toHaveValue(draft);
    await locate.click();
    await expect(button("复制正文")).toBeInViewport({ ratio: 1 });
    await expect(locate).toHaveCount(0);
    await button("复制正文").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(body);
    await expect(field).toHaveValue(draft);
    expect(requests).toHaveLength(1);
    try {
      await button("重试").evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); });
      await expect(pending).toContainText("发送中");
      await expect.poll(() => requests.length).toBe(2);
      await expect(button("移除")).toHaveCount(0);
    } finally {
      release();
    }
    await expect(pending).toHaveCount(0);
    await expect(field).toHaveValue(draft);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      body, mentions: ["rev"], attachments: [{ name: "sample.txt" }], requestId: expect.any(String),
    });
    expect(requests[1]).toEqual(requests[0]);
    expect(store.listMessages().filter(message => message.body === body)).toHaveLength(1);
  });
});

test("Atelier protects pending messages on leave without replacing the next draft or retry ID", async ({ page }) => {
  await withWorkspace(page, false, async (store, _post, other) => {
    const field = page.getByTestId("message-body");
    const pending = page.getByTestId("pending-message");
    const payloads: unknown[] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/messages", async route => {
      payloads.push(route.request().postDataJSON());
      if (payloads.length === 1) await hold;
      if (payloads.length !== 2) return route.abort("failed");
      return route.continue();
    });
    const beforeUnloadBlocked = () => page.evaluate(() =>
      !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    const switchProject = async (discard: boolean) => {
      const folder = page.getByLabel("switch-project-path");
      if (!await folder.isVisible()) {
        await page.getByText("切换项目", { exact: true }).click();
        await page.getByRole("button", { name: "输入路径", exact: true }).click();
      }
      await folder.fill(other);
      const dialog = page.waitForEvent("dialog");
      const submit = folder.press("Enter");
      const confirmation = await dialog;
      expect(confirmation.type()).toBe("confirm");
      expect(confirmation.message()).toContain("1 条消息未确认保存");
      if (discard) await confirmation.accept();
      else await confirmation.dismiss();
      await submit;
    };
    await field.fill("校对记录".repeat(300));
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "ab.txt", mimeType: "text/plain", buffer: Buffer.from("text for test"),
    });
    await field.press("Enter");
    await expect(pending).toBeVisible();
    await field.fill("独立的新草稿");
    try {
      expect(await beforeUnloadBlocked()).toBe(true);
      await switchProject(false);
    } finally {
      release();
    }
    const retry = page.getByRole("button", { name: "重试", exact: true });
    await expect(retry).toBeVisible();
    await expect(field).toHaveValue("独立的新草稿");
    await switchProject(false);
    await expect(pending).toContainText("ab.txt");
    expect(await beforeUnloadBlocked()).toBe(true);
    await retry.click();
    await expect(pending).toHaveCount(0);
    expect(payloads[0]).toEqual(payloads[1]);
    expect(store.listMessages()).toHaveLength(1);
    await expect(field).toHaveValue("独立的新草稿");
    expect(await beforeUnloadBlocked()).toBe(false);
    await field.press("Enter");
    await expect(retry).toBeVisible();
    await switchProject(true);
    await expect(page.locator(".toc-project-title")).toContainText("other");
    await expect(pending).toHaveCount(0);
    await expect(field).toHaveValue("");
  });
});
