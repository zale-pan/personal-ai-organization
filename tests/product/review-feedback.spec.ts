import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { State } from "../../apps/web/src/types.ts";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { ReviewFeedback, ReviewSnapshot } from "../../packages/contracts/review.ts";
import { missingEntryScript } from "../../apps/web/src/components/roundProgress.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });

test("only missing node entry scripts yield a project-relative reference suggestion", () => {
  const cwd = "D:\\local\\candidate\\source\\tools";
  const stderr = "Error: Cannot find module '" + cwd + "\\verify.cjs'\r\n" +
    "    at node:internal/... {\r\n  code: 'MODULE_NOT_FOUND',\r\n  requireStack: []\r\n}\r\n";
  const check = { argv: ["node.exe", ".\\verify.cjs"], exitCode: 1, cwd: "tools", resolvedCwd: cwd, stderr };
  expect(missingEntryScript([check])).toBe("tools/verify.cjs");
  expect(missingEntryScript([{ ...check, argv: ["node", "verify.cjs"], cwd: ".", resolvedCwd: "/sandbox",
    stderr: stderr.replace(cwd + "\\", "/sandbox/") }])).toBe("verify.cjs");
  for (const override of [
    { stderr: "exit code 1" }, { exitCode: 0 }, { resolvedCwd: "" },
    { stderr: stderr.replace("[]", "['lib.cjs']") }, { stderr: stderr.replace("verify.cjs", "v-verify.cjs") },
    { stderr: stderr.replace(cwd, cwd + "\\node_modules") }, { stderr: stderr.replace(cwd + "\\verify.cjs", "verify.cjs") },
    { argv: ["node", "-r", "verify.cjs"] }, { argv: ["node", "other.cjs", "verify.cjs"] },
    { argv: ["node", cwd + "\\verify.cjs"] }, { argv: ["node", "../verify.cjs"] },
  ]) expect(missingEntryScript([{ ...check, ...override }])).toBeUndefined();
});

