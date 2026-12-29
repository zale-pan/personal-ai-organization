import { expect, test, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkspaceStore as Store } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

test("desktop navigation can be hidden without losing reading, search, or narrow drawer access", async ({ page }) => {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "sidebar-"));
  const store = WorkspaceStore.initialize(root, "装订室", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "navigation-fixture";
  store.renameConversation("default", "阅读笔记");
  for (let i = 0; i < 24; i++) store.sendMessage({ author: "owner", body: "正文第 " + i + " 段" });
  for (let i = 0; i < 42; i++) store.createConversation({ title: "校样 " + i });
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.setViewportSize({ width: 1320, height: 740 });
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const left = page.locator(".sidebar-fixed");
    const active = left.locator(".nav-conv-row.active");
    const search = left.getByRole("searchbox");
    await search.fill("阅读笔记");
    await search.press("Enter");
    await expect(active).toContainText("阅读笔记");
    await expect(active).toBeInViewport({ ratio: 1 });
    await expect(button("新建")).toBeInViewport({ ratio: 1 });
    const input = page.getByTestId("message-body");
    await input.fill("继续核对第十五段");
    const anchor = page.locator(".stream-scroll").getByText("正文第 14 段", { exact: true });
    await anchor.evaluate(el => el.scrollIntoView({ block: "center" }));
    await expect(page.locator(".new-msg-pill")).toBeVisible();
    await input.dispatchEvent("keydown", { key: "b", ctrlKey: true, isComposing: true });
    await expect(left).toBeVisible();
    await input.press("Control+b");
    await expect(left).toBeHidden();
    await expect(button("显示左侧栏")).toHaveAttribute("aria-pressed", "false");
    await expect(input).toBeFocused();
    await expect(anchor).toBeInViewport();
    await button("隐藏右侧栏").click();
    await expect(page.getByLabel("会话详情", { exact: true })).toBeHidden();
    await page.keyboard.press("Control+k");
    await expect(search).toBeFocused();
    await search.fill("阅读笔记");
    await search.press("Enter");
    await expect(active).toBeInViewport({ ratio: 1 });
    await button("隐藏左侧栏").click();
    await page.setViewportSize({ width: 390, height: 710 });
    await button("项目导航").click();
    const drawer = page.getByRole("dialog", { name: "项目与工作区导航" });
    await expect(drawer).toBeVisible();
    const more = button("更多操作 阅读笔记");
    await more.click();
    await drawer.locator(".nav-conv-row.active").getByRole("button", { name: "重命名" }).click();
    const editor = drawer.getByLabel("重命名对话标题");
    await expect(editor).toBeFocused();
    await editor.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(editor).toBeFocused();
    await editor.press("Escape");
    await expect(more).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(button("项目导航")).toBeFocused();
    await button("项目导航").click();
    await drawer.locator(".toc-switcher-summary").click();
    await button("输入路径").click();
    await expect(drawer.getByLabel("switch-project-path")).toBeFocused();
    await page.setViewportSize({ width: 1320, height: 740 });
    await expect(drawer).toBeHidden();
    await expect(button("显示左侧栏")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 710 });
    await expect(drawer).toBeHidden();
    await page.setViewportSize({ width: 1320, height: 740 });
    await button("显示左侧栏").click();
    await expect(input).toHaveValue("继续核对第十五段");
    await expect(left).toBeVisible();
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

async function withProject(page: Page, visit: (store: Store, url: string) => Promise<void>) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "project-navigation-"));
  const store = WorkspaceStore.initialize(root, "校订", [
    { id: "proof", name: "校订", kind: "implementation", backend: "none" },
  ]);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "project-navigation-fixture";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.setViewportSize({ width: 1320, height: 640 });
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await visit(store, server.url);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

test("background chat activity follows visible requests and becomes unread only after a new message", async ({ page }) => {
  await withProject(page, async (store, url) => {
    store.renameConversation("default", "正文");
    const appendix = store.createConversation({ title: "附录" }).id;
    let running = true;
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      const job = { taskId: "proofreading", roundId: "first", projectId: store.projectId };
      json.agentRequests.push({ ...job, id: "request", conversationId: "default", roleId: "proof",
        purpose: "planning", requestId: "chat-mention-req:fixture" });
      json.queue.push({ ...job, id: "reply", agentRequestId: "request", state: running ? "running" : "succeeded" });
      await route.fulfill({ response, json });
    });
    await page.goto(url);
    const row = (id: string) => page.locator(`[data-conversation-id="${id}"]`);
    const other = row(appendix);
    const source = row("default");
    await other.locator(".nav-conv-main").click();
    await expect(other).toHaveClass(/active/);
    await expect(source.locator(".at-nav-status.running")).toHaveAttribute("title", "正在回复");
    await expect(source.locator(".nav-unread-count")).toHaveCount(0);
    const composer = page.getByTestId("message-body");
    await composer.fill("这一页继续留着");
    const search = page.getByLabel("搜索对话或项目");
    await search.fill("正文");
    await search.dispatchEvent("compositionstart");
    await search.fill("zheng");
    await expect(source).toBeVisible();
    await expect(other).toBeHidden();
    await search.fill("正文");
    await search.dispatchEvent("compositionend");
    await search.press("Escape");
    running = false;
    store.sendMessage({ conversationId: "default", roleId: "proof", author: "校订", body: "核对完成。" });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(source.locator(".nav-unread-count")).toHaveText("1");
    await expect(source.locator(".at-nav-status")).toHaveCount(0);
    await expect(composer).toHaveValue("这一页继续留着");
    await source.locator(".nav-conv-main").click();
    await expect(page.locator(".stream-scroll")).toContainText("核对完成。");
    await expect(source.locator(".nav-unread-count")).toHaveCount(0);
    await other.locator(".nav-conv-main").click();
    await expect(composer).toHaveValue("这一页继续留着");
  });
});

