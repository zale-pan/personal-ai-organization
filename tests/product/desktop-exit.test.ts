import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { expect } from "@playwright/test";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { createTempTestDir } from "./test-root.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";
import { createSnapshotCandidate } from "../../packages/workspace/candidates.ts";

async function watchStatus(page: Page, endpoint?: string, resume?: { id: string; revision: number }) {
  return page.evaluate(async ({ baseUrl, resume }) => {
    const boot = await window.desktopAPI!.bootstrap();
    if (!("sessionToken" in boot)) throw new Error("No desktop session");
    const request = async (path: string, data?: object) => {
      const result = await fetch(path, {
        method: data ? "POST" : "GET", headers: { "x-pa-token": boot.sessionToken, "content-type": "application/json" },
        body: data ? JSON.stringify(data) : undefined,
      });
      if (!result.ok) throw new Error(path + " " + result.status);
      return result.json();
    };
    if (baseUrl) {
      await request("/api/backends/credentials", { backend: "deepseek-api", apiKey: "synthetic", baseUrl });
      const { workspaceBinding } = await request("/api/state?messages=active&limit=1");
      const scope = { workspaceBinding, viewerRoleId: "owner", requestId: crypto.randomUUID() };
      if (resume) {
        await request("/api/delegations/watch/resume", { ...scope, id: resume.id, expectedRevision: resume.revision });
      } else {
        await request("/api/delegations/chat", { ...scope, backendId: "deepseek-api",
          messages: [{ role: "user", content: "请持续留意这个项目的任务进度。" }] });
      }
    }
    return (await request("/api/delegations")).watch;
  }, { baseUrl: endpoint, resume });
}

async function closeWhileWatching(app: ElectronApplication, response: "cancel" | "minimize" | "keep-draft") {
  return app.evaluate(({ dialog, BrowserWindow }, response) => new Promise<string[]>(resolve => {
    const prompts: string[] = [];
    dialog.showMessageBox = async (...args: unknown[]) => {
      const options = args.at(-1) as Electron.MessageBoxOptions;
      prompts.push(options.title ?? "");
      const watch = options.title === "助手正在跟进";
      const result = !watch ? 0 : response === "cancel" ? options.cancelId! : response === "minimize" ? 0 : 1;
      if (!watch || response !== "keep-draft") setImmediate(() => resolve(prompts));
      return { response: result, checkboxChecked: false };
    };
    BrowserWindow.getAllWindows()[0].close();
  }), response);
}

// Windows smoke for both the built renderer + dev shell and an unpacked release.
// All launches share only this test's temporary desktop profile and sample project.
function desktopFixture(tmp: string) {
  const packaged = process.env.PA_ELECTRON_PATH;
  const executablePath = resolve(packaged || "node_modules/electron/dist/electron.exe");
  assert.ok(statSync(executablePath, { throwIfNoEntry: false })?.isFile(),
    packaged ? "PA_ELECTRON_PATH must point to a packaged executable: " + executablePath
      : "Missing Electron executable at " + executablePath + ". Run node node_modules/electron/install.js before desktop smoke.");
  const profile = join(tmp, "profile");
  const project = join(tmp, "测试项目");
  mkdirSync(project);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^PA_|CODEX|KEY|TOKEN|CREDENTIAL|DSH|AGY|OPENAI|SECRET|ANTHROPIC|ELECTRON|VITE|DEEPSEEK|PROXY|^NODE_/i.test(key),
  )) as Record<string, string>;
  Object.assign(env, {
    PA_DESKTOP_DATA_ROOT: profile, PA_AUTO_DISCOVER_BACKENDS: "0", PA_AUTO_ENABLE_TAILSCALE: "0",
    ...(!packaged && {
      PA_NODE_RUNTIME_ROOT: dirname(process.execPath),
      PA_WEB_DIST_ROOT: resolve(process.env.PA_BUILD_DIR || "dist"),
    }),
  });

  async function launch(run: (app: ElectronApplication, page: Page) => Promise<void>, explicitQuit = false, dataRoot = profile) {
    const app = await _electron.launch({
      executablePath,
      args: packaged ? [] : [resolve(".")], cwd: packaged ? dirname(executablePath) : process.cwd(),
      env: { ...env, PA_DESKTOP_DATA_ROOT: dataRoot },
    });
    const child = app.process();
    const exited = new Promise<number | null>(done => child.once("exit", done));
    try {
      const actual = await app.evaluate(({ app, dialog }, folder) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
        dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
        return { profile: app.getPath("userData"), packaged: app.isPackaged };
      }, project);
      assert.deepEqual(actual, { profile: dataRoot, packaged: !!packaged });
      const page = await app.firstWindow();
      await run(app, page);
      // Install both listeners before asking the real native window to close.
      const closed = app.waitForEvent("close", { timeout: 12_000 });
      await app.evaluate(({ app, BrowserWindow }, quit) => {
        if (quit) app.quit();
        else BrowserWindow.getAllWindows()[0].close();
      }, explicitQuit);
      await closed;
      assert.equal(await exited, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        // After an assertion failure app.exit() can disconnect Playwright before
        // Chromium has released the profile. Wait for our own process to exit.
        await app.evaluate(({ app }) => app.exit(1)).catch(() => {});
        await exited;
      }
    }
  }

  const open = (page: Page) => page.getByRole("button", { name: "打开项目目录", exact: true });
  return { profile, project, launch, open };
}