test("task board finds visible task titles, states and cross-conversation files and restores filters and focus", async ({ page }) => {
  test.setTimeout(60_000);
  if (!process.env.PA_TEST_ROOT || !process.env.PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { createSnapshotCandidate } = await import(moduleURL("packages/workspace/candidates.ts"));
  const root = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "atelier-board-"));
  const store = WorkspaceStore.initialize(root, "游记", [
    { id: "impl", name: "编辑", kind: "implementation", backend: "none" },
    { id: "guest", name: "游客", kind: "review", backend: "none" },
  ]);
  const conversation = "游记阅读页";
  const title = "日期分组与手机排版";
  const details = "请按日期分组，保留原始文字和插图。";
  store.renameConversation("default", conversation);
  const other = store.createConversation({ title: "路线草案" });
  const add = async (id: string, name: string, conversationId = "default", privateTask = false) => {
    const task = store.createDraftTask("Direct Build: " + name.replace(/\s+/g, " "));
    const round = store.createDraftRound(task.id, "草稿");
    const message = store.sendMessage({ author: "owner", body: name, conversationId, audience: privateTask ? ["impl"] : [] });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: ["base.txt"], exclusions: [],
    });
    mkdirSync(join(candidate.sourcePath, "src"));
    writeFileSync(join(candidate.sourcePath, "src", id + ".txt"), "file contents never indexed");
    store.db.prepare(
      "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES (?,?,?,?,'impl',?,?,?,?,'2026-12-01','2026-12-01')",
    ).run(id, store.projectId, conversationId, message.id, candidate.candidateId, task.id, round.id, id === "old" ? "discarded" : "ready");
  };
  writeFileSync(join(root, "base.txt"), "sample");
  await add("days", title + "\n\n" + details);
  await add("old", "旧版目录");
  await add("map", "地图路线", other.id);
  await add("secret", "保密内容", other.id, true);
  for (let i = 1; i <= 6; i++) await add("note-" + i, "第 " + i + " 篇 · 校对图注");
  store.createDraftTask("整理拍摄笔记和沿岸路线");
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "isolated-board";
  const server = await startServer(host, { token, staticDir: resolve(process.env.PA_BUILD_DIR) });
  try {
    const read = async (url: string) => {
      const result = await fetch(server.url + url, { headers: { "x-pa-token": token, origin: server.url } });
      expect(result.status).toBe(200);
      return await result.json() as State;
    };
    const owner = await read("/api/state?conversationId=default");
    expect(owner.taskFilePaths?.map.paths).toEqual(["src/map.txt"]);
    expect(owner.taskFilePaths?.days).toBeUndefined();
    expect(JSON.stringify(owner.taskFilePaths)).not.toContain("file contents");
    for (const url of ["/api/state?roleId=guest", "/api/workbench?roleId=guest", "/api/state?roleId=impl"]) {
      const state = await read(url);
      expect(state.taskFilePaths).toBeUndefined();
      if (url.endsWith("guest")) expect(JSON.stringify(state)).not.toMatch(/保密内容|secret\.txt/);
    }
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1210, height: 620 });
    await page.goto(server.url);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("项目任务").click();
    const rows = page.locator("[data-work-id]");
    const task = page.locator('[data-work-id="days"]');
    const search = page.getByRole("searchbox", { name: "筛选任务" });
    const filter = button("待处理");
    const overview = page.getByRole("dialog", { name: "成果总览" });
    await page.getByRole("button", { name: /成果总览/ }).click();
    await expect(overview).toContainText("9 项待采纳 · 9 个文件");
    await expect(overview).not.toContainText("旧版目录");
    await expect(overview).not.toContainText("多项任务改了同一文件");
    await page.keyboard.press("Escape");
    await expect(task.locator("strong")).toHaveText(title);
    await expect(task).not.toContainText("Direct Build");
    await page.keyboard.press("Control+k");
    const nav = page.getByLabel("搜索对话或项目");
    await nav.fill("日期分组");
    await expect(page.getByRole("group", { name: "匹配任务" })).toContainText(title);
    await expect(page.getByLabel("匹配消息")).toContainText(title);
    await nav.fill("");
    await page.keyboard.press("Control+f");
    await expect(search).toBeFocused();
    for (const query of ["待我处理", "待采纳", conversation, "日期分组", "src\\DAYS.txt"]) {
      await search.fill(query);
      await expect(task).toBeVisible();
    }
    await search.fill("src/map.txt");
    await expect(rows).toHaveCount(1);
    await expect(page.locator(".at-outcome-trigger")).toHaveCount(0);
    await expect(rows).toContainText("地图路线");
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(search).toBeFocused();
    await search.press("Enter");
    await expect(page.getByRole("heading", { name: "地图路线" })).toBeVisible();
    await button("← 返回").click();
    await expect(search).toHaveValue("src/map.txt");
    await expect(rows.getByRole("button", { name: "审查改动" })).toBeFocused();
    await filter.click();
    await search.fill("旧版");
    await expect(rows).toHaveCount(0);
    await button("清除筛选").click();
    await expect(search).toBeFocused();
    await expect(button("全部")).toHaveAttribute("aria-pressed", "true");
    await page.screenshot({ path: test.info().outputPath("board-desktop.png") });
    await button("历史").click();
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("旧版目录");
    await filter.click();
    await search.fill("待我处理");
    await search.press("ArrowUp");
    const last = rows.last();
    const action = last.getByRole("button", { name: "审查改动" });
    await expect(action).toBeFocused();
    await last.locator(".at-title button").click();
    await expect(last.locator(".at-paths")).toBeVisible();
    await action.scrollIntoViewIfNeeded();
    const scroll = () => page.locator(".at-board-body").evaluate(body => body.scrollTop);
    const before = await scroll();
    expect(before).toBeGreaterThan(100);
    await action.click();
    await button("← 返回").click();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expect(search).toHaveValue("待我处理");
    await expect(action).toBeFocused();
    await expect(last.locator(".at-paths")).toBeVisible();
    expect(Math.abs(await scroll() - before)).toBeLessThanOrEqual(2);
    await search.press("Escape");
    await page.setViewportSize({ width: 320, height: 640 });
    await page.evaluate(() => document.documentElement.dataset.theme = "dark");
    await page.screenshot({ path: test.info().outputPath("board-mobile.png"), animations: "disabled" });
    expect(await page.locator(".at-board,.at-board-body,.at-row").evaluateAll(nodes =>
      nodes.filter(n => n.scrollWidth > n.clientWidth + 1).length)).toBe(0);
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("outcome overview narrows review to the shared file, explicitly includes filtered tasks and restores focus", async ({ page }) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "board-outcomes-"));
  const store = WorkspaceStore.initialize(root, "书摘", [
    { id: "editor", name: "校订", kind: "implementation", backend: "none" },
  ]);
  const shared = "labels.cjs";
  const extra = "one-" + "正文".repeat(18) + ".txt";
  store.renameConversation("default", "书摘整理");
  writeFileSync(join(root, shared), "before");
  const other = store.createConversation({ title: "附录" }).id;
  for (const [id, title, conversationId] of [
    ["one", "整理标题", "default"], ["two", "未读徽标", other], ["three", "阅读时间", "default"],
  ]) {
    const detail = "只改指定的文件";
    const task = store.createDraftTask("Direct Build: " + title + " " + detail);
    const round = store.createDraftRound(task.id, "整理");
    const message = store.sendMessage({ author: "owner", body: title + "\n" + detail, conversationId });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: [shared], exclusions: [],
    });
    if (id !== "three") writeFileSync(join(candidate.sourcePath, shared), title);
    writeFileSync(join(candidate.sourcePath, id === "one" ? extra : id + ".txt"), title);
    store.db.prepare(
      "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES (?,?,?,?,'editor',?,?,?,'ready','2026-12-01','2026-12-01')",
    ).run(id, store.projectId, conversationId, message.id, candidate.candidateId, task.id, round.id);
  }
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "board-outcome";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    const decisions: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && /\/(apply|discard|feedback)$/.test(request.url())) decisions.push(request.url());
    });
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1240, height: 780 });
    await page.goto(server.url);
    await page.getByRole("button", { name: "项目任务", exact: true }).click();
    const search = page.getByRole("searchbox", { name: "筛选任务" });
    const trigger = page.locator(".at-outcome-trigger");
    const overview = page.getByRole("dialog", { name: "成果总览" });
    const openShared = overview.getByRole("button", { name: /审查这 2 项/ });
    const active = page.locator('.rv-files [aria-current="true"]');
    const back = page.getByRole("button", { name: "← 返回" });
    await expect(trigger).toContainText("1 个文件有多项改动");
    await page.screenshot({ path: test.info().outputPath("overview-start.png") });
    await trigger.press("Enter");
    await expect(overview).toContainText("3 项待采纳 · 4 个文件");
    await expect(overview).toContainText("快速修改 · 未独立验收");
    await expect(openShared).toContainText("labels.cjs");
    await expect(openShared).not.toContainText("只改指定");
    await expect(openShared).not.toContainText("阅读时间");
    await page.screenshot({ path: test.info().outputPath("overview-wide.png") });
    const file = overview.getByRole("button", { name: "审查 整理标题 的 " + extra });
    await file.click();
    await expect(active).toHaveAttribute("title", extra);
    await back.click();
    await expect(file).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await search.fill("整理标题");
    await expect(page.locator(".at-review-start")).toHaveCount(0);
    await trigger.click();
    await expect(overview).toContainText("1 项待采纳 · 2 个文件");
    await expect(openShared).toContainText("包含筛选外的 1 项");
    await openShared.click();
    await expect(active).toHaveAttribute("title", shared);
    await expect(page.locator(".rv-head h2")).toHaveText("整理标题");
    await page.getByRole("button", { name: "下一个任务：未读徽标" }).click();
    await expect(active).toHaveAttribute("title", shared);
    await expect(page.locator(".rv-head h2")).toHaveText("未读徽标");
    await back.click();
    await expect(openShared).toBeFocused();
    await expect(search).toHaveValue("整理标题");
    await page.keyboard.press("Escape");
    await search.fill("not-in-these-results");
    await expect(trigger).toHaveCount(0);
    await search.fill("");
    await expect(trigger).toBeVisible();
    await expect(overview).toHaveCount(0);
    await page.setViewportSize({ width: 320, height: 644 });
    await page.evaluate(() => document.documentElement.dataset.theme = "light");
    await trigger.click();
    await expect(openShared).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("overview-narrow.png"), animations: "disabled" });
    expect(await page.locator(".at-head, .at-outcomes, .at-outcomes-body").evaluateAll(nodes =>
      nodes.filter(node => node.scrollWidth > node.clientWidth + 1).length)).toBe(0);
    expect(decisions).toEqual([]);
    expect(readFileSync(join(root, shared), "utf8")).toBe("before");
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("task board opens the matched review file and returns to the precise trigger without losing notes", async ({ page }) => {
  test.setTimeout(60_000);
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const local = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await local("apps/local-server/http.ts");
  const { WorkspaceStore } = await local("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await local("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "board-review-files-"));
  const store = WorkspaceStore.initialize(root, "书目", [
    { id: "editor", name: "校订", kind: "implementation", backend: "none" },
  ]);
  writeFileSync(join(root, "base.txt"), "before");
  const appendix = store.createConversation({ title: "附录" }).id;
  for (const [id, name, chat] of [["alpha", "卷首索引", "default"], ["beta", "卷末索引", appendix]]) {
    const task = store.createDraftTask("Direct Build: " + name);
    const round = store.createDraftRound(task.id, "草稿");
    const message = store.sendMessage({ author: "owner", body: name, conversationId: chat });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: id, inputs: ["base.txt"], exclusions: [],
    });
    const folder = join(candidate.sourcePath, "src", id);
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 15; i++) writeFileSync(join(folder, i + ".txt"), "第 " + i + " 页");
    writeFileSync(join(folder, "z-index.txt"), name);
    store.db.prepare(
      "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
      " VALUES (?,?,?,?,'editor',?,?,?,'ready','2026-12-01','2026-12-01')",
    ).run(id, store.projectId, chat, message.id, candidate.candidateId, task.id, round.id);
  }
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "board-review-fixture";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    await page.setViewportSize({ width: 1380, height: 690 });
    await page.goto(server.url);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const search = page.getByLabel("筛选任务");
    const back = button("← 返回");
    const review = page.locator('.rv-files [aria-current="true"]');
    const files = page.locator(".at-paths");
    const path = "src/alpha/z-index.txt";
    const query = "SRC\\ALPHA\\Z-INDEX.TXT";
    await button("项目任务").click();
    await search.fill(query);
    await expect(files.locator("[data-found]")).toContainText(path);
    await search.press("Enter");
    await expect(review).toHaveAttribute("title", path);
    await expect(page.locator(".rv-scroll")).toContainText("卷首索引");
    await button("批注新文件第 1 行").click();
    await page.getByLabel("行批注").fill("确认这是卷首索引。");
    await button("完成批注").click();
    await back.click();
    await expect(search).toHaveValue(query);
    await expect(button("审查改动")).toBeFocused();

    // A file explicitly chosen inside the preview takes priority over a filter.
    const another = "src/alpha/6.txt";
    const openFile = button("审查文件 " + another);
    await openFile.scrollIntoViewIfNeeded();
    const top = await files.evaluate(node => node.scrollTop);
    expect(top).toBeGreaterThan(0);
    await openFile.press("Enter");
    await expect(review).toHaveAttribute("title", another);
    await back.click();
    await expect(openFile).toBeFocused();
    await expect(search).toHaveValue(query);
    expect(Math.abs(await files.evaluate(node => node.scrollTop) - top)).toBeLessThanOrEqual(2);
    await search.fill("卷首索引");
    await button("查看改动").click();
    await expect(review).toHaveAttribute("title", another);
    await back.click();
    await expect(button("查看改动")).toBeFocused();
    await search.fill(query);
    await button("查看改动").click();
    await expect(review).toHaveAttribute("title", path);
    await expect(page.getByText("确认这是卷首索引。", { exact: true })).toBeVisible();
    await back.click();

    // Opening a different row must not forward the selected task's path.
    await search.fill("z-index.txt");
    await page.locator('[data-work-id="alpha"] .at-title button').click();
    const second = page.locator('[data-work-id="beta"] .at-open');
    await second.click();
    await expect(review).toHaveAttribute("title", "src/beta/z-index.txt");
    await expect(page.locator(".rv-scroll")).toContainText("卷末索引");
    await expect(button("提交返修 · 1")).toHaveCount(0);
    await back.click();
    await expect(second).toBeFocused();
    await expect(search).toHaveValue("z-index.txt");

    // Follow the filtered queue across conversations with the editor still open.
    await second.press("Enter");
    await button("批注新文件第 1 行").click();
    await page.getByLabel("行批注").fill("卷末的批注留在卷末。");
    const queue = page.getByRole("group", { name: "连续审查" });
    const title = page.locator(".rv-head h2");
    await queue.getByRole("button", { name: /任务：.*卷首索引/ }).press("Enter");
    await expect(title).toHaveText("卷首索引");
    await expect(title).toBeFocused();
    await expect(review).toHaveAttribute("title", path);
    await expect(page.locator(".rv-annotation")).toContainText("确认这是卷首索引。");
    await queue.getByRole("button", { name: /任务：.*卷末索引/ }).press("Enter");
    await expect(title).toHaveText("卷末索引");
    await expect(review).toHaveAttribute("title", "src/beta/z-index.txt");
    await expect(page.locator(".rv-annotation")).toContainText("卷末的批注留在卷末。");
    await expect(button("提交返修 · 1")).toBeVisible();
    await back.click();
    await expect(second).toBeFocused();
    await expect(search).toHaveValue("z-index.txt");
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("discard from a filtered inbox confirms only the current review and leaves the project and copy untouched", async ({ page }) => {
  if (!process.env.PA_TEST_ROOT || !process.env.PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { createSnapshotCandidate } = await import(moduleURL("packages/workspace/candidates.ts"));
  const root = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "atelier-discard-"));
  const original = join(root, "input.txt");
  writeFileSync(original, "initial");
  const store = WorkspaceStore.initialize(root, "放弃示例", [
    { id: "impl", name: "开发", kind: "implementation", backend: "none" },
  ]);
  const task = store.createDraftTask("调整排版");
  const round = store.createDraftRound(task.id, "草稿");
  const message = store.sendMessage({ author: "owner", body: "调整排版" });
  const candidate = await createSnapshotCandidate(store, {
    projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: "discard",
    inputs: ["input.txt"], exclusions: [],
  });
  const copy = join(candidate.sourcePath, "input.txt");
  writeFileSync(copy, "changed");
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('sample',?,'default',?,'impl',?,?,?,'ready','2026-12-01','2026-12-01')",
  ).run(store.projectId, message.id, candidate.candidateId, task.id, round.id);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "isolated-discard";
  const server = await startServer(host, { token, staticDir: resolve(process.env.PA_BUILD_DIR) });
  try {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && /\/(discard|apply)$/.test(request.url())) writes.push(new URL(request.url()).pathname);
    });
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await page.getByRole("button", { name: /待我处理/ }).first().click();
    const search = page.getByRole("searchbox", { name: "筛选任务" });
    await search.fill("待采纳");
    const entry = page.locator('[data-work-id="sample"]').getByRole("button", { name: "审查改动" });
    const first = page.waitForResponse(/\/api\/reviews\/direct\/sample\?viewerRoleId=owner/);
    await entry.click();
    const snapshot = await (await first).json();
    await button("专注审查").click();
    await page.keyboard.press("Control+f");
    const find = page.getByLabel("差异关键词");
    await expect(find).toBeFocused();
    await find.fill("changed");
    await expect(page.locator(".rv-add mark[aria-current]")).toHaveText("changed");
    await find.press("Escape");
    await expect(button("退出专注")).toBeVisible();
    await button("采纳改动").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("快速修改未经独立验收");
    await expect(dialog).toContainText(root);
    await expect(dialog).toContainText("input.txt");
    await button("取消").click();
    const discard = button("放弃本次修改");
    await discard.click();
    await expect(dialog).toContainText("项目原件不会改变");
    await expect(button("取消")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(discard).toBeFocused();
    await expect(button("退出专注")).toBeVisible();
    await discard.click();
    await button("取消").click();
    expect(writes).toEqual([]);
    await button("← 返回").click();
    await expect(search).toHaveValue("待采纳");
    await expect(entry).toBeFocused();
    await entry.click();
    await discard.click();
    const response = page.waitForResponse(/\/api\/reviews\/direct\/sample\/discard$/);
    await button("确认放弃").click();
    const sent = await response;
    expect(sent.status()).toBe(200);
    expect(sent.request().postDataJSON()).toMatchObject({ viewerRoleId: "owner", confirmed: true, digest: snapshot.digest,
      workspaceBinding: { projectId: store.projectId, root } });
    await expect(page.locator(".rv-status")).toHaveText("已放弃");
    await expect(discard).toHaveCount(0);
    await expect(button("采纳改动")).toHaveCount(0);
    await button("← 返回").click();
    await expect(search).toHaveValue("待采纳");
    await expect(entry).toHaveCount(0);
    await expect(search).toBeFocused();
    expect(writes).toEqual(["/api/reviews/direct/sample/discard"]);
    expect(readFileSync(original, "utf8")).toBe("initial");
    expect(readFileSync(copy, "utf8")).toBe("changed");
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("latest quick change reveals the first edit without obscuring the toggle or losing the reading position", async ({ page }) => {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const load = (path: string) => import(pathToFileURL(resolve(path)).href);
  const { startServer } = await load("apps/local-server/http.ts");
  const { WorkspaceStore } = await load("packages/workspace/project-store.ts");
  const { createSnapshotCandidate } = await load("packages/workspace/candidates.ts");
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "atelier-preview-"));
  const text = Array.from({ length: 50 }, (_, n) => "const page = " + n + ";").join("\n");
  writeFileSync(join(root, "reader.ts"), text);
  const store = WorkspaceStore.initialize(root, "阅读进度", [
    { id: "impl", name: "开发", kind: "implementation", backend: "none" },
  ]);
  for (let n = 0; n < 12; n++) store.sendMessage({ author: "owner", body: "第 " + n + " 条讨论" });
  const task = store.createDraftTask("记住阅读进度");
  const round = store.createDraftRound(task.id, "草稿");
  const message = store.sendMessage({ author: "owner", body: "调整起始页码" });
  const candidate = await createSnapshotCandidate(store, {
    projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: "preview",
    inputs: ["reader.ts"], exclusions: [],
  });
  writeFileSync(join(candidate.sourcePath, "reader.ts"), text.replace("= 4;", "= 100;").replace("= 42;", "= 101;"));
  const now = new Date().toISOString();
  store.db.prepare(
    "INSERT INTO direct_builds (id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at)" +
    " VALUES ('preview',?,'default',?,'impl',?,?,?,'ready',?,?)",
  ).run(store.projectId, message.id, candidate.candidateId, task.id, round.id, now, now);
  const token = "isolated-quick-preview";
  const server = await startServer({ store, autoDiscoverEnabled: false }, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript(value => localStorage.setItem("pa_token", value), token);
    const stream = page.locator(".stream-scroll");
    const position = () => stream.evaluate(el => el.scrollTop);
    const toggle = page.locator(".direct-preview-toggle");
    for (const viewport of [{ width: 360, height: 710 }, { width: 1024, height: 700 }]) {
      await page.setViewportSize(viewport);
      await page.goto(server.url);
      await expect(toggle).toBeInViewport({ ratio: 1 });
      const result = page.getByTestId("direct-build-card");
      await expect(result.locator(".change-lines")).toHaveText("+2-2");
      await expect(result.locator(".change-paths")).toContainText("reader.ts");
      expect(await result.evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
      const top = await position();
      expect(top).toBeGreaterThan(0);
      await toggle.click();
      const added = page.locator(".direct-build-diff-list .diff-add").first();
      await expect(added).toContainText("100");
      await expect(added).toBeInViewport({ ratio: 0.99 });
      await expect(toggle).toBeInViewport({ ratio: 1 });
      await expect(toggle).toBeFocused();
      await expect(page.locator(".new-msg-pill")).toBeHidden();
      await toggle.click();
      await expect(added).toHaveCount(0);
      await expect.poll(async () => Math.abs(await position() - top)).toBeLessThan(1);
    }
    // Only the isolated copy changes. An empty diff, incomplete text and a
    // failed lookup must not be presented as the same result.
    const card = page.getByTestId("direct-build-card");
    writeFileSync(join(candidate.sourcePath, "reader.ts"), text);
    await page.reload();
    await expect(card).toContainText("没有文件变更");
    await expect(card.getByRole("button")).toHaveCount(0);
    const fetched: string[] = [];
    page.on("request", req => {
      if (/\/api\/candidates\/[^/]+\/diff/.test(req.url())) fetched.push(req.url());
    });
    const longPath = "a-" + "reader".repeat(15) + ".bin";
    writeFileSync(join(candidate.sourcePath, longPath), Buffer.from([0, 4, 1]));
    writeFileSync(join(candidate.sourcePath, "b.txt"), "line\n".repeat(2000));
    writeFileSync(join(candidate.sourcePath, "c.txt"), "sample");
    writeFileSync(join(candidate.sourcePath, "d.txt"), "other");
    await page.setViewportSize({ width: 360, height: 710 });
    await page.reload();
    await expect(card).toContainText("副本改动 4 个文件");
    await expect(card).toContainText("二进制");
    await expect(card).toContainText("预览不全");
    await expect(card.locator(".change-lines")).toHaveCount(0);
    await expect(card.getByText("d.txt", { exact: true })).toBeHidden();
    await card.getByText("另有 1 个文件").click();
    await expect(card.getByText("d.txt", { exact: true })).toBeVisible();
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(fetched).toEqual([]);
    // Project a partial receipt and its rollback, without applying the copy.
    let status = "partial";
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const json = await response.json();
      json.directBuilds[0].applyHistory = { status, paths: [longPath] };
      await route.fulfill({ response, json });
    });
    await page.reload();
    await expect(card).toContainText("写入未完成");
    await expect(card.locator(".change-paths code")).toHaveText([longPath]);
    await card.getByRole("button", { name: "回退已写入的文件" }).click();
    await expect(card.locator(".change-summary")).toBeHidden();
    await expect(card.locator(".rollback-confirm")).toContainText(longPath);
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await card.screenshot({ path: test.info().outputPath("partial-rollback.png") });
    await card.getByRole("button", { name: "取消" }).click();
    status = "reverted";
    await page.reload();
    await expect(card).toContainText("已回退");
    await expect(card.locator(".signal-ok")).toHaveCount(0);
    await expect(card.getByRole("button")).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    writeFileSync(candidate.baselinePath, "invalid baseline");
    await page.reload();
    await expect(card).toContainText("暂时无法核对改动");
    await expect(card).not.toContainText("0 个文件");
    await expect(card.getByRole("button", { name: "审查改动" })).toBeVisible();
    expect(readFileSync(join(root, "reader.ts"), "utf8")).toBe(text);
  } finally {
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

test("Atelier sends two file comments through local HTTP into a fresh revision plan without applying either candidate", async ({ page }) => {
  test.setTimeout(50_000);
  if (!process.env.PA_TEST_ROOT || !process.env.PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { waitForActiveDirectBuilds } = await import(moduleURL("packages/collaboration/direct-build.ts"));
  const base = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "atelier-feedback-"));
  const root = join(base, "project");
  mkdirSync(root);
  const original = join(root, "input.txt");
  writeFileSync(original, "initial");
  const store = WorkspaceStore.initialize(root, "返修示例", [
    { id: "impl", name: "开发", kind: "implementation", backend: "deepseek-harness",
      model: "deepseek-v4-flash", provider: "deepseek-official", effort: "low" },
  ]);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false, dshConfig: {
    executable: process.execPath,
    dshArgs: [resolve("tests/product/fixtures/dsh-runtime.ts"), "direct-files", join(base, "trace.jsonl")],
  } };
  const token = "isolated-feedback-test";
  const server = await startServer(host, { token, staticDir: resolve(process.env.PA_BUILD_DIR) });
  const originalIntact = () => {
    expect(readFileSync(original, "utf8")).toBe("initial");
    expect(existsSync(join(root, "new.txt"))).toBe(false);
  };
  try {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await page.setViewportSize({ width: 1432, height: 900 });
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await page.getByRole("radio", { name: "快速修改" }).click();
    await page.getByLabel("输入消息", { exact: true }).fill("请修改 input.txt 并新增 new.txt");
    await button("发送").click();
    const open = page.getByTestId("direct-build-card").getByRole("button", { name: "审查改动" });
    await expect(open).toBeVisible({ timeout: 15_000 });
    const card = page.getByTestId("direct-build-card");
    const inspector = page.getByRole("complementary", { name: "会话详情" });
    await expect(inspector.locator(".at-files button")).toHaveCount(2);
    await expect(inspector.locator(".at-summary .btn-primary")).toHaveCount(0);
    await expect(card.locator(".btn-primary")).toHaveCount(1);
    await expect(card.locator(".direct-build-files")).toHaveCount(0);
    await expect(card.locator(".change-summary")).toContainText("副本改动 2 个文件");
    await expect(card.locator(".change-paths code")).toHaveText(["input.txt", "new.txt"]);
    await expect(card.locator(".change-lines")).toHaveText("+2-1");
    await expect(card).toHaveClass(/awaiting-decision/);
    await card.screenshot({ path: test.info().outputPath("ready-direct.png") });
    await page.getByRole("radio", { name: "讨论" }).click();
    await expect(page.getByRole("radio", { name: "讨论" })).toBeChecked();
    await expect(inspector).not.toContainText("下一条消息");
    await expect(inspector).toContainText("待采纳");
    await inspector.getByRole("button", { name: "定位当前进度" }).click();
    await expect(page.locator('[data-entry-id^="direct-build:"]')).toBeFocused();
    await button("展开预览").click();
    await expect(card.locator(".direct-build-diff-panel")).toContainText("input.txt");
    await button("收起预览").click();
    await button("放弃").click();
    await expect(card.getByRole("button", { name: "取消" })).toBeFocused();
    await expect(open).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(button("放弃")).toBeFocused();
    await expect(open).toBeEnabled();
    originalIntact();
    const firstRead = page.waitForResponse(/\/api\/reviews\/direct\/[^/?]+\?viewerRoleId=owner/);
    await open.click();
    const response = await firstRead;
    const review: ReviewSnapshot = await response.json();
    expect(review.files.map(file => file.path).sort()).toEqual(["input.txt", "new.txt"]);
    originalIntact();
    await expect(page.getByText("实施 · 开发", { exact: true })).toBeVisible();
    await expect(page.getByText("快速修改 · 未经独立验收")).toBeVisible();
    await button("专注审查").click();
    await expect(page.getByLabel("项目与工作区导航")).toBeHidden();
    await expect(page.getByLabel("验收详情")).toBeHidden();
    await expect(page.getByLabel("选择审查文件")).toBeVisible();
    const diff = page.getByRole("region", { name: "文件差异" });
    expect(await diff.evaluate(node => node.clientWidth / window.innerWidth)).toBeGreaterThan(0.7);
    await expect(button("采纳改动")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath("review-focus.png") });
    await page.keyboard.press("Control+k");
    await expect(page.getByLabel("搜索对话或项目")).toBeFocused();
    await expect(button("专注审查")).toBeVisible();
    await button("input.txt").click();
    await button("批注原文件第 1 行").click();
    await page.getByLabel("行批注").fill("保留原文件第一行。");
    await expect(button("放弃本次修改")).toBeDisabled();
    await button("完成批注").click();
    await button("new.txt").click();
    await button("批注新文件第 1 行").click();
    await page.getByLabel("行批注").fill("新文件末尾换行。");
    await expect(button("采纳改动")).toBeDisabled();
    const submitted = page.waitForResponse(/\/api\/reviews\/direct\/[^/?]+\/feedback$/);
    await button("提交返修 · 2").click();
    const feedback: ReviewFeedback = await (await submitted).json();
    expect(feedback.digest).toBe(review.digest);
    expect(feedback.comments).toMatchObject([
      { path: "input.txt", side: "old", line: 1, text: "保留原文件第一行。" },
      { path: "new.txt", side: "new", line: 1, text: "新文件末尾换行。" },
    ]);
    originalIntact();
    const draft = page.getByRole("dialog", { name: "确认返修方案" });
    await expect(draft.getByLabel("方案内容")).toHaveValue(feedback.draft.body);
    await draft.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(button("放弃本次修改")).toHaveCount(0);
    await page.getByText("2 条批注 · 当前版本").click();
    await button("打开返修草稿").click();
    await expect(draft.getByLabel("方案内容")).toHaveValue(feedback.draft.body);
    const task = draft.getByRole("combobox", { name: "归属任务" });
    await expect(task).toBeDisabled();
    await expect(task).toHaveValue(feedback.draft.taskId!);
    await expect(task.locator("option")).toHaveCount(1);
    const saved = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/collaboration/plans"));
    await draft.getByRole("button", { name: "保存方案", exact: true }).click();
    const result = await saved;
    expect(result.ok(), await result.text()).toBe(true);
    const plan = await result.json();
    expect(plan.state).toBe("draft");
    expect(plan.taskId).toBe(feedback.draft.taskId);
    expect(plan.candidateId).toBeTruthy();
    expect(plan.candidateId).not.toEqual(review.candidateId);
    expect(plan.paths).toMatchObject([{ path: "input.txt", operation: "modify" }, { path: "new.txt", operation: "add" }]);
    expect(plan.body).toContain("保留原文件第一行。");
    expect(plan.body).toContain("新文件末尾换行。");
    await expect(page.getByTestId("plan-card")).toContainText(feedback.draft.title);
    const originalCard = page.getByTestId("direct-build-card");
    await expect(originalCard).toContainText("已转返修");
    await expect(originalCard.getByRole("button", { name: "审查改动" })).toHaveCount(0);
    await expect(originalCard.getByRole("button", { name: "放弃" })).toHaveCount(0);
    const current: State = await (await page.request.get(server.url + "/api/state", { headers: { "x-pa-token": token } })).json();
    expect(current.directBuilds?.[0]?.supersededByPlanId).toBe(plan.planId);
    expect(current.workSummary?.filter(row => row.group === "attention")).toEqual([]);
    expect(current.workSummary?.find(row => row.id === review.id)).toMatchObject({
      group: "done", label: "已转返修", supersededByPlanId: plan.planId,
    });
    expect(current.workSummary?.find(row => row.id === plan.planId)).toMatchObject({ group: "planned" });
    await originalCard.getByRole("button", { name: "查看原审查" }).click();
    await expect(page.getByText("新方案已保存", { exact: false })).toBeVisible();
    await expect(button("放弃本次修改")).toHaveCount(0);
    await expect(button("采纳改动")).toHaveCount(0);
    await expect(button("打开返修草稿")).toHaveCount(0);
    const history: ReviewSnapshot = await (await page.request.get(response.url(), { headers: { "x-pa-token": token } })).json();
    expect(history.feedback).toEqual([feedback]);
    expect(history.supersededByPlanId).toBe(plan.planId);
    expect(history.canApply || history.canFeedback).toBe(false);
    // A tab still displaying the old version must not be able to apply it after the plan is saved.
    const stale = await page.request.post(server.url + "/api/direct-builds/" + review.id + "/apply", {
      headers: { "x-pa-token": token, origin: server.url },
      data: { workspaceBinding: result.request().postDataJSON().workspaceBinding,
        viewerRoleId: "owner", confirmed: true, reviewDigest: review.digest },
    });
    expect(stale.status()).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stale_version" });
    originalIntact();
  } finally {
    await waitForActiveDirectBuilds();
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.dsh?.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("formal feedback preserves automated checks, hides private successors and allows safe closure", async ({ page }) => {
  test.setTimeout(70_000);
  if (!process.env.PA_TEST_ROOT || !process.env.PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { CollaborationStore } = await import(moduleURL("packages/collaboration/collaboration-store.ts"));
  const base = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "atelier-formal-feedback-"));
  const root = join(base, "project");
  mkdirSync(root);
  const file = join(root, "input.txt");
  writeFileSync(file, "alpha\n");
  const store = WorkspaceStore.initialize(root, "正式返修", [
    { id: "impl", name: "实施人", kind: "implementation", backend: "deepseek-harness", agentConfig: "deepseek-harness" },
    { id: "review", name: "审核人", kind: "review", backend: "codex-app-server", agentConfig: "codex-app-server" },
    { id: "other", name: "其他成员", kind: "discussion", backend: "none" },
  ]);
  new CollaborationStore(store).setConfig({
    expectedRevision: 0, requestId: "roles", implementationRoleId: "impl", reviewRoleId: "review", discussionRoleId: null,
  });
  store.sendMessage({ author: "owner", body: "把文件内容改成 alpha-verified" });
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false,
    codexConfig: { executable: process.execPath, appServerArgs: [fixture, "ready", join(base, "trace.jsonl")],
      versionArgs: [fixture, "--version", "ready"], expectedVersion: "0.169.0-alpha.11.1", model: "gpt-5.3-codex" },
    dshConfig: { executable: process.execPath, dshArgs: [
      resolve("tests/product/fixtures/dsh-runtime.ts"), "proposal-json", join(base, "dsh.jsonl"),
    ] },
  };
  const token = "isolated-formal-feedback";
  const server = await startServer(host, { token, staticDir: resolve(process.env.PA_BUILD_DIR) });
  const headers = { "x-pa-token": token, origin: server.url };
  try {
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const state = async (viewer?: string): Promise<State> =>
      (await page.request.get(server.url + "/api/state" + (viewer ? "?roleId=" + viewer : ""), { headers })).json();
    await page.addInitScript((t: string) => localStorage.setItem("pa_token", t), token);
    await page.goto(server.url);
    await button("整理为方案").click();
    await page.getByPlaceholder("项目内的相对文件路径").fill("input.txt");
    await button("添加自动化检查").click();
    const assertion = 'if (!process.getBuiltinModule("fs").readFileSync("input.txt", "utf8").startsWith("alpha-verified")) process.exit(1)';
    const args = "-e\n" + assertion;
    await page.getByLabel("可执行程序").fill(process.execPath);
    await page.getByLabel("参数（每行一个）").fill(args);
    await button("保存并送审").click();
    const plan = page.getByTestId("plan-card");
    await expect(plan).toContainText("1 项自动化检查");
    await expect(plan).not.toContainText("1 项验收条件");
    await expect(plan).toContainText("项目根目录");
    await page.setViewportSize({ width: 1550, height: 860 });
    const summary = page.locator(".studio-inspector .at-summary");
    if (!await summary.isVisible() && await button("显示右侧栏").isVisible()) await button("显示右侧栏").click();
    await expect(summary).toContainText("自动化检查 · 1");
    await expect(summary).toContainText("项目根目录");
    await expect(summary).not.toContainText('"argv"');
    await expect(summary).not.toContainText("验收条件 · 1");
    const checks = summary.locator(".at-criteria");
    await expect(checks.locator("code")).toBeHidden();
    await checks.locator("summary").press("Enter");
    await expect(checks.locator("code")).toBeVisible();
    await expect(checks.locator("code")).toContainText("alpha-verified");
    expect(await summary.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    page.once("dialog", dialog => {
      expect(dialog.message()).toContain("允许在本机项目副本中运行以下检查吗？");
      expect(dialog.message()).toContain("alpha-verified");
      void dialog.accept();
    });
    await button("批准并开始实施").click({ timeout: 15_000 });
    const old = page.getByTestId("development-round-card");
    await expect(checks.locator("summary")).toContainText("自动检查 1/1 通过", { timeout: 25_000 });
    await expect(checks.locator("code")).toBeHidden();
    await old.getByRole("button", { name: "审查改动" }).click({ timeout: 25_000 });
    const before = await state();
    const round = before.developmentRounds![0];
    expect(round.checks[0].exitCode).toBe(0);
    await expect(page.locator(".rv-check")).toContainText("项目根目录");
    await expect(page.locator(".rv-criterion")).toHaveCount(0);
    expect(before.workSummary?.filter(row => row.group === "attention")).toMatchObject([{ kind: "round", id: round.id }]);
    await button("批注新文件第 1 行").click();
    await page.getByLabel("行批注").fill("保留文件末尾换行。");
    await button("提交返修 · 1").click();
    const draft = page.getByRole("dialog", { name: "确认返修方案" });
    await expect(draft.getByRole("combobox", { name: "归属任务" })).toBeDisabled();
    await expect(draft.getByLabel("验收条件", { exact: true })).toHaveValue("");
    await expect(draft.getByLabel("可执行程序")).toHaveValue(process.execPath);
    await expect(draft.getByLabel("参数（每行一个）")).toHaveValue(args);
    // The owner may narrow visibility. The original plan remains visible to other members.
    await page.route("**/api/collaboration/plans", route => route.continue({
      postData: JSON.stringify({ ...route.request().postDataJSON(), visibility: ["impl", "review"] }),
    }), { times: 1 });
    const saving = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/collaboration/plans"));
    await draft.getByRole("button", { name: "保存方案", exact: true }).click();
    const saved = await saving;
    expect(saved.ok(), await saved.text()).toBe(true);
    const next = await saved.json();
    expect(next.taskId).toBe(round.taskId);
    expect(next.candidateId).not.toBe(round.candidateId);
    expect(next.acceptance).toEqual(before.collaboration?.plans[0].acceptance);
    await expect(old).toContainText("已转返修");
    await expect(old).not.toContainText("待采纳");
    await expect(old.getByRole("button", { name: "审查改动" })).toHaveCount(0);
    const owner = await state();
    expect(owner.developmentRounds![0].supersededByPlanId).toBe(next.planId);
    expect(owner.workSummary?.filter(row => row.group === "attention")).toEqual([]);
    expect(owner.workSummary?.find(row => row.id === round.id)).toMatchObject({
      group: "done", label: "已转返修", supersededByPlanId: next.planId,
    });
    const visible = await state("review");
    expect(visible.developmentRounds![0].supersededByPlanId).toBe(next.planId);
    const restricted = await state("other");
    expect(restricted.developmentRounds![0].id).toBe(round.id);
    expect(restricted.developmentRounds![0].supersededByPlanId).toBeUndefined();
    expect(JSON.stringify(restricted.workSummary)).not.toContain(next.planId);
    expect(JSON.stringify(restricted.workSummary)).not.toContain("保留文件末尾换行");
    const control = server.url + "/api/development/rounds/" + round.id;
    const lifecycle = () => host.developmentLoop!.readLifecycleSnapshot({
      projectId: round.projectId, roundId: round.id, taskId: round.taskId,
    });
    expect(lifecycle()?.adoption).toBe("pending");
    const data = { viewerRoleId: "owner", workspaceBinding: before.workspaceBinding, expectedRevision: round.revision,
      manifestHash: round.manifestHash, confirmed: true, requestId: "retire-original" };
    const close = await page.request.post(control + "/close", { headers, data });
    expect(close.ok(), await close.text()).toBe(true);
    const closed = await close.json();
    expect(closed.closure.status).toBe("complete");
    expect(lifecycle()?.adoption).toBe("discarded");
    const stale = await page.request.post(control + "/apply", {
      headers, data: { ...data, requestId: "stale-adoption", expectedRevision: closed.revision },
    });
    expect(stale.status()).toBe(409);
    expect(readFileSync(file, "utf8")).toBe("alpha\n");
  } finally {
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