test("task board loads on demand and a late import cannot replace the chat or its draft", async ({ page }) => {
  await withProject(page, async (_store, url) => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const requested: string[] = [];
    await page.route(/\/TaskBoard-[^/]+\.(js|css)$/, async route => {
      const kind = route.request().resourceType();
      requested.push(kind);
      if (kind === "script") await pending;
      await route.continue();
    });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const field = page.getByTestId("message-body");
    await page.goto(url);
    try {
      await field.fill("留在聊天中");
      expect(requested).toEqual([]);
      await button("项目任务").press("Enter");
      await expect(page.getByText("正在打开项目任务…")).toBeVisible();
      await expect.poll(() => requested).toEqual(expect.arrayContaining(["script", "stylesheet"]));
      await button("返回对话").press("Enter");
      await expect(field).toBeFocused();
    } finally {
      release();
      await page.unrouteAll({ behavior: "wait" });
    }
    await expect(field).toHaveValue("留在聊天中");
    await button("项目任务").click();
    const board = page.getByRole("region", { name: "项目任务", exact: true });
    await expect(board).toBeVisible();
    await expect(board).toHaveCSS("container-type", "inline-size");
    await page.keyboard.press("Control+f");
    await expect(board.getByRole("searchbox", { name: "筛选任务" })).toBeFocused();
    await board.getByRole("button", { name: "返回对话" }).press("Enter");
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("留在聊天中");
  });
});

test("task board loading failure keeps the conversation, draft and attachments usable", async ({ page }) => {
  await withProject(page, async (_store, url) => {
    await page.route(/\/TaskBoard-[^/]+\.js$/, route => route.abort());
    await page.goto(url);
    const field = page.getByTestId("message-body");
    await field.fill("不丢失附件");
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "书签.txt", mimeType: "text/plain", buffer: Buffer.from("附录"),
    });
    await page.getByRole("button", { name: "待我处理", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("待我处理加载失败");
    await page.getByRole("button", { name: "返回对话" }).click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("不丢失附件");
    await expect(page.getByRole("button", { name: "移除附件 书签.txt" })).toBeVisible();
  });
});

test("switching tasks preserves expanded previews, file matches and committed IME results", async ({ page }) => {
  await withProject(page, async (store, url) => {
    const long = store.createDraftTask("核对整本书的图片来源与所有章节的目录页码。".repeat(52));
    const short = store.createDraftTask("核对题记");
    const files = Array.from({ length: 25 }, (_, index) => ({
      path: "cover-" + index, status: "modified", additions: 0, deletions: 0,
      binary: index === 0, truncated: index === 1, unavailableReason: index === 2 ? "unavailable" : undefined,
    }));
    const updatedAt = new Date().toISOString();
    await page.clock.setFixedTime(new Date(updatedAt));
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.workSummary.unshift({ kind: "direct", id: "illustrations", taskId: "covers", group: "attention",
        title: "插图", conversations: ["default"], label: "待采纳", detail: "", updatedAt });
      json.directBuilds.push({ id: "illustrations", taskId: "covers", conversationId: "default",
        roleName: "校订", files, changedFilesCount: files.length, state: "ready", updatedAt, createdAt: updatedAt });
      await route.fulfill({ response, json });
    });
    await page.goto(url);
    const inspector = page.locator(".studio-inspector .at-files");
    await expect(inspector).toContainText("二进制");
    await expect(inspector).toContainText("预览不全");
    await expect(inspector).toContainText("差异不可用");
    await page.getByRole("button", { name: "项目任务", exact: true }).click();
    const updated = page.locator('[data-work-id="illustrations"] time');
    await expect(updated).toContainText("今天");
    const tomorrow = new Date(updatedAt);
    tomorrow.setDate(tomorrow.getDate() + 1);
    await page.clock.setFixedTime(tomorrow);
    await page.locator(`[data-work-id="${short.id}"] .at-title button`).click();
    await expect(updated).not.toContainText("今天");
    await page.locator('[data-work-id="illustrations"] .at-title button').click();
    const preview = page.getByRole("region", { name: "任务详情" });
    const filesPane = preview.locator(".at-paths");
    await expect(filesPane).toContainText("二进制");
    await expect(filesPane).toContainText("预览不全");
    await expect(filesPane).toContainText("差异不可用");
    const search = page.getByLabel("筛选任务");
    await search.fill("cover-24");
    await expect(filesPane.locator("[data-found]")).toBeInViewport();
    await search.fill("核对");
    const choose = (id: string) => page.locator(`[data-work-id="${id}"] .at-title button`);
    await choose(long.id).click();
    await preview.getByRole("button", { name: "展开全文" }).click();
    await preview.evaluate(node => { node.scrollTop = 175; });
    await expect.poll(() => preview.evaluate(node => node.scrollTop)).toBe(175);
    await choose(short.id).click();
    await expect(preview.getByRole("heading")).toHaveText("核对题记");
    await choose(long.id).click();
    await expect(preview.getByRole("button", { name: "收起全文" })).toBeVisible();
    await expect.poll(() => preview.evaluate(node => node.scrollTop)).toBe(175);
    await search.dispatchEvent("compositionstart");
    await search.fill("hedui");
    await search.press("Enter");
    await expect(page.locator("[data-work-id]")).toHaveCount(2);
    await expect(choose(long.id)).toHaveAttribute("aria-pressed", "true");
    await search.fill("题记");
    await search.dispatchEvent("compositionend");
    await expect(page.locator("[data-work-id]")).toHaveCount(1);
    await expect(choose(short.id)).toHaveAttribute("aria-pressed", "true");
  });
});