test("desktop cycles actual visits on Ctrl+Tab release, cancels safely and keeps each draft",
    { skip: process.platform !== "win32", timeout: 70_000 }, async t => {
  const tmp = createTempTestDir("atelier-cycle-");
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
  const { project, launch, open } = desktopFixture(tmp);
  const store = WorkspaceStore.initialize(project, "切换", []);
  let appendix: string;
  try {
    store.createConversation({ title: "未访问" });
    appendix = store.createConversation({ title: "附录" }).id;
    store.createConversation({ title: "图录" });
    store.renameConversation("default", "正文");
    store.db.prepare("UPDATE conversations SET updated_at=? WHERE id='default'")
      .run(new Date(Date.parse(store.listConversations()[0].updatedAt) + 1).toISOString());
  } finally { store.close(); }
  await launch(async (_, page) => {
    const field = page.getByTestId("message-body");
    const heading = page.locator(".masthead-title");
    const picker = page.getByRole("dialog", { name: "最近访问" });
    const selected = picker.getByRole("option", { selected: true });
    const trigger = heading.getByRole("button", { name: "最近访问" });
    const visit = async (title: string) => {
      await page.locator(".nav-conv-title").and(page.getByText(title, { exact: true })).click({ timeout: 6_000 });
      await expect(heading).toHaveText(title);
      await expect(field).toBeEnabled();
    };
    await open(page).click();
    await expect(heading).toHaveText("正文", { timeout: 15_000 });
    await field.focus();
    await page.keyboard.press("Control+Tab");
    await expect(picker).toHaveCount(0);
    await expect(heading).toHaveText("正文");
    await visit("附录");
    await field.fill("附录草稿");
    await visit("图录");
    await field.fill("图录草稿");
    await field.dispatchEvent("keydown", { key: "Tab", ctrlKey: true, isComposing: true });
    await expect(picker).toHaveCount(0);
    await page.keyboard.down("Control");
    await page.keyboard.press("Tab");
    await expect(selected).toHaveAccessibleName("附录");
    await expect(picker.getByRole("option")).toHaveCount(2);
    await expect(picker).not.toContainText("未访问");
    await page.keyboard.press("Tab");
    await expect(selected).toHaveAccessibleName("正文");
    await page.keyboard.press("Shift+Tab");
    await expect(selected).toHaveAccessibleName("附录");
    await expect(heading).toHaveText("图录");
    await page.keyboard.press("Escape");
    await page.keyboard.up("Control");
    await expect(heading).toHaveText("图录");
    await expect(field).toBeFocused();
    await page.keyboard.down("Control");
    await page.keyboard.press("Shift+Tab");
    await expect(selected).toHaveAccessibleName("正文");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await page.keyboard.up("Control");
    await expect(picker).toHaveCount(0);
    await expect(field).toHaveValue("图录草稿");
    // Same-task dispatch catches a keyup listener attached a paint too late.
    const tap = () => page.evaluate(() => {
      const send = (type: string, key: string, ctrlKey: boolean) => document.activeElement!.dispatchEvent(
        new KeyboardEvent(type, { key, ctrlKey, bubbles: true, cancelable: true }));
      send("keydown", "Tab", true);
      send("keyup", "Tab", true);
      send("keyup", "Control", false);
    });
    let release!: () => void;
    const wait = new Promise<void>(done => { release = done; });
    await page.route("**/api/state?**", async route => {
      if (new URL(route.request().url()).searchParams.get("conversationId") === appendix) await wait;
      await route.continue();
    });
    try {
      await tap();
      await expect(trigger).toBeDisabled();
      await tap();
      await expect(picker).toHaveCount(0);
    } finally { release(); }
    await expect(field).toHaveValue("附录草稿");
    await expect(field).toBeFocused();
    await page.unrouteAll({ behavior: "wait" });
    await page.keyboard.press("Control+Tab");
    await expect(field).toHaveValue("图录草稿");
    await expect(field).toBeFocused();
    await page.keyboard.down("Control");
    await page.keyboard.press("Tab");
    await expect(selected).toHaveAccessibleName("附录");
    // A refresh hides the selected conversation while Ctrl is held. Never
    // select the neighbour at the same index on release.
    await page.route("**/api/state?**", async route => {
      const response = await route.fetch();
      const data = await response.json();
      const item = data.conversations.find((item: { id: string }) => item.id === appendix);
      if (item) item.archivedAt = new Date().toISOString();
      await route.fulfill({ response, json: data });
    });
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(picker.getByRole("option")).toHaveCount(1);
    await expect(selected).toHaveCount(0);
    await page.keyboard.up("Control");
    await expect(picker).toHaveCount(0);
    await expect(field).toHaveValue("图录草稿");
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("desktop keeps conversations with their projects and never recreates a moved recent folder",
    { skip: process.platform !== "win32", timeout: 105_000 }, async t => {
  const tmp = createTempTestDir("atelier-projects-");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
  const { profile, project: a, launch, open } = desktopFixture(tmp);
  const b = join(tmp, "其他目录", "测试项目");
  const moved = join(tmp, "已移动");
  const prepare = (path: string, label: string) => {
    const store = WorkspaceStore.initialize(path, "同名项目", []);
    try {
      const thread = store.createConversation({ title: label });
      store.sendMessage({ author: "owner", conversationId: thread.id, body: "消息 " + label });
      store.renameConversation("default", label + " · 首页");
      store.db.prepare("UPDATE conversations SET updated_at=? WHERE id='default'")
        .run(new Date(Date.parse(store.listConversations()[0].updatedAt) + 1).toISOString());
      return thread.id;
    } finally { store.close(); }
  };
  const threadA = prepare(a, "甲");
  prepare(b, "乙");
  const current = (page: Page) => page.locator(".masthead-title");
  const draft = (page: Page) => page.getByTestId("message-body");
  const choose = async (page: Page, name: string) => {
    await page.getByText(name, { exact: true }).and(page.locator(".nav-conv-title")).click({ timeout: 5_000 });
    await expect(current(page)).toHaveText(name);
    await expect(draft(page)).toBeEnabled();
  };
  const openList = async (page: Page) => {
    if (!await page.locator(".toc-switcher-fold").evaluate(el => (el as HTMLDetailsElement).open)) {
      await page.locator(".toc-switcher-summary").click();
    }
  };
  const recent = async (page: Page, path: string) => {
    await openList(page);
    await page.locator(".nav-recent-item").and(page.getByTitle(path, { exact: true })).click({ timeout: 6_000 });
    await expect(page.locator(".toc-switcher-summary")).toHaveAttribute("title", path);
  };
  await launch(async (_, page) => {
    await open(page).click();
    await expect(current(page)).toHaveText("甲 · 首页", { timeout: 15_000 });
    await choose(page, "甲");
    await draft(page).fill("甲的草稿");
    await openList(page);
    await page.getByRole("button", { name: "输入路径" }).click();
    await page.getByLabel("switch-project-path").fill(b);
    let changed = false, posts = 0, dropped = false;
    page.on("response", response => {
      if (new URL(response.url()).pathname === "/api/workspace" && response.request().method() === "POST") {
        posts++;
        changed = response.ok();
      }
    });
    await page.route("**/api/state?*", async route => {
      if (!changed || dropped) return route.continue();
      dropped = true;
      await route.fulfill({ status: 503, json: { error: "临时读取失败" } });
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/workspace", async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    try {
      await page.getByRole("button", { name: "打开目录", exact: true }).click();
      await expect(page.getByText("正在打开项目…", { exact: true })).toBeVisible();
      await expect(page.locator(".project-transition .atelier-topbar")).toHaveCSS("-webkit-app-region", "drag");
      await expect(page.locator(".project-transition button")).toHaveCount(0);
      await expect(draft(page)).toBeHidden();
      assert.equal(await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "n", ctrlKey: true, bubbles: true, cancelable: true,
      }))), false);
    } finally { release(); }
    await expect(page.getByRole("alert")).toContainText("临时读取失败");
    await expect(page.locator(".project-transition .atelier-topbar")).toHaveCSS("-webkit-app-region", "drag");
    await expect(page.locator(".project-transition button")).toHaveCount(1);
    await expect(page.locator("body")).not.toContainText("消息 甲");
    await page.getByRole("button", { name: "重新加载项目" }).evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(current(page)).toHaveText("乙 · 首页");
    assert.equal(posts, 1);
    await choose(page, "乙");
    await draft(page).fill("乙的草稿");
    await recent(page, a);
    await expect(current(page)).toHaveText("甲");
    await expect(draft(page)).toHaveValue("甲的草稿");
  });
  await launch(async (_, page) => {
    await expect(draft(page)).toHaveValue("甲的草稿", { timeout: 12_000 });
    await recent(page, b);
    await expect(current(page)).toHaveText("乙");
    await expect(draft(page)).toHaveValue("乙的草稿");
  });
  renameSync(b, moved);
  const store = WorkspaceStore.open(a);
  try { store.deleteConversation(threadA); } finally { store.close(); }
  await launch(async (_, page) => {
    await expect(open(page)).toBeVisible({ timeout: 12_000 });
    assert.equal(existsSync(b), false);
    const stale = page.locator(".unbound-recent-card").and(page.getByTitle(b, { exact: true }));
    await expect(stale).toContainText("其他目录");
    await page.mouse.move(0, 0);
    await page.getByRole("button", { name: "从最近移除 " + b, exact: true }).click();
    await expect(stale).toHaveCount(0);
    await page.locator(".unbound-recent-card").and(page.getByTitle(a, { exact: true })).click();
    await expect(current(page)).toHaveText("甲 · 首页");
    await expect(draft(page)).toHaveValue("");
    assert.equal(existsSync(b), false);
    assert.ok(existsSync(join(moved, ".personal-agent", "state.sqlite")));
    await draft(page).fill("打开失败也保留");
    await openList(page);
    const pathInput = page.getByLabel("switch-project-path");
    await page.getByRole("button", { name: "输入路径" }).click();
    await pathInput.fill(moved);
    await pathInput.press("Enter");
    await expect(page.getByText(/项目记录的目录与当前位置不符/).first()).toBeVisible();
    await expect(draft(page)).toHaveValue("打开失败也保留");
    await pathInput.fill(a);
    await pathInput.press("Enter");
    await expect(pathInput).toBeHidden();
    await expect(draft(page)).toHaveValue("打开失败也保留");
    const other = join(tmp, "其他项目");
    prepare(other, "丙");
    await openList(page);
    await page.getByRole("button", { name: "输入路径" }).click();
    await pathInput.fill(other);
    await pathInput.press("Enter");
    await expect(current(page)).toHaveText("丙 · 首页");
    await recent(page, a);
    await expect(draft(page)).toHaveValue("打开失败也保留");
    await openList(page);
    const remove = page.getByRole("button", { name: "从最近移除 " + other, exact: true });
    await remove.focus();
    await expect(remove).toHaveCSS("opacity", "1");
    await remove.press("Enter");
    await expect(remove).toHaveCount(0);
    assert.ok(existsSync(join(other, ".personal-agent", "state.sqlite")));
  });
  const saved = JSON.parse(readFileSync(join(profile, "desktop-state.v2.json"), "utf8"));
  assert.deepEqual(saved.recentProjects.map((item: { path: string }) => item.path), [a]);
  assert.equal(saved.recentProjects[0].conversationId, "default");
});

test("desktop resumes an encrypted review after immediate exit without losing the composer draft",
    { skip: process.platform !== "win32", timeout: 65_000 }, async t => {
  const tmp = createTempTestDir("atelier-review-");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
  const { profile, project, launch, open } = desktopFixture(tmp);
  const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
  const original = Array.from({ length: 125 }, (_, i) => "const item" + i + " = " + i + ";").join("\n") + "\n";
  for (const path of paths) writeFileSync(join(project, path), original);
  const store = WorkspaceStore.initialize(project, "恢复批注", [
    { id: "impl", name: "明川", kind: "implementation", backend: "none" },
  ]);
  const projectId = store.projectId;
  try {
    const task = store.createDraftTask("保留记录");
    const round = store.createDraftRound(task.id, "调整记录");
    const message = store.sendMessage({ author: "owner", body: "保留记录", conversationId: "default" });
    const candidate = await createSnapshotCandidate(store, {
      projectId: store.projectId, taskId: task.id, roundId: round.id, operationId: "review",
      inputs: paths, exclusions: [],
    });
    const now = new Date().toISOString();
    store.db.prepare("INSERT INTO direct_builds " +
      "(id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id,state,created_at,updated_at) " +
      "VALUES ('review',?,'default',?,'impl',?,?,?,'ready',?,?)")
      .run(store.projectId, message.id, candidate.candidateId, task.id, round.id, now, now);
    for (const path of paths) writeFileSync(join(candidate.sourcePath, path),
      original.replace("item3 = 3", "item3 = 9").replace("item73 = 73", "item73 = 74"));
  } finally { store.close(); }
  const note = "未提交的第七十四行批注";
  const state = () => readFileSync(join(profile, "desktop-state.v2.json"), "utf8");
  const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
  let top = 0;
  await launch(async (_, page) => {
    await open(page).click({ timeout: 15_000 });
    await page.getByTestId("message-body").fill("会话中的输入");
    await button(page, "审查改动").click();
    for (let i = 0; i < 3; i++) {
      await button(page, "标为已看").click();
      await button(page, "下一未看 →").click();
    }
    await button(page, "批注新文件第 74 行").click();
    // Leave the editor open and close before the autosave debounce.
    await page.getByLabel("行批注").fill(note);
    top = await page.locator(".rv-scroll").evaluate(el => el.scrollTop);
    assert(top > 0);
    assert(!(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage, location.href]))).includes(note));
  });
  assert.equal(Object.keys(JSON.parse(state()).reviews).length, 1);
  assert(!state().includes(note));
  await launch(async (_, page) => {
    await expect(page.getByTestId("message-body")).toHaveValue("会话中的输入", { timeout: 15_000 });
    const response = page.waitForResponse(r => r.url().includes("/api/reviews/direct/review?"));
    await button(page, "审查改动").click();
    await expect(page.getByText("我已看 3 / 5")).toBeVisible();
    await expect(page.locator('.rv-files [aria-current="true"]')).toContainText("d.ts");
    await expect(page.locator(".rv-annotation")).toContainText(note);
    await expect.poll(() => page.locator(".rv-scroll").evaluate(el => el.scrollTop)).toBeCloseTo(top, 0);
    const { candidateId, digest, targetRoot } = await (await response).json();
    const results = await page.evaluate(async scope => {
      const read = window.desktopAPI!.reviewProgress!;
      return Promise.all([read(scope), read({ ...scope, viewer: "impl" }), read({ ...scope, projectId: "elsewhere" }),
        read({ ...scope, candidateId: "changed" }), read({ ...scope, digest: "f".repeat(64) })]);
    }, { workspaceRoot: targetRoot, projectId, viewer: "owner", kind: "direct" as const, id: "review", candidateId, digest });
    assert.equal(results[0].progress?.comments[0].text, note);
    assert(results.slice(1).every(result => !result.progress));
    assert(!results[1].ok && !results[2].ok);
    await button(page, "提交返修 · 1").click();
    await expect(page.getByRole("dialog", { name: "确认返修方案" })).toBeVisible();
    assert.deepEqual(JSON.parse(state()).reviews, {});
  });
  assert.equal(readFileSync(join(project, "d.ts"), "utf8"), original);
});

