import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { startServer } from "../../apps/local-server/http.ts";
import { LocalRunner } from "../../packages/execution/local-runner.ts";
import { RunQueue } from "../../packages/execution/run-queue.ts";
import { RunStore } from "../../packages/execution/run-store.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

async function urlFrom(child: ReturnType<typeof spawn>): Promise<string> {
  return new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
}

test("local run shows incremental logs and persists after reload", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "run-browser-"));
  const store = WorkspaceStore.initialize(project, "Run workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task = store.createDraftTask("Run task");
  store.createDraftRound(task.id, "round-001");
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "run-token", PA_BUILD_DIR: resolve(build),
      PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await urlFrom(child);
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "run-token"));
    await page.goto(url);
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await page.getByLabel("run-task").selectOption({ label: "Run task" });
    await page.getByLabel("run-round").selectOption({ label: "round-001" });
    await page.getByRole("button", { name: "启动本地诊断" }).click();
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByLabel("run-logs")).toContainText('"step":"complete"', { timeout: 10_000 });
    await expect(page.getByText(/succeeded/)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/exit 0/)).toBeVisible();
    const snapshot = () => {
      const opened = WorkspaceStore.open(project);
      const rows = {
        tasks: opened.db.prepare("SELECT * FROM tasks ORDER BY created_at, id").all(),
        rounds: opened.db.prepare("SELECT * FROM rounds ORDER BY created_at, id").all(),
        runs: opened.db.prepare("SELECT * FROM runs ORDER BY created_at, id").all(),
      };
      opened.close();
      const files: Record<string, string> = {};
      const walk = (directory: string) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const full = join(directory, entry.name);
          if (entry.isDirectory()) walk(full);
          else files[full.slice(project.length)] = createHash("sha256").update(readFileSync(full)).digest("hex");
        }
      };
      walk(join(project, ".personal-agent", "runs"));
      return { rows, files };
    };
    const beforeReload = snapshot();
    expect(beforeReload.rows.tasks.length).toBeGreaterThan(0);
    expect(beforeReload.rows.rounds.length).toBeGreaterThan(0);
    expect(beforeReload.rows.runs.length).toBeGreaterThan(0);
    const runRow = beforeReload.rows.runs[0] as { id: string; task_id: string; round_id: string; command_path: string; result_path: string };
    expect(beforeReload.rows.tasks.some((task) => (task as { id: string }).id === runRow.task_id)).toBe(true);
    expect(beforeReload.rows.rounds.some((round) => {
      const row = round as { id: string; task_id: string };
      return row.id === runRow.round_id && row.task_id === runRow.task_id;
    })).toBe(true);
    const normalize = (value: string) => value.replace(/\//g, "\\");
    const commandName = runRow.command_path.split(/[\\/]/).at(-1) ?? "";
    const resultName = runRow.result_path.split(/[\\/]/).at(-1) ?? "";
    const keys = Object.keys(beforeReload.files).map(normalize);
    expect(keys.some((path) => path.endsWith(commandName) && path.includes(runRow.id))).toBe(true);
    expect(keys.some((path) => path.endsWith(resultName) && path.includes(runRow.id))).toBe(true);
    const command = JSON.parse(readFileSync(resolve(join(project, ".personal-agent"), runRow.command_path), "utf8")) as {
      runId: string; argv: string[];
    };
    const result = JSON.parse(readFileSync(resolve(join(project, ".personal-agent"), runRow.result_path), "utf8")) as {
      runId: string; state: string;
    };
    expect(command.runId).toBe(runRow.id);
    expect(command.argv).toContain(task.id);
    expect(command.argv).toContain(runRow.round_id);
    expect(result.runId).toBe(runRow.id);
    expect(result.state).toBe("succeeded");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Run workspace" })).toBeVisible();
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await expect(page.getByText(/succeeded/)).toBeVisible();
    const afterReload = snapshot();
    expect(afterReload).toEqual(beforeReload);
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("late logs from a previous completed run do not overwrite the new selection", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "run-switch-"));
  const store = WorkspaceStore.initialize(project, "Switch workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task1 = store.createDraftTask("Task one");
  const round1 = store.createDraftRound(task1.id, "round-001");
  const task2 = store.createDraftTask("Task two");
  const round2 = store.createDraftRound(task2.id, "round-001");
  const runs = new RunStore(store);
  const runner = new LocalRunner(store, runs, { timeoutMs: 10_000 });
  const run1 = runs.create({ taskId: task1.id, roundId: round1.id,
    backend: "local-diagnostic", requestId: "run-one" });
  runner.start(run1);
  for (let index = 0; index < 100 && runs.get(run1.id).state !== "succeeded"; index += 1) {
    await new Promise((delay) => setTimeout(delay, 20));
  }
  const run2 = runs.create({ taskId: task2.id, roundId: round2.id,
    backend: "local-diagnostic", requestId: "run-two" });
  runner.start(run2);
  for (let index = 0; index < 100 && runs.get(run2.id).state !== "succeeded"; index += 1) {
    await new Promise((delay) => setTimeout(delay, 20));
  }
  const server = await startServer({ store, runs, runner }, {
    token: "switch-token", staticDir: resolve(build),
  });
  expect(runs.get(run1.id).state).toBe("succeeded");
  expect(runs.get(run2.id).state).toBe("succeeded");
  try {
    await page.addInitScript(() => {
      localStorage.setItem("pa_token", "switch-token");
      const marker = { stale: false, failed: false, parsed: [] as string[] };
      const originalJson = Response.prototype.json;
      Response.prototype.json = function trackedJson(this: Response) {
        return originalJson.call(this).then((value) => {
          marker.parsed.push(this.url);
          return value;
        });
      };
      new MutationObserver(() => {
        if (document.body.innerText.includes("STALE_OLD_LOG")) marker.stale = true;
        if (document.querySelector('[aria-label="run-detail"]')?.textContent?.includes("failed")) marker.failed = true;
      }).observe(document, { subtree: true, childList: true, characterData: true });
      (window as unknown as { __staleSeen: () => { stale: boolean; failed: boolean } }).__staleSeen = () => marker;
      (window as unknown as { __parsed: () => string[] }).__parsed = () => marker.parsed;
    });
    let releaseLogs!: () => void;
    const logGate = new Promise<void>((release) => { releaseLogs = release; });
    let oldHit = false;
    let oldCompleted = false;
    await page.route(new RegExp(`/api/runs/${run1.id}/logs`), async (route) => {
      oldHit = true;
      const response = await route.fetch();
      const data = await response.json() as { bytes_base64: string };
      const text = Buffer.from(data.bytes_base64, "base64").toString("utf8");
      data.bytes_base64 = Buffer.from(`${text}STALE_OLD_LOG\n`).toString("base64");
      await logGate;
      await route.fulfill({ response, json: data });
      oldCompleted = true;
    });
    let releaseState!: () => void;
    const stateGate = new Promise<void>((release) => { releaseState = release; });
    let stateHit = false;
    let stateCompleted = false;
    await page.route(new RegExp("/api/runs$"), async (route) => {
      if (!stateHit) {
        stateHit = true;
        const response = await route.fetch();
        const data = await response.json() as Array<{ id: string; state: string }>;
        const stale = data.find((item) => item.id === run2.id);
        if (stale) stale.state = "failed";
        await stateGate;
        await route.fulfill({ response, json: data });
        stateCompleted = true;
      } else {
        await route.continue();
      }
    });
    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await page.getByRole("button", { name: run1.id.slice(0, 8) }).click();
    await expect.poll(() => oldHit, { timeout: 5_000 }).toBe(true);
    await expect.poll(() => stateHit, { timeout: 5_000 }).toBe(true);
    await page.getByRole("button", { name: run2.id.slice(0, 8) }).click();
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByLabel("run-detail")).toContainText(run2.id.slice(0, 8));
    await expect(page.getByLabel("run-detail")).toContainText("succeeded");
    const stateParsedBefore = await page.evaluate(() => (window as unknown as { __parsed: () => string[] }).__parsed()
      .filter((url) => /\/api\/runs$/.test(url)).length);
    releaseState();
    await page.waitForFunction((count) => (window as unknown as { __parsed: () => string[] }).__parsed()
      .filter((url) => /\/api\/runs$/.test(url)).length > count, stateParsedBefore);
    await expect.poll(() => stateCompleted, { timeout: 5_000 }).toBe(true);
    await page.evaluate(() => new Promise<void>((resolveFrame) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()));
    }));
    expect(await page.evaluate(() => (window as unknown as { __staleSeen: () => { failed: boolean } }).__staleSeen().failed)).toBe(false);
    await expect(page.getByLabel("run-detail")).toContainText("succeeded");
    const logParsedBefore = await page.evaluate((runId) => (window as unknown as { __parsed: () => string[] }).__parsed()
      .filter((url) => url.includes(`/api/runs/${runId}/logs`)).length, run1.id);
    releaseLogs();
    await page.waitForFunction(({ runId, count }) => (window as unknown as { __parsed: () => string[] }).__parsed()
      .filter((url) => url.includes(`/api/runs/${runId}/logs`)).length > count, { runId: run1.id, count: logParsedBefore });
    await expect.poll(() => oldCompleted, { timeout: 5_000 }).toBe(true);
    await page.evaluate(() => new Promise<void>((resolveFrame) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()));
    }));
    expect(await page.evaluate(() => (window as unknown as { __staleSeen: () => { stale: boolean } }).__staleSeen().stale)).toBe(false);
    await expect(page.getByLabel("run-logs")).toContainText(task2.id, { timeout: 5_000 });
    await expect(page.getByLabel("run-logs")).not.toContainText(task1.id);
    expect(await page.evaluate(() => {
      const seen = (window as unknown as { __staleSeen: () => { stale: boolean; failed: boolean } }).__staleSeen();
      return { stale: seen.stale, failed: seen.failed };
    })).toEqual({ stale: false, failed: false });
  } finally {
    await server.close();
    await runner.close();
    store.close();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("keyboard reaches task, round, Run, unknown and cancel controls with visible focus", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "run-keyboard-"));
  const store = WorkspaceStore.initialize(project, "Keyboard workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task = store.createDraftTask("Keyboard task");
  const round = store.createDraftRound(task.id, "round-001");
  const runs = new RunStore(store);
  const runner = new LocalRunner(store, runs, {
    extraEnv: { PA_DIAGNOSTIC_MODE: "slow" }, timeoutMs: 10_000,
  });
  const unknown = runs.create({ taskId: task.id, roundId: round.id,
    backend: "local-diagnostic", requestId: "keyboard-unknown" });
  store.db.prepare("UPDATE runs SET state = 'interrupted_unknown' WHERE id = ?").run(unknown.id);
  const running = runs.create({ taskId: task.id, roundId: round.id,
    backend: "local-diagnostic", requestId: "keyboard-running",
    acknowledgeUnknownRunId: unknown.id });
  runner.start(running);
  const server = await startServer({ store, runs, runner }, {
    token: "keyboard-token", staticDir: resolve(build),
  });
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "keyboard-token"));
    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    const collectTabs = async (startEl: import("@playwright/test").Locator) => {
      await startEl.focus();
      const list: string[] = [];
      for (let index = 0; index < 30; index += 1) {
        await page.keyboard.press("Tab");
        const info = await page.evaluate(() => {
          const element = document.activeElement as HTMLElement | null;
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return {
            name: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
            outline: style.outlineStyle !== "none",
            hit: hit === element || element.contains(hit),
            inside: rect.left >= 0 && rect.right <= window.innerWidth,
            body: element === document.body,
          };
        });
        if (!info || info.body) break;
        if (!info.outline || !info.hit || !info.inside) {
          throw new Error(`focus not visible or covered: ${JSON.stringify(info)}`);
        }
        list.push(info.name);
      }
      return list;
    };
    await page.getByRole("tab", { name: "任务流程", exact: true }).click();
    const reachedTasks = await collectTabs(page.getByRole("tab", { name: "任务流程", exact: true }));
    expect(reachedTasks).toEqual(expect.arrayContaining(["task-title", "round-task", "round-title"]));
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    const reachedQueue = await collectTabs(page.locator("summary", { hasText: "开发者诊断与上下文账本" }));
    expect(reachedQueue).toEqual(expect.arrayContaining([
      "run-task", "run-round", "acknowledge-unknown", "启动本地诊断", "取消",
    ]));
  } finally {
    await server.close();
    await runner.close();
    store.close();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("U09 keyboard settings chain, conditional Run actions and focus bounds across 1024/736/375/320 widths", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "run-u09-chain-"));
  const store = WorkspaceStore.initialize(project, "U09 chain workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
  ]);
  const seedTask1 = store.createDraftTask("Seed task A");
  const seedRound1 = store.createDraftRound(seedTask1.id, "round-a1");
  const seedTask2 = store.createDraftTask("Seed task B");
  const seedRound2 = store.createDraftRound(seedTask2.id, "round-b1");
  const runs = new RunStore(store);
  const fastRunner = new LocalRunner(store, runs, { timeoutMs: 10_000 });
  const histRun1 = runs.create({ taskId: seedTask1.id, roundId: seedRound1.id,
    backend: "local-diagnostic", requestId: "hist-run-1" });
  fastRunner.start(histRun1);
  for (let index = 0; index < 100 && runs.get(histRun1.id).state !== "succeeded"; index += 1) {
    await new Promise((delay) => setTimeout(delay, 20));
  }
  const histRun2 = runs.create({ taskId: seedTask2.id, roundId: seedRound2.id,
    backend: "local-diagnostic", requestId: "hist-run-2" });
  fastRunner.start(histRun2);
  for (let index = 0; index < 100 && runs.get(histRun2.id).state !== "succeeded"; index += 1) {
    await new Promise((delay) => setTimeout(delay, 20));
  }
  await fastRunner.close();

  const runner = new LocalRunner(store, runs, {
    extraEnv: { PA_DIAGNOSTIC_MODE: "slow" }, timeoutMs: 15_000,
  });
  const server = await startServer({ store, runs, runner }, {
    token: "u09-chain-token", staticDir: resolve(build),
  });

  const assertActiveFocusBounds = async (expectedLabelOrText: string) => {
    const info = await page.evaluate((expected) => {
      const element = document.activeElement as HTMLElement | null;
      if (!element || element === document.body) return { ok: false, reason: "no activeElement" };
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const label = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
      const hasFocusStyle =
        (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) ||
        style.boxShadow !== "none";
      const inViewport =
        rect.width > 0 && rect.height > 0 &&
        rect.left >= 0 && rect.right <= window.innerWidth &&
        rect.top >= 0 && rect.bottom <= window.innerHeight;
      let inScrollContainers = true;
      let parent = element.parentElement;
      while (parent && parent !== document.body && parent !== document.documentElement) {
        const ps = getComputedStyle(parent);
        if (/(auto|scroll|hidden)/.test(`${ps.overflow}${ps.overflowX}${ps.overflowY}`)) {
          const pr = parent.getBoundingClientRect();
          if (rect.left < pr.left - 1 || rect.right > pr.right + 1 ||
              rect.top < pr.top - 1 || rect.bottom > pr.bottom + 1) {
            inScrollContainers = false;
            break;
          }
        }
        parent = parent.parentElement;
      }
      const insetX = Math.min(2, Math.max(0.5, rect.width / 4));
      const insetY = Math.min(2, Math.max(0.5, rect.height / 4));
      const pts: Array<[number, number]> = [
        [rect.left + rect.width / 2, rect.top + rect.height / 2],
        [rect.left + insetX, rect.top + rect.height / 2],
        [rect.right - insetX, rect.top + rect.height / 2],
        [rect.left + rect.width / 2, rect.top + insetY],
        [rect.left + rect.width / 2, rect.bottom - insetY],
      ];
      const hitAll = pts.every(([x, y]) => {
        const h = document.elementFromPoint(x, y);
        return Boolean(h && (h === element || element.contains(h) || h.contains(element)));
      });
      const overflowOk = document.documentElement.scrollWidth <= window.innerWidth;
      const matches = label === expected || label.includes(expected);
      return {
        ok: matches && hasFocusStyle && inViewport && inScrollContainers && hitAll && overflowOk,
        label, expected, hasFocusStyle, inViewport, inScrollContainers, hitAll, overflowOk,
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        vw: window.innerWidth, vh: window.innerHeight,
      };
    }, expectedLabelOrText);
    expect(info, `focus bounds failed for ${expectedLabelOrText}: ${JSON.stringify(info)}`).toMatchObject({ ok: true });
  };

  const tabUntil = async (expectedLabelOrText: string, maxTabs = 35) => {
    for (let step = 0; step < maxTabs; step += 1) {
      const current = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return "";
        return el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "";
      });
      if (current === expectedLabelOrText || (current && current.includes(expectedLabelOrText))) {
        await assertActiveFocusBounds(expectedLabelOrText);
        return;
      }
      await page.keyboard.press("Tab");
    }
    throw new Error(`Could not Tab to ${expectedLabelOrText}`);
  };

  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "u09-chain-token"));
    await page.goto(server.url);
    await expect(page.getByRole("heading", { name: "U09 chain workspace" })).toBeVisible();

    for (const width of [1024, 736, 375, 320]) {
      await page.setViewportSize({ width, height: 720 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      const unknownSeed = runs.create({
        taskId: seedTask1.id, roundId: seedRound1.id,
        backend: "local-diagnostic", requestId: `unknown-seed-${width}`,
      });
      store.db.prepare("UPDATE runs SET state = 'interrupted_unknown' WHERE id = ?").run(unknownSeed.id);

      const draftPrefix = `draft-${width}`;
      await page.getByTestId("message-body").focus();
      await assertActiveFocusBounds("输入消息");
      await page.getByTestId("message-body").fill("");
      await page.keyboard.type(draftPrefix);
      await expect(page.getByTestId("message-body")).toHaveValue(draftPrefix);

      await page.keyboard.press("Shift+Tab");
      const activeBeforeSettings = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return el?.getAttribute("aria-label") ?? el?.textContent?.trim() ?? "";
      });
      if (activeBeforeSettings !== "群设置") {
        await page.getByRole("button", { name: "群设置" }).focus();
        await assertActiveFocusBounds("群设置");
      } else {
        await assertActiveFocusBounds("群设置");
      }
      await page.keyboard.press("Enter");
      await expect(page.getByRole("region", { name: "group-settings" }).or(page.locator("aside.settings"))).toBeVisible();

      await page.getByRole("button", { name: "关闭 (Esc)" }).focus();
      await assertActiveFocusBounds("关闭 (Esc)");

      await tabUntil("role-name");
      const roleName = `Role-${width}`;
      await page.keyboard.type(roleName);
      await tabUntil("role-kind");
      await page.keyboard.press("ArrowDown");
      await tabUntil("role-agent");
      await page.keyboard.press("ArrowDown");
      const selectedAgent = await page.getByLabel("role-agent").inputValue();
      expect(selectedAgent).not.toBe("none");
      await tabUntil("添加角色");
      await page.keyboard.press("Enter");
      const addedRoleRow = page.locator('[data-testid^="member-row-"]').filter({ hasText: roleName });
      await expect(addedRoleRow).toContainText("审核");
      await expect(addedRoleRow).toContainText(selectedAgent);

      await page.getByRole("tab", { name: "任务流程", exact: true }).click();
      await tabUntil("task-title");
      const taskTitle = `Task-${width}`;
      await page.keyboard.type(taskTitle);
      await tabUntil("创建草稿任务");
      await page.keyboard.press("Enter");
      await expect(page.locator(".task-spine")).toContainText(taskTitle);
      const createdTask = store.db.prepare("SELECT id, title FROM tasks WHERE title = ?").get(taskTitle) as { id: string; title: string } | undefined;
      expect(createdTask?.id).toBeTruthy();

      await tabUntil("round-task");
      while ((await page.getByLabel("round-task").inputValue()) !== createdTask!.id) {
        await page.keyboard.press("ArrowDown");
      }
      await expect(page.getByLabel("round-task")).toHaveValue(createdTask!.id);

      await tabUntil("round-title");
      const roundTitle = `round-${width}`;
      await page.keyboard.type(roundTitle);
      await tabUntil("创建 round");
      await page.keyboard.press("Enter");
      await page.locator(".task-node-btn", { hasText: taskTitle }).click();
      await expect(page.locator(".round-pick", { hasText: roundTitle })).toBeVisible();
      const createdRound = store.db.prepare("SELECT id, task_id, title FROM rounds WHERE task_id = ? AND title = ?")
        .get(createdTask!.id, roundTitle) as { id: string; task_id: string; title: string } | undefined;
      expect(createdRound?.task_id).toBe(createdTask!.id);

      await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
      await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
      await tabUntil("run-task");
      while ((await page.getByLabel("run-task").inputValue()) !== createdTask!.id) {
        await page.keyboard.press("ArrowDown");
      }
      await expect(page.getByLabel("run-task")).toHaveValue(createdTask!.id);

      await tabUntil("run-round");
      while ((await page.getByLabel("run-round").inputValue()) !== createdRound!.id) {
        await page.keyboard.press("ArrowDown");
      }
      await expect(page.getByLabel("run-round")).toHaveValue(createdRound!.id);

      await tabUntil("acknowledge-unknown");
      if (!(await page.getByLabel("acknowledge-unknown").isChecked())) {
        await page.keyboard.press("Space");
      } else {
        await page.keyboard.press("Space");
        await expect(page.getByLabel("acknowledge-unknown")).not.toBeChecked();
        await page.keyboard.press("Space");
      }
      await expect(page.getByLabel("acknowledge-unknown")).toBeChecked();

      await tabUntil("启动本地诊断");
      await page.keyboard.press("Enter");
      await expect.poll(() => {
        const row = store.db.prepare("SELECT id, state, task_id, round_id FROM runs WHERE task_id = ? AND round_id = ? ORDER BY created_at DESC LIMIT 1")
          .get(createdTask!.id, createdRound!.id) as { id: string; state: string; task_id: string; round_id: string } | undefined;
        return row && ["starting", "running"].includes(row.state) ? row.id : "";
      }, { timeout: 5_000 }).not.toBe("");
      const startedRun = store.db.prepare("SELECT id, state, task_id, round_id FROM runs WHERE task_id = ? AND round_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(createdTask!.id, createdRound!.id) as { id: string; state: string; task_id: string; round_id: string };
      expect(startedRun.task_id).toBe(createdTask!.id);
      expect(startedRun.round_id).toBe(createdRound!.id);
      expect(runs.get(unknownSeed.id).state).toBe("interrupted_unknown");

      await tabUntil(startedRun.id.slice(0, 8));
      await tabUntil("取消");
      const cancelRunsSameItem = await page.evaluate((shortId) => {
        const el = document.activeElement as HTMLElement | null;
        return Boolean(el && el.closest("li")?.textContent?.includes(shortId));
      }, startedRun.id.slice(0, 8));
      expect(cancelRunsSameItem).toBe(true);
      await page.keyboard.press("Enter");
      await expect.poll(() => runs.get(startedRun.id).state, { timeout: 10_000 }).toBe("cancelled");
      await expect(page.locator("aside.settings")).toContainText(`${startedRun.id.slice(0, 8)} cancelled`, { timeout: 10_000 });

      const targetHist = width % 2 === 0 ? histRun1 : histRun2;
      const targetSeedTask = width % 2 === 0 ? seedTask1 : seedTask2;
      await page.getByLabel("run-round").focus();
      await tabUntil(targetHist.id.slice(0, 8));
      await page.keyboard.press("Enter");

      await page.getByRole("button", { name: "关闭 (Esc)" }).focus();
      await assertActiveFocusBounds("关闭 (Esc)");
      await page.keyboard.press("Enter");
      await expect(page.locator("aside.settings")).toHaveCount(0);

      await expect(page.getByLabel("run-detail")).toContainText(targetHist.id.slice(0, 8));
      await expect(page.getByLabel("run-logs")).toContainText(targetSeedTask.id, { timeout: 5_000 });

      await page.getByTestId("message-body").focus();
      await assertActiveFocusBounds("输入消息");
      await expect(page.getByTestId("message-body")).toHaveValue(draftPrefix);
      await page.keyboard.type(`-continued`);
      await expect(page.getByTestId("message-body")).toHaveValue(`${draftPrefix}-continued`);
    }
  } finally {
    await server.close();
    await runner.close();
    store.close();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("unknown result requires acknowledgement before a new diagnostic", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "run-unknown-"));
  const store = WorkspaceStore.initialize(project, "Unknown workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task = store.createDraftTask("Unknown task");
  const round = store.createDraftRound(task.id, "round-001");
  const runs = new RunStore(store);
  const unknown = runs.create({ taskId: task.id, roundId: round.id,
    backend: "local-diagnostic", requestId: "unknown-seed" });
  store.db.prepare("UPDATE runs SET state = 'interrupted_unknown' WHERE id = ?").run(unknown.id);
  const runner = new LocalRunner(store, runs);
  const server = await startServer({ store, runs, runner }, {
    token: "unknown-token", staticDir: resolve(build),
  });
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "unknown-token"));
    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await expect(page.getByLabel("acknowledge-unknown")).toBeVisible();
    await expect(page.getByText(/interrupted_unknown/)).toBeVisible();
    const rejected = await page.evaluate(async ({ taskId, roundId }) => {
      const response = await fetch("/api/runs", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pa-token": "unknown-token" },
        body: JSON.stringify({ taskId, roundId,
          backend: "local-diagnostic", requestId: "no-ack" }),
      });
      const runs = await fetch("/api/runs", { headers: { "x-pa-token": "unknown-token" } });
      const docs = await runs.json() as Array<unknown>;
      return { status: response.status, count: docs.length };
    }, { taskId: task.id, roundId: round.id });
    expect(rejected.status).not.toBe(201);
    expect(rejected.count).toBe(1);
    await page.getByLabel("acknowledge-unknown").check();
    await page.getByLabel("run-task").selectOption({ label: "Unknown task" });
    await page.getByLabel("run-round").selectOption({ label: "round-001" });
    await page.getByRole("button", { name: "启动本地诊断" }).click();
    await expect(page.getByText(/interrupted_unknown/)).toBeVisible();
    const states = await page.evaluate(async () => {
      const response = await fetch("/api/runs", { headers: { "x-pa-token": "unknown-token" } });
      const docs = await response.json() as Array<{ state: string }>;
      return docs.map((item) => item.state);
    });
    expect(states).toContain("interrupted_unknown");
    expect(states.length).toBe(2);
  } finally {
    await server.close();
    await runner.close();
    store.close();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("cancel converges to the real terminal state without reload", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "run-cancel-"));
  const store = WorkspaceStore.initialize(project, "Cancel workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task = store.createDraftTask("Cancel task");
  store.createDraftRound(task.id, "round-001");
  const runs = new RunStore(store);
  const runner = new LocalRunner(store, runs, {
    extraEnv: { PA_DIAGNOSTIC_MODE: "slow" }, timeoutMs: 10_000,
  });
  const server = await startServer({ store, runs, runner }, {
    token: "cancel-token", staticDir: resolve(build),
  });
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "cancel-token"));
    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await page.getByLabel("run-task").selectOption({ label: "Cancel task" });
    await page.getByLabel("run-round").selectOption({ label: "round-001" });
    await page.getByRole("button", { name: "启动本地诊断" }).click();
    await page.getByRole("button", { name: "取消" }).click();
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByText(/cancelled/)).toBeVisible({ timeout: 10_000 });
  } finally {
    await server.close();
    await runner.close();
    store.close();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("queue workflow persists queued state across reload and dispatches explicitly to terminal", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "run-queue-ui-"));
  const store = WorkspaceStore.initialize(project, "Queue UI workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task = store.createDraftTask("UI Queue Task");
  store.createDraftRound(task.id, "round-ui-1");
  const queue = new RunQueue(store);
  const server = await startServer({ store, queue }, {
    token: "queue-ui-token", staticDir: resolve(build),
  });
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "queue-ui-token"));
    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.getByLabel("queue-task").selectOption({ label: "UI Queue Task" });
    await page.getByLabel("queue-round").selectOption({ index: 1 });
    await page.getByRole("button", { name: "加入执行队列" }).click();
    await expect(page.getByTestId("queue-job").first()).toContainText("排队中");

    await page.reload();
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await expect(page.getByTestId("queue-job").first()).toContainText("排队中");

    await page.getByRole("button", { name: "执行下一项", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("queue-job").first()).toContainText("已完成", { timeout: 10_000 });
  } finally {
    await server.close();
    await queue.close();
    store.close();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