test("inbox approvals search only visible requests and require opening the exact pending action", async ({ page }) => {
  await withProject(page, async (store, url) => {
    store.sendMessage({ conversationId: "default", roleId: "proof", author: "校订", body: "请核对本次操作。" });
    const request = (id: string, kind: string, payload: object) => ({
      id, roleId: "proof", kind, state: "pending", payload, createdAt: new Date().toISOString(),
      attempt: 1, threadId: "internal-thread-" + id, turnId: "internal-turn-" + id, itemId: "internal-item-" + id,
    });
    const command = request("check", "command", { command: "npm run lint", cwd: "C:\\Users\\HiddenHome", secret: "private-field" });
    const files = request("edit", "file", { itemChanges: [
      { path: "docs/title.md", kind: "modify", diff: "private-diff" },
      { path: "src/附录/Proof.ts", kind: "add" },
      { path: "docs/old.md", kind: { type: "update", move_path: "docs/new.md" } },
      { path: "docs/unused.md", operation: "delete" },
    ] });
    const permission = request("network", "permissions", { permissions: { network: { enabled: true } } });
    const approvals = [
      command, files, permission,
      request("unclear", "file", { reason: "unverified.txt", grantRoot: "C:\\Users\\HiddenHome" }),
      request("conflict", "file", { changes: [{ path: "uncertain.md", kind: "add", operation: "delete" }] }),
      request("sensitive", "command", { command: "npm publish --token HIDDEN_VALUE" }),
      { ...request("done", "command", { command: "git status" }), state: "decided" },
      { ...request("stale", "command", { command: "git diff" }), state: "expired" },
    ];
    let readOnly = false;
    const decisions: unknown[] = [];
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.agentApprovals = approvals;
      if (readOnly) json.workspaceMode = "restored-read-only";
      await route.fulfill({ response, json });
    });
    await page.route("**/api/agent-approvals", route => route.fulfill({ json: approvals }));
    await page.route("**/api/agent-approvals/*/decision", async route => {
      const id = route.request().url().split("/").at(-2);
      const current = approvals.find(item => item.id === id)!;
      const { decision, threadId, turnId, attempt } = route.request().postDataJSON();
      decisions.push({ id, decision, threadId, turnId, attempt });
      current.state = "decided";
      await route.fulfill({ json: { ...current, decision } });
    });
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.goto(url);
    const chatColor = await page.locator(".msg-agent-name").filter({ hasText: "校订" })
      .evaluate(node => getComputedStyle(node).color);
    await page.getByRole("button", { name: "待我处理", exact: true }).click();
    const inbox = page.getByRole("region", { name: "待审批操作" });
    const rows = inbox.getByRole("listitem");
    const button = (name: string | RegExp) => inbox.getByRole("button", { name });
    const search = page.getByRole("searchbox", { name: "筛选任务" });
    const filters = page.getByRole("group", { name: "按下一步筛选" });
    await expect(rows).toHaveCount(6);
    await expect(rows.first().locator(".role-identity")).toHaveCSS("color", chatColor);
    await expect(button("允许一次")).toHaveCount(0);
    await expect(inbox).not.toContainText(/internal-|private-|HiddenHome|unverified|HIDDEN_VALUE|git status|git diff/);
    await filters.getByRole("button", { name: "待审批" }).click();
    await search.fill("校订");
    await expect(rows).toHaveCount(6);
    await search.fill("文件变更");
    await expect(rows).toHaveCount(3);
    await button(/无法确认完整文件范围/).click();
    await expect(button("拒绝本次")).toBeVisible();
    await expect(button("拒绝并中止")).toBeVisible();
    await expect(button("允许一次")).toHaveCount(0);
    await expect(inbox).toContainText("核对原始请求");
    await button(/uncertain/).click();
    await expect(button("允许一次")).toHaveCount(0);
    await search.fill("docs\\new.md");
    await expect(rows).toHaveCount(1);
    await search.fill("src\\附录\\PROOF");
    await expect(rows).toHaveCount(1);
    await search.press("Enter");
    await expect(button(/文件变更/)).toBeFocused();
    await page.keyboard.press("Space");
    await expect(inbox.locator("code")).toHaveText([
      "修改 docs/title.md", "新增 src/附录/Proof.ts", "修改并移动 docs/old.md → docs/new.md", "删除 docs/unused.md",
    ]);
    await inbox.getByText("技术详情").press("Enter");
    await expect(inbox).toContainText("第 1 次尝试");
    await expect(inbox).not.toContainText(/internal-|private-/);
    await button("允许一次").press("Escape");
    await expect(button(/文件变更/)).toBeFocused();
    await expect(button("允许一次")).toHaveCount(0);

    for (const hidden of ["internal-thread", "private-diff", "HIDDEN_VALUE", "HiddenHome", "git status"]) {
      await search.fill(hidden);
      await expect(inbox).toHaveCount(0);
      await expect(filters.getByRole("button", { name: "待审批" })).toHaveText("待审批0");
    }
    await search.fill("");
    await button(/无法完整显示命令/).click();
    await expect(button("允许一次")).toHaveCount(0);
    await button(/文件变更.*docs/).click();
    await expect(button("允许一次")).toBeVisible();
    await button(/扩展权限/).click();
    await expect(button("拒绝扩权")).toBeVisible();
    await expect(button("允许一次")).toHaveCount(0);
    await search.fill("NPM RUN LINT");
    await button(/执行命令/).click();
    await expect(button("允许一次")).toBeVisible();
    command.attempt++;
    await refresh();
    await expect(button(/执行命令/)).toHaveAttribute("aria-expanded", "false");
    expect(decisions).toEqual([]);
    await page.setViewportSize({ width: 360, height: 660 });
    await button(/执行命令/).click();
    await expect(button("允许一次")).toBeInViewport();
    expect(await inbox.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await button("允许一次").click();
    await expect(inbox).toHaveCount(0);
    await expect(search).toBeFocused();
    expect(decisions).toEqual([{ id: "check", decision: "accept", threadId: command.threadId, turnId: command.turnId, attempt: 2 }]);
    await search.fill("");
    await expect(rows).toHaveCount(5);
    await button(/扩展权限/).click();
    await button("拒绝扩权").click();
    await expect(rows).toHaveCount(4);
    await expect(button(/无法确认完整文件范围/)).toBeFocused();
    await expect(button("拒绝本次")).toHaveCount(0);
    expect(decisions[1]).toEqual({ id: "network", decision: "decline", threadId: permission.threadId, turnId: permission.turnId, attempt: 1 });
    approvals.push(
      request("folder", "file", { changes: [{ path: "release.md", operation: "add" }], grantRoot: "C:\\Users\\HiddenHome" }),
      request("extended", "command", { command: "npm test", additionalPermissions: { network: { enabled: true } } }),
    );
    await refresh();
    await button(/release.md/).click();
    await expect(button("允许一次")).toHaveCount(0);
    await button(/npm test/).click();
    await expect(button("允许一次")).toHaveCount(0);
    await expect(inbox).not.toContainText("HiddenHome");
    await button(/文件变更.*docs/).click();
    readOnly = true;
    await refresh();
    await expect(button(/文件变更.*docs/)).toHaveAttribute("aria-expanded", "false");
    await button(/文件变更.*docs/).click();
    await expect(inbox).toContainText("当前为只读");
    await expect(button(/允许一次|拒绝本次|拒绝并中止/)).toHaveCount(0);
    expect(decisions).toHaveLength(2);
  });
});