test("desktop distinguishes watch minimize and exit, protects drafts and pending sends, and restores appearance and navigation",
    { skip: process.platform !== "win32", timeout: 100_000 }, async t => {
  const tmp = createTempTestDir("atelier-quit-");
  // An independent cleanup hook must not replace the original assertion with an EPERM.
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }));
  const { project, launch, open } = desktopFixture(tmp);
  let mockCalls = 0;
  const model = createServer((req, res) => {
    mockCalls++;
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      model: "deepseek-flash", choices: [{ finish_reason: "stop", message: { role: "assistant",
        content: JSON.stringify({ reply: "已记录", watch: true, mode: "observe" }) } }],
      usage: { prompt_tokens: 11, completion_tokens: 8 },
    }));
  });
  try {
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    const address = model.address();
    assert(address && typeof address !== "string");
    const endpoint = "http://127.0.0.1:" + address.port;
    await launch(async (_, page) => {
      await expect(open(page)).toBeVisible({ timeout: 12_000 });
      await expect(page.getByTestId("message-body")).toHaveCount(0);
      const center = await page.locator(".workspace-welcome").evaluate(root => {
        const bounds = root.getBoundingClientRect();
        return [".unbound-brand", ".welcome-actions", ".welcome-note"].map(selector => {
          const rect = root.querySelector(selector)!.getBoundingClientRect();
          return Math.abs(rect.x + rect.width / 2 - bounds.x - bounds.width / 2);
        });
      });
      assert(Math.max(...center) <= 1, "welcome content should share the page center");
      await page.getByRole("button", { name: "找助手", exact: true }).click();
      const assistant = page.getByRole("dialog", { name: "助手", exact: true });
      await expect(assistant.getByLabel("告诉助手")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(assistant).not.toBeVisible();
    });
    await launch(async (app, page) => {
      await open(page).click();
      const input = page.getByTestId("message-body");
      await expect(input).toBeEnabled({ timeout: 12_000 });
      await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await page.locator(".nav-conv-row.active").hover();
      await page.getByRole("button", {name: "置顶对话 默认对话"}).click();
      await expect(page.locator(".nav-conv-row.active")).toHaveAttribute("data-pinned", "true");
      await input.fill("默认对话的另一份草稿");
      await page.getByRole("button", {name: "新建", exact: true}).click({timeout: 5_000});
      await expect(page.locator(".nav-conv-row.active .nav-conv-title")).toHaveText("新对话");
      await expect(input).toHaveValue("");
      await expect(page.locator(".nav-conv-row:not(.active) .nav-conv-main")).toHaveAccessibleDescription(/已置顶，.*有未发送的草稿/);
      await page.route("**/api/messages", route => route.abort("failed"), { times: 1 });
      await input.fill("还没有送达的消息");
      await input.press("Enter");
      await expect(page.getByRole("button", { name: "重试", exact: true })).toBeVisible();
      await input.fill("退出前刚输入的草稿");
      const pending = await page.evaluate(() => window.desktopAPI!.quit.request({ intent: "cancelAndExit" }));
      assert.equal(pending.ok, false);
      assert.equal(pending.code, "DESKTOP_UNCONFIRMED_MESSAGES");
      assert.match(pending.message ?? "", /1 条消息未确认保存/);
      await expect(input).toHaveValue("退出前刚输入的草稿");
      await expect(page.getByTestId("pending-message")).toContainText("还没有送达的消息");
      assert.equal((await watchStatus(page, endpoint)).status, "watching");
      await expect.poll(async () => (await watchStatus(page)).lastCheckedAt).toBeTruthy();
      const minimized = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized());
      // A Windows test session can launch Electron minimized. Establish a visible
      // starting state before checking that cancellation leaves the window alone.
      if (await minimized()) {
        t.diagnostic("Restoring the already minimized test window before exercising Cancel");
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
        await expect.poll(minimized).toBe(false);
      }
      assert.deepEqual(await closeWhileWatching(app, "cancel"), ["助手正在跟进"]);
      assert.equal(await minimized(), false);
      assert.deepEqual(await closeWhileWatching(app, "minimize"), ["助手正在跟进"]);
      await expect.poll(minimized).toBe(true);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
      await expect.poll(minimized).toBe(false);
      assert.equal((await watchStatus(page)).status, "watching");
      assert.deepEqual(await closeWhileWatching(app, "keep-draft"), ["助手正在跟进", "仍有消息未确认保存"]);
      await expect(page.getByTestId("pending-message")).toContainText("还没有送达的消息");
      assert.equal((await watchStatus(page)).status, "watching");
      assert.equal(mockCalls, 1);
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async (...args: unknown[]) => {
          const options = args[args.length - 1] as Electron.MessageBoxOptions;
          const canDiscard = options.title === "仍有消息未确认保存" && options.defaultId === 0 &&
            options.cancelId === 0 && options.buttons?.[1] === "放弃未保存内容并退出";
          const pause = options.title === "助手正在跟进" && options.buttons?.[1] === "暂停跟进并退出";
          return { response: canDiscard || pause ? 1 : 0, checkboxChecked: false };
        };
      });
      // Do not wait for a debounce, close the window immediately after the last click.
      await page.getByRole("button", { name: "应用设置", exact: true }).click();
      await page.getByRole("tab", { name: "外观", exact: true }).click();
      await page.getByRole("button", { name: "浅色", exact: true }).click();
      await page.getByRole("button", { name: "舒展", exact: true }).click();
    });
    // A different chat advances while the app is closed. A recency sort alone
    // would resume the wrong conversation, hiding the unsent text.
    const store = WorkspaceStore.open(project);
    try {
      store.sendMessage({author: "owner", conversationId: "default", body: "另一会话有新进展"});
      assert.equal(store.listConversations()[0].id, "default");
    } finally {
      store.close();
    }
    await launch(async (app, page) => {
      const input = page.getByTestId("message-body");
      await expect(input).toHaveValue("退出前刚输入的草稿", { timeout: 15_000 });
      const paused = await watchStatus(page);
      assert.equal(paused.status, "paused");
      assert.match(paused.summary, /重新打开项目后可继续/);
      assert.equal((await watchStatus(page, endpoint, paused)).status, "watching");
      const first = page.locator(".nav-conv-row").first();
      await expect(first).toHaveAttribute("data-pinned", "true");
      await expect(first).toHaveAttribute("data-unread", "1");
      await expect(first.locator(".nav-conv-main")).toHaveAccessibleDescription(/已置顶，.*有未发送的草稿，1 条新消息/);
      await expect(page.locator("html")).toHaveAttribute("data-density", "comfortable");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      const restored = await page.evaluate(async () => {
        const api = window.desktopAPI!;
        const invalid = { theme: "dark", density: "compact", inspectorOpen: false, body: "forbidden" } as const;
        const rejected = await api.saveAppearance!(invalid);
        const boot = await api.bootstrap();
        return {
          rejected: rejected.code,
          appearance: "appearance" in boot ? boot.appearance : null,
          browserStorage: ["pa_density", "pa_theme", "pao-inspector-open-v2"].map(key => localStorage.getItem(key)),
        };
      });
      assert.deepEqual(restored, {
        rejected: "DESKTOP_INVALID_INPUT",
        appearance: { density: "comfortable", theme: "light", inspectorOpen: true },
        browserStorage: [null, null, null],
      });
      // Simulate a newer on-disk revision through the same guarded desktop API.
      const changed = await page.evaluate(async () => {
        const api = window.desktopAPI!;
        const boot = await api.bootstrap();
        if (!("sessionToken" in boot)) throw new Error("Desktop session unavailable");
        const state = await fetch("/api/state", { headers: { "x-pa-token": boot.sessionToken } });
        const { workspaceBinding } = await state.json();
        const navigation = await api.recent.resume!();
        if (!navigation.conversationId || navigation.conversationId === "default") throw new Error("Wrong resumed conversation");
        const invalid = await api.recent.record({path: workspaceBinding.root, projectId: "another-project",
          viewer: "owner", conversationId: "default"});
        if (invalid.ok || invalid.code !== "DESKTOP_WORKSPACE_MISMATCH") throw new Error("Cross-project selection accepted");
        const marksScope = {workspaceRoot: workspaceBinding.root, projectId: workspaceBinding.projectId, viewer: "fixture"};
        const write = (count: number) => api.recent.marks!({ ...marksScope, marks: { pins: [], seen: [["default", count]] } });
        await Promise.all([write(1), write(2), write(3)]);
        if ((await api.recent.marks!(marksScope)).marks?.seen[0]?.[1] !== 3) throw new Error("Stale IPC write");
        if ((await api.recent.marks!({ ...marksScope, projectId: "other" })).ok) throw new Error("Wrong project");
        const scope = { workspaceRoot: workspaceBinding.root, projectId: workspaceBinding.projectId,
          conversationId: navigation.conversationId, viewer: "owner" };
        const current = await api.draft.read(scope);
        return api.draft.write({ ...scope, expectedRevision: current.data!.revision, body: "其他窗口的新草稿",
          selectedRoleIds: [], hadAttachments: false });
      });
      assert.equal(changed.ok, true);
      await input.fill("发生冲突后仍须保留的输入");
      const result = await page.evaluate(() => window.desktopAPI!.quit.request({ intent: "cancelAndExit" }));
      assert.equal(result.ok, false);
      assert.equal(result.code, "DESKTOP_DRAFT_SAVE_FAILED");
      await expect(input).toHaveValue("发生冲突后仍须保留的输入");
      // Only consent to discarding the transient test draft, never to a forced service shutdown.
      await app.evaluate(({ dialog }) => {
        dialog.showMessageBox = async (...args: unknown[]) => {
          const options = args[args.length - 1] as Electron.MessageBoxOptions;
          return { response: options.title === "草稿保存失败" ? 1 : 0, checkboxChecked: false };
        };
      });
    }, true);
    await launch(async (_, page) => {
      await expect(page.getByTestId("message-body")).toBeEnabled({ timeout: 15_000 });
      const afterQuit = await watchStatus(page);
      assert.equal(afterQuit.status, "paused");
      assert.match(afterQuit.summary, /重新打开项目后可继续/);
      assert.equal(mockCalls, 1, "minimizing, pausing and resuming an idle watch must not trigger another model request");
    });
    await launch(async (_, page) => {
      await expect(open(page)).toBeVisible({ timeout: 12_000 });
      const url = page.url();
      const projectA = join(tmp, "拖入项目 A");
      const projectB = join(tmp, "拖入项目 B");
      const file = join(tmp, "drop-note.txt");
      mkdirSync(projectA);
      mkdirSync(projectB);
      writeFileSync(file, "test");
      const session = await page.context().newCDPSession(page);
      const drop = async (files: string[], target = ".workspace-welcome", urlOnly = false) => {
        const rect = await page.locator(target).boundingBox();
        assert(rect);
        const data = { files, dragOperationsMask: 1,
          items: urlOnly ? [{ mimeType: "text/uri-list", data: "https://example.invalid" }] : [] };
        for (const type of ["dragEnter", "dragOver", "drop"] as const) {
          await session.send("Input.dispatchDragEvent", { type, data, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
        }
      };
      let opens = 0;
      page.on("request", req => { if (req.method() === "POST" && req.url().endsWith("/api/workspace")) opens++; });
      await drop([], ".workspace-welcome", true);
      await drop([projectA, projectB]);
      await expect(page.locator(".welcome-note")).toContainText("请只拖入");
      await drop([file]);
      await expect(page.locator(".welcome-note")).toContainText("请拖入一个本地");
      assert.equal(page.url(), url);
      assert.equal(opens, 0);
      assert.deepEqual(readdirSync(projectA), []);
      assert.deepEqual(readdirSync(projectB), []);
      await drop([projectA]);
      await expect(page.getByTestId("message-body")).toBeEnabled({ timeout: 12_000 });
      assert.equal(existsSync(join(projectA, ".personal-agent")), true);
      await drop([file], ".composer-editor");
      await expect(page.getByRole("button", { name: "移除附件 drop-note.txt" })).toBeVisible();
      await page.getByRole("button", { name: "移除附件 drop-note.txt" }).click();
      assert.equal(opens, 1);
      await session.detach();
    }, false, join(tmp, "drop-profile"));
  } finally {
    model.closeAllConnections();
    await new Promise<void>(resolve => model.close(() => resolve()));
  }
});