test("Atelier handoff shares one task across two conversations, appends a round and retires drafts", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "browser-"));
  const token = "browser-token";
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: token, PA_BUILD_DIR: resolve(build) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split(/\r?\n/)[0];
      try {
        const value = JSON.parse(line) as { url?: string };
        if (value.url) resolveUrl(value.url);
      } catch { /* wait for full line */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce its URL")), 10_000);
  });
  try {
    writeFileSync(join(project, "src.ts"), "export const x = 1;");
    const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
    await page.goto(url);
    await page.getByLabel("session-token").fill(token);
    await click("连接");
    await page.getByLabel("project-path").fill(project);
    await page.getByLabel("workspace-name").fill("Atelier demo");
    await click("初始化或打开工作区");
    await page.getByRole("heading", { name: "Atelier demo" }).waitFor();
    await click("新建");
    await page.getByTestId("message-body").fill("调整按钮颜色");
    await click("发送");
    await click("整理为方案");
    await page.getByPlaceholder("项目内的相对文件路径").fill("src.ts");
    await page.getByPlaceholder("每行一个可检查的结果").fill("符合设计稿");
    await click("保存方案");
    const card = page.getByTestId("plan-card");
    await expect(card).toContainText("调整按钮颜色");
    await click("设置实施人与审核人");
    await expect(page.locator("summary", { hasText: "任务分工" })).toBeFocused();
    await expect(page.getByLabel("collab-review-role")).toBeInViewport();
    await expect(page.getByLabel("collab-impl-role")).toBeVisible();
    await expect(page.getByLabel("collab-review-role")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByText("默认对话", { exact: true }).first().click();
    await expect(card).toHaveCount(0);
    await page.getByText("调整按钮颜色", { exact: true }).first().click();
    await expect(card).toBeVisible();
    await page.locator(".msg-action-bar").getByRole("button", { name: "流转", exact: true }).click();
    const handoff = page.getByRole("dialog", { name: "会话流转" });
    const taskId = await handoff.getByRole("combobox").inputValue();
    expect(taskId).toBeTruthy();
    await handoff.getByLabel("新对话标题").fill("按钮实施");
    await click("确认流转并切换");
    await expect(page.getByRole("heading", { name: "按钮实施" })).toBeVisible();
    await expect(card).toHaveCount(1);
    await click("查看任务");
    const graph = page.locator(".task-flow");
    await expect(graph.locator(".task-node-btn")).toHaveCount(1);
    await expect(graph.locator(".task-node-btn")).toHaveAttribute("data-task-id", taskId);
    await expect(graph.getByLabel("关联对话")).toContainText("按钮实施");
    await click("整个项目");
    await expect(graph.locator(".task-node-btn")).toHaveCount(1);
    await click("当前对话");
    await page.keyboard.press("Escape");
    await click("整理为方案");
    await expect(page.getByLabel("归属任务")).toHaveValue(taskId);
    await page.getByPlaceholder("这次要完成什么？").fill("调整对比度");
    await page.getByPlaceholder("项目内的相对文件路径").fill("src.ts");
    await page.getByPlaceholder("每行一个可检查的结果").fill("文字清晰");
    await click("保存方案");
    await expect(card).toHaveCount(2);
    await click("查看任务");
    await expect(graph.locator(".task-node-btn")).toHaveCount(1);
    await expect(graph.locator(".round-item")).toHaveCount(2);
    await graph.getByLabel("关联对话").getByRole("button", { name: "调整按钮颜色", exact: true }).click();
    await expect(page.getByRole("heading", { name: "调整按钮颜色", exact: true })).toBeVisible();
    await expect(card).toHaveCount(2);
    await page.setViewportSize({ width: 375, height: 800 });
    await card.first().getByRole("button", { name: "放弃草稿" }).click();
    await click("确认放弃草稿");
    await expect(card.first()).toContainText("已放弃");
    await click("放弃草稿");
    await click("确认放弃草稿");
    await expect(card.last()).toContainText("已放弃");
    await expect(page.locator('[data-current-work="true"]')).toHaveCount(0);
    const taskPicker = page.getByLabel("当前任务", { exact: true });
    await expect(taskPicker).toHaveValue(taskId);
    await click("整理为方案");
    await page.getByLabel("归属任务").selectOption("");
    await page.getByPlaceholder("这次要完成什么？").fill("另一项任务");
    await page.getByPlaceholder("项目内的相对文件路径").fill("src.ts");
    await page.getByPlaceholder("每行一个可检查的结果").fill("正常显示");
    await click("保存方案");
    await expect(card).toHaveCount(3);
    await expect(taskPicker).toHaveValue("");
    await expect(taskPicker.locator("option")).toHaveCount(3);
    const secondTask = await taskPicker.locator("option").last().getAttribute("value");
    expect(secondTask).not.toBe(taskId);
    for (const id of [taskId, secondTask!, ""]) {
      await taskPicker.selectOption(id);
      await page.getByLabel("输入消息", { exact: true }).fill("检查当前上下文");
      const outgoing = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/api/messages"));
      await click("发送");
      expect((await outgoing).postDataJSON().workTaskId).toBe(id || undefined);
    }
  } finally {
    child.kill();
    if (child.exitCode === null) await new Promise(resolve => child.once("exit", resolve));
    rmSync(project, { recursive: true, force: true });
  }
});

test("first run rejects a wrong token, then binds and persists a project", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "browser-"));
  const token = "browser-token";
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: token, PA_BUILD_DIR: resolve(build) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split(/\r?\n/)[0];
      try {
        const value = JSON.parse(line) as { url?: string };
        if (value.url) resolveUrl(value.url);
      } catch { /* wait for full line */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce its URL")), 10_000);
  });
  try {
    await page.goto(url);
    await page.getByLabel("session-token").fill("wrong-token");
    await page.getByRole("button", { name: "连接" }).click();
    await expect(page.getByRole("alert")).toContainText("token");
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "使用新令牌连接" }).click();
    await page.getByLabel("project-path").fill(project);
    await page.getByLabel("workspace-name").fill("Browser workspace");
    await page.getByRole("button", { name: "初始化或打开工作区" }).click();
    await expect(page.getByRole("heading", { name: "Browser workspace" })).toBeVisible();
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByLabel("role-name").fill("Review");
    await page.getByLabel("role-kind").selectOption("review");
    await page.getByLabel("role-agent").selectOption("none");
    await page.getByLabel("group-settings").getByRole("button", { name: "添加成员", exact: true }).click();
    const reviewRow = page.locator('[data-testid^="member-row-"]').filter({ hasText: "Review" });
    await expect(reviewRow).toContainText("审核");
    await expect(reviewRow).toContainText("未连接模型");
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
    if (!await page.locator(".task-draft-tools[open]").count()) await page.getByText("手动规划任务与依赖").click();
    await page.getByLabel("task-title").fill("Browser draft");
    await page.getByRole("button", { name: "创建草稿任务" }).click();
    await page.getByLabel("round-task").selectOption({ label: "Browser draft" });
    await page.getByLabel("round-title").fill("round-001");
    await page.getByRole("button", { name: "创建轮次" }).click();
    await expect(page.getByTestId("relationship-graph")).toBeVisible();
    await expect(page.locator(".round-pick", { hasText: "round-001" })).toBeVisible();
    await page.getByLabel("round-task").selectOption({ label: "Browser draft" });
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
    await page.getByText("手动规划任务与依赖").click();
    await expect(page.getByLabel("round-task")).toHaveValue(/.+/);
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Browser workspace" })).toBeVisible();
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
    await expect(page.locator(".task-spine")).toContainText("Browser draft");
    await expect(page.locator(".round-pick", { hasText: "round-001" })).toBeVisible();
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("P4-T01: task flow in group settings supports dependency graph, round navigation, narrow viewport, and focus return", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "browser-p4-t01-"));
  const token = "browser-p4-token";
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: token, PA_BUILD_DIR: resolve(build) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split(/\r?\n/)[0];
      try {
        const value = JSON.parse(line) as { url?: string };
        if (value.url) resolveUrl(value.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce its URL")), 10_000);
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接", exact: true }).click();
    await page.getByLabel("project-path").fill(project);
    await page.getByLabel("workspace-name").fill("TaskFlow Workspace");
    await page.getByRole("button", { name: "初始化或打开工作区" }).click();
    await expect(page.getByRole("heading", { name: "TaskFlow Workspace" })).toBeVisible();

    // Keep draft in chat composer before opening group settings
    const composer = page.locator(".composer textarea");
    await composer.fill("@Codex demo");

    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();

    // Create task A and dependent task B
    if (!await page.locator(".task-draft-tools[open]").count()) await page.getByText("手动规划任务与依赖").click();
    await page.getByLabel("task-title").fill("Task A");
    await page.getByRole("button", { name: "创建草稿任务" }).click();
    await expect(page.locator(".task-node-btn", { hasText: "Task A" })).toBeVisible();

    if (!await page.locator(".task-draft-tools[open]").count()) await page.getByText("手动规划任务与依赖").click();
    await page.getByLabel("task-title").fill("Task B");
    await page.locator(".dep-picker label", { hasText: "Task A" }).locator("input").check();
    await page.getByRole("button", { name: "创建草稿任务" }).click();
    await expect(page.locator(".task-node-btn", { hasText: "Task B" })).toBeVisible();

    // Create rounds on Task B and verify inline expansion
    await page.getByLabel("round-task").selectOption({ label: "Task B" });
    await page.getByLabel("round-title").fill("round-001");
    await page.getByRole("button", { name: "创建轮次" }).click();
    await page.locator(".task-node-btn", { hasText: "Task B" }).click();
    await expect(page.locator(".round-pick", { hasText: "round-001" })).toBeVisible();
    await page.locator(".round-pick", { hasText: "round-001" }).click();
    await expect(page.getByRole("article", { name: "轮次详情 round-001" })).toBeVisible();
    await expect(page.locator(".round-item.open .verdict-badge")).toHaveText("草稿");

    // Escape closes settings and returns focus to opener, preserving draft
    await page.keyboard.press("Escape");
    await expect(page.locator(".settings")).toBeHidden();
    await expect(composer).toHaveValue("@Codex demo");

    // Narrow viewport (390x844) opens as closable single panel
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "应用设置" }).click();
    await expect(page.locator(".settings")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".settings")).toBeHidden();
    await expect(composer).toHaveValue("@Codex demo");

    // FLOW-F01: 375px return from settings restores focus synchronously and does not drop appended -after typing
    await page.setViewportSize({ width: 375, height: 720 });
    await composer.fill("return-draft-375");
    await page.getByRole("button", { name: "应用设置" }).click();
    await expect(page.locator(".settings")).toBeVisible();
    await page.getByRole("button", { name: "关闭 (Esc)" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".settings")).toHaveCount(0);
    await composer.focus();
    await page.keyboard.type("-after");
    await expect(composer).toHaveValue("return-draft-375-after");
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("P4-T01 FLOW-F03 & FLOW-F04: unverified metadata label, tamper invalidation persists across reopen/reload, and viewer switch clears private summary", async ({ page }) => {
  const { writeFileSync } = await import("node:fs");
  const { WorkspaceStore } = await import("../../packages/workspace/project-store.ts");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "browser-p4-f03-f04-"));

  // Seed workspace with 2 rounds: one public (for tamper test) and one restricted to impl+review (for privacy test)
  const store = WorkspaceStore.initialize(project, "F03F04 Workspace", [
    { id: "impl", name: "Impl", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
    { id: "outsider", name: "Outsider", kind: "review" },
  ]);
  const task = store.createDraftTask("Task Alpha", "req-t-alpha");
  const rPub = store.createDraftRound(task.id, "round-public", "req-r-pub");
  const rPriv = store.createDraftRound(task.id, "round-private", "req-r-priv");
  store.db.prepare(
    "INSERT INTO collaboration_plans (plan_id, version, project_id, revision, request_id, task_id, round_id, candidate_id, title, body, paths_json, inputs_json, acceptance_json, budget_json, visibility_json, state, fingerprint, created_at, updated_at) " +
    "VALUES (?, 1, ?, 1, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '{}', ?, 'approved', 'fp-ui-priv', datetime('now'), datetime('now'))",
  ).run("plan-ui-priv", store.projectId, "req-plan-ui", task.id, rPriv.id, "cand-ui-1", "Private UI Plan", "Secret", JSON.stringify(["impl", "review"]));

  const summaryStore = new RoundSummaryStore(store);
  const wPub = summaryStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: rPub.id,
    operationId: "op-ui-pub",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "PUBLIC-VALID-BODY",
      validation: "ok",
      importantDefects: "none",
      remaining: "none",
      limitations: "none",
    },
  });
  summaryStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: rPriv.id,
    operationId: "op-ui-priv",
    expectedVersion: 0,
    summary: {
      result: "failed",
      changes: "SECRET-PRIVATE-SUMMARY-TEXT",
      validation: "secret",
      importantDefects: "secret",
      remaining: "secret",
      limitations: "none",
    },
  });
  const pubSummaryPath = join(project, wPub.locator.path);
  store.close();

  const token = "browser-f03-f04-token";
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: token, PA_BUILD_DIR: resolve(build) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split(/\r?\n/)[0];
      try {
        const value = JSON.parse(line) as { url?: string };
        if (value.url) resolveUrl(value.url);
      } catch { /* wait for full line */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce its URL")), 10_000);
  });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接", exact: true }).click();
    await page.getByLabel("project-path").fill(project);
    await page.getByRole("button", { name: "初始化或打开工作区" }).click();
    await expect(page.getByRole("heading", { name: "F03F04 Workspace" })).toBeVisible();

    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();

    // Open round-public: before fetching summary, UI explicitly shows unverified metadata label
    await page.locator(".round-pick", { hasText: "round-public" }).click();
    await expect(page.locator("[data-summary-verified='unverified']")).toBeVisible();
    await page.getByRole("button", { name: /查看原始摘要/ }).click();
    await expect(page.locator(".round-summary-viewer pre")).toContainText("PUBLIC-VALID-BODY");

    // Tamper summary file on disk and re-fetch: old body cleared, blocked status shown
    writeFileSync(pubSummaryPath, "# tampered externally\n", "utf8");
    await page.getByRole("button", { name: /查看原始摘要/ }).click();
    await expect(page.locator("[data-summary-status='tampered']")).toBeVisible();
    await expect(page.locator(".round-summary-viewer pre")).toHaveCount(0);

    // Switch to another round and back: stays blocked (never reverts to available/verified)
    await page.locator(".round-pick", { hasText: "round-private" }).click();
    await page.locator(".round-pick", { hasText: "round-public" }).click();
    await expect(page.locator("[data-summary-status='tampered']")).toBeVisible();

    // Reload page: still blocked
    await page.reload();
    await expect(page.getByRole("heading", { name: "F03F04 Workspace" })).toBeVisible();
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
    await page.locator(".round-pick", { hasText: "round-public" }).click();
    await expect(page.locator("[data-summary-status='tampered']")).toBeVisible();

    // FLOW-F04: Owner opens private summary, then switches viewer to outsider -> private text cleared & unauthorized shown
    await page.locator(".round-pick", { hasText: "round-private" }).click();
    await page.getByRole("button", { name: /查看原始摘要/ }).click();
    await expect(page.locator(".round-summary-viewer pre")).toContainText("SECRET-PRIVATE-SUMMARY-TEXT");

    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("switch", { name: "开发者模式" }).click();
    await page.getByRole("tab", { name: "执行与诊断" }).click();
    await page.getByLabel("viewer-nav").selectOption("outsider");
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
    const privateRoundPick = page.locator(".round-pick", { hasText: "round-private" });
    if ((await privateRoundPick.getAttribute("aria-expanded")) !== "true") {
      await privateRoundPick.click();
    }
    await expect(page.locator("[data-summary-status='unauthorized']")).toBeVisible();
    await expect(page.getByText("SECRET-PRIVATE-SUMMARY-TEXT")).toHaveCount(0);

    // FLOW-F03 round-004: Full server restart & WorkspaceStore.open still keeps round-public blocked
    child.kill();
    await new Promise<void>((res) => child.once("exit", () => res()));
    const child2 = spawn(process.execPath, ["apps/local-server/main.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, PA_SESSION_TOKEN: token, PA_BUILD_DIR: resolve(build) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const url2 = await new Promise<string>((resolveUrl, reject) => {
      let buffer = "";
      child2.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const line = buffer.split(/\r?\n/)[0];
        try {
          const value = JSON.parse(line) as { url?: string };
          if (value.url) resolveUrl(value.url);
        } catch { /* wait */ }
      });
      child2.on("error", reject);
      setTimeout(() => reject(new Error("main2 did not announce its URL")), 10_000);
    });
    try {
      await page.goto(url2);
      await page.getByLabel("session-token").fill(token);
      await page.getByRole("button", { name: "连接", exact: true }).click();
      await page.getByLabel("project-path").fill(project);
      await page.getByRole("button", { name: "初始化或打开工作区" }).click();
      await expect(page.getByRole("heading", { name: "F03F04 Workspace" })).toBeVisible();
      await page.getByRole("button", { name: "应用设置" }).click();
      await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
      await page.locator(".round-pick", { hasText: "round-public" }).click();
      await expect(page.locator("[data-summary-status='tampered']")).toBeVisible();
    } finally {
      child2.kill();
    }
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("P4-T01 FLOW-F05: late v1 summary response never paints stale body or verified label after v2 refresh; latest v2 and same-version delayed responses display normally", async ({ page }) => {
  const { WorkspaceStore } = await import("../../packages/workspace/project-store.ts");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "browser-p4-f05-"));

  const store = WorkspaceStore.initialize(project, "F05 Workspace");
  const task = store.createDraftTask("Task F05", "req-t-f05");
  const round = store.createDraftRound(task.id, "round-f05", "req-r-f05");
  const summaryStore = new RoundSummaryStore(store);
  const w1 = summaryStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "op-f05-v1",
    expectedVersion: 0,
    summary: {
      result: "failed",
      changes: "OLD_VERSION_SENTINEL_V1",
      validation: "v1 failed",
      importantDefects: "v1 defect",
      remaining: "v1 remaining",
      limitations: "none",
    },
  });
  store.close();

  const token = "browser-f05-token";
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: token, PA_BUILD_DIR: resolve(build) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split(/\r?\n/)[0];
      try {
        const value = JSON.parse(line) as { url?: string };
        if (value.url) resolveUrl(value.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce its URL")), 10_000);
  });

  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接", exact: true }).click();
    await page.getByLabel("project-path").fill(project);
    await page.getByRole("button", { name: "初始化或打开工作区" }).click();
    await expect(page.getByRole("heading", { name: "F05 Workspace" })).toBeVisible();

    await page.getByRole("button", { name: "应用设置" }).click();
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
    await page.locator(".round-pick", { hasText: "round-f05" }).click();
    await expect(page.getByRole("button", { name: "查看原始摘要（v1）" })).toBeVisible();

    // 1. Same-version delayed response: hold v1 briefly, release while projection is still v1 -> displays v1
    let releaseSame!: () => void;
    let sameHeld!: () => void;
    const sameHeldPromise = new Promise<void>((r) => { sameHeld = r; });
    const sameGate = new Promise<void>((r) => { releaseSame = r; });
    let interceptCount = 0;
    let releaseStaleV1!: () => void;
    let staleHeld!: () => void;
    const staleHeldPromise = new Promise<void>((r) => { staleHeld = r; });
    const staleGate = new Promise<void>((r) => { releaseStaleV1 = r; });

    await page.route(`**/api/rounds/${round.id}/summary`, async (route) => {
      interceptCount += 1;
      const callNum = interceptCount;
      const resp = await route.fetch();
      const body = await resp.body();
      if (callNum === 1) {
        sameHeld();
        await sameGate;
      } else if (callNum === 2) {
        staleHeld();
        await staleGate;
      }
      await route.fulfill({ response: resp, body });
    });

    await page.getByRole("button", { name: "查看原始摘要（v1）" }).click();
    await sameHeldPromise;
    releaseSame();
    await expect(page.locator(".round-summary-viewer pre")).toContainText("OLD_VERSION_SENTINEL_V1");
    await expect(page.locator("[data-summary-verified='verified']")).toBeVisible();

    // 2. Late v1 response after v2 refresh: start v1 fetch, hold it, write v2, refresh via draft task, release v1
    await page.getByRole("button", { name: "查看原始摘要（v1）" }).click();
    await staleHeldPromise;

    const storeV2 = WorkspaceStore.open(project);
    new RoundSummaryStore(storeV2).writeSummary({
      projectId: storeV2.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "op-f05-v2",
      expectedVersion: w1.locator.version,
      summary: {
        result: "failed",
        changes: "NEW_VERSION_SENTINEL_V2",
        validation: "v2 validation",
        importantDefects: "v1 defect; v2 addendum",
        remaining: "v2 remaining",
        limitations: "none",
      },
    });
    storeV2.close();

    // Trigger normal state refresh via UI draft task creation
    if (!await page.locator(".task-draft-tools[open]").count()) await page.getByText("手动规划任务与依赖").click();
    await page.getByLabel("task-title").fill("Refresh Trigger Task");
    await page.getByRole("button", { name: "创建草稿任务" }).click();
    await expect(page.getByRole("button", { name: "查看原始摘要（v2）" })).toBeVisible();
    await expect(page.locator("[data-summary-verified='unverified']")).toBeVisible();

    // Observe DOM mutations across release window to catch even transient stale paints
    await page.evaluate(() => {
      const w = window as unknown as { __f05Counts?: { staleBody: number; staleVerified: number }; __f05Obs?: MutationObserver };
      w.__f05Counts = { staleBody: 0, staleVerified: 0 };
      const check = () => {
        const text = document.body.innerText || "";
        if (text.includes("OLD_VERSION_SENTINEL_V1")) w.__f05Counts!.staleBody += 1;
        if (text.includes("唯一摘要 v1") && text.includes("正文已校验")) w.__f05Counts!.staleVerified += 1;
      };
      w.__f05Obs = new MutationObserver(check);
      w.__f05Obs.observe(document.body, { childList: true, subtree: true, characterData: true });
      check();
    });

    releaseStaleV1();
    await page.waitForTimeout(200);
    const counts = await page.evaluate(() => {
      const w = window as unknown as { __f05Counts?: { staleBody: number; staleVerified: number }; __f05Obs?: MutationObserver };
      w.__f05Obs?.disconnect();
      return w.__f05Counts!;
    });
    expect(counts.staleBody).toBe(0);
    expect(counts.staleVerified).toBe(0);
    await expect(page.locator("[data-summary-verified='unverified']")).toBeVisible();
    await expect(page.locator(".round-summary-viewer pre")).toHaveCount(0);

    // 3. Fetching latest v2 displays v2 body and verified label
    await page.getByRole("button", { name: "查看原始摘要（v2）" }).click();
    await expect(page.locator(".round-summary-viewer pre")).toContainText("NEW_VERSION_SENTINEL_V2");
    await expect(page.locator("[data-summary-verified='verified']")).toBeVisible();
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("P4-T01 FLOW-F07: idle bound workspace refreshes state and open summary on online reconnect while preserving draft", async ({ page }) => {
  const { WorkspaceStore } = await import("../../packages/workspace/project-store.ts");
  const { RoundSummaryStore } = await import("../../packages/memory/round-summary.ts");
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "browser-p4-f07-"));

  const store = WorkspaceStore.initialize(project, "F07 Reconnect");
  const task = store.createDraftTask("Task F07", "req-t-f07");
  const round = store.createDraftRound(task.id, "round-f07", "req-r-f07");
  const baseSummary = {
    result: "failed" as const,
    changes: "OLD_RECONNECT_V1",
    validation: "v1 fixture",
    importantDefects: "none",
    remaining: "none",
    limitations: "zero model calls",
  };
  new RoundSummaryStore(store).writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "op-f07-v1",
    expectedVersion: 0,
    summary: baseSummary,
  });
  store.close();

  const token = "browser-f07-token";
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: token, PA_BUILD_DIR: resolve(build) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const line = buffer.split(/\r?\n/)[0];
      try {
        const value = JSON.parse(line) as { url?: string };
        if (value.url) resolveUrl(value.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce its URL")), 10_000);
  });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接", exact: true }).click();
    await page.getByLabel("project-path").fill(project);
    await page.getByRole("button", { name: "初始化或打开工作区" }).click();
    await expect(page.getByRole("heading", { name: "F07 Reconnect" })).toBeVisible();

    // Keep an unsent draft in the composer
    const composer = page.getByLabel("输入消息");
    await composer.fill("offline-draft-preserved");

    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.getByRole("tab", { name: "任务图", exact: true }).click();
    await page.getByRole("button", { name: "整个项目", exact: true }).click();
    await page.locator(".round-pick", { hasText: "round-f07" }).click();
    await page.getByRole("button", { name: /查看原始摘要/ }).click();
    await expect(page.locator(".round-summary-viewer pre")).toContainText("OLD_RECONNECT_V1");

    const stateRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/state")) stateRequests.push(req.url());
    });

    // Simulate offline -> external v2 write -> online reconnect (no manual reload or task creation)
    await page.context().setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));

    const storeV2 = WorkspaceStore.open(project);
    new RoundSummaryStore(storeV2).writeSummary({
      projectId: storeV2.projectId,
      taskId: task.id,
      roundId: round.id,
      operationId: "op-f07-v2",
      expectedVersion: 1,
      summary: { ...baseSummary, changes: "NEW_RECONNECT_V2" },
    });
    storeV2.close();

    await page.context().setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));

    await expect(page.locator(".round-summary-viewer pre")).toContainText("NEW_RECONNECT_V2");
    await expect(page.locator(".task-flow")).not.toContainText("OLD_RECONNECT_V1");
    await expect(page.locator("[data-summary-verified='verified']")).toBeVisible();
    expect(stateRequests.length).toBeGreaterThan(0);
    await expect(composer).toHaveValue("offline-draft-preserved");
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
