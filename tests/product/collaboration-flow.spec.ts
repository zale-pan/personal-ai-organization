import { expect, test } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

const FIXTURE_SERVER = resolve("tests/product/fixtures/codex-app-server.ts");

test("CO12: PlanCard keyboard approval via Tab/Enter, handoff notice, responsive viewports & focus restoration", async ({ page }) => {
  const { startServer } = await import(pathToFileURL(resolve("apps/local-server/http.ts")).href);
  const { CODEX_BACKEND_ID } = await import(pathToFileURL(resolve("packages/execution/codex-protocol.ts")).href);
  const { createCandidate } = await import(pathToFileURL(resolve("packages/workspace/candidates.ts")).href);
  const { WorkspaceStore } = await import(pathToFileURL(resolve("packages/workspace/project-store.ts")).href);
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");

  const project = mkdtempSync(join(resolve(configured), "p3-e2e-"));
  const tracePath = join(project, "codex-e2e-trace.jsonl");
  writeFileSync(join(project, "app.ts"), "export const v = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(project, "P3 E2E Workspace", [
    { id: "impl", name: "Implementation", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const task = store.createDraftTask("E2E Task", "e2e-t1");
  const round = store.createDraftRound(task.id, "Round 1", "e2e-r1");
  const cand = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["app.ts"],
    exclusions: [],
    operationId: "e2e-c1",
  });
  store.sendMessage({ roleId: "impl", author: "user", body: "Initial user context", requestId: "e2e-m0" });

  const host: WorkspaceHost = {
    store,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "ready", tracePath],
      appServerArgs: [FIXTURE_SERVER, "ready", tracePath],
    },
  };
  const token = "p3-e2e-token";
  const server = await startServer(host, { token, staticDir: resolve(build) });

  try {
    await page.addInitScript((tok: string) => {
      localStorage.setItem("pa_token", tok);
    }, token);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(server.url);
    await expect(page.getByRole("heading", { name: "P3 E2E Workspace" })).toBeVisible();

    // Open GroupSettings, configure role combo, create draft plan & submit review, then close back to chat
    const settingsBtn = page.getByRole("button", { name: "群设置" });
    await settingsBtn.click();
    await expect(page.getByRole("button", { name: "关闭 (Esc)" })).toBeFocused();

    await page.getByLabel("collab-impl-role").selectOption("impl");
    await page.getByLabel("collab-review-role").selectOption("review");
    await page.getByRole("button", { name: "保存协作角色组合" }).click();
    await expect(page.locator("[aria-label='collaboration-settings'] .status-box").first()).toContainText("完成");

    await page.getByRole("tab", { name: "任务流程", exact: true }).click();
    await page.locator("summary", { hasText: "高级：手动发起讨论 / 草案" }).click();
    await page.getByLabel("disc-task").selectOption(task.id);
    await page.getByLabel("disc-round").selectOption(round.id);
    await page.getByLabel("disc-candidate").selectOption(cand.candidateId);
    await page.getByLabel("plan-title-input").fill("Keyboard Approved Plan");
    await page.getByLabel("plan-body-input").fill("Plan details verified in UI");
    await page.getByLabel("plan-paths-input").fill("app.ts");
    await page.getByLabel("plan-acceptance-input").fill("Run UI E2E");
    await page.getByRole("button", { name: "创建方案草案" }).click();

    const submitReviewBtn = page.getByLabel("group-settings").getByRole("button", { name: "提交独立审核" });
    await expect(submitReviewBtn).toBeVisible();
    await submitReviewBtn.click();

    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(settingsBtn).toBeFocused();

    const planCard = page.locator('[data-testid="plan-card"]').filter({ hasText: "Keyboard Approved Plan" });
    await expect(planCard).toBeVisible();
    const approveBtn = planCard.getByRole("button", { name: "批准方案" });
    await expect(approveBtn).toBeVisible({ timeout: 15_000 });

    // Responsive check across 375/768/1280/1440: zero horizontal overflow
    for (const vp of [
      { width: 375, height: 667 },
      { width: 768, height: 1024 },
      { width: 1280, height: 800 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflow).toBe(false);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Reach `批准方案` via real forward Tab from message-body within 100 Tabs and inspect focus ring
    await page.getByTestId("message-body").focus();
    let reached = false;
    for (let i = 0; i < 100; i += 1) {
      await page.keyboard.press("Tab");
      const isFocused = await approveBtn.evaluate((el) => document.activeElement === el);
      if (isFocused) {
        reached = true;
        break;
      }
    }
    expect(reached).toBe(true);

    const ring = await approveBtn.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        outlineStyle: style.outlineStyle,
        outlineWidth: parseFloat(style.outlineWidth || "0"),
        boxShadow: style.boxShadow,
      };
    });
    expect(
      (ring.outlineStyle !== "none" && ring.outlineWidth > 0) || ring.boxShadow !== "none",
    ).toBe(true);

    // Approve via real Enter key and verify approved-not-dispatched handoff notice
    await page.keyboard.press("Enter");
    await expect(planCard).toContainText("方案已批准");
    await expect(planCard).toContainText("待冻结派工至候选工作区");
    await expect(planCard.getByRole("button", { name: "冻结派工" })).toBeVisible();
  } finally {
    await server.close();
    await host.queue?.close();
    await host.codex?.close();
    store.close();
    rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("GroupSettings configures deepseek-harness member, keeps AGY disabled, and persists across reopen", async ({ page }) => {
  const { startServer } = await import(pathToFileURL(resolve("apps/local-server/http.ts")).href);
  const { CODEX_BACKEND_ID } = await import(pathToFileURL(resolve("packages/execution/codex-protocol.ts")).href);
  const { WorkspaceStore } = await import(pathToFileURL(resolve("packages/workspace/project-store.ts")).href);
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");

  const project = mkdtempSync(join(resolve(configured), "p2-dsh-ui-"));
  const tracePath = join(project, "codex-e2e-trace.jsonl");
  const dshTracePath = join(project, "dsh-e2e-trace.jsonl");
  const dshFixture = resolve("tests/product/fixtures/dsh-runtime.ts");
  writeFileSync(join(project, "app.ts"), "export const v = 1;\n", "utf8");

  const store = WorkspaceStore.initialize(project, "P2 DSH UI Workspace", [
    { id: "review", name: "Review", kind: "review", agentConfig: CODEX_BACKEND_ID },
  ]);
  const token = "p2-dsh-ui-token";
  const host: WorkspaceHost = {
    store,
    codexConfig: {
      executable: process.execPath,
      appServerArgs: [FIXTURE_SERVER, "ready", tracePath],
      versionArgs: [FIXTURE_SERVER, "--version", "ready"],
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
    },
    dshConfig: {
      executable: process.execPath,
      dshArgs: [dshFixture, "ready", dshTracePath],
    },
  };
  const server = await startServer(host, { token, staticDir: resolve(build) });
  try {
    await page.addInitScript((tok: string) => {
      localStorage.setItem("pa_token", tok);
    }, token);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    const settings = page.getByLabel("group-settings");
    await expect(settings).toBeVisible();

    // Verify AGY option is disabled when CLI is absent and status message is shown
    const agyOption = settings.locator('select[aria-label="role-agent"] option[value="agy"]');
    await expect(agyOption).toBeDisabled();
    await settings.locator("summary", { hasText: "高级：连接状态与底层会话" }).click();
    await expect(settings.getByTestId("agy-capability-status")).toContainText("不可用");

    await settings.getByLabel("role-name").fill("DSHUI");
    await settings.getByLabel("role-kind").selectOption("implementation");
    await settings.getByLabel("role-agent").selectOption("deepseek-harness");
    await expect(settings.locator('select[aria-label="role-model"] option[value="deepseek-v4"]')).toHaveCount(0);
    await expect(settings.locator('select[aria-label="role-effort"] option[value="medium"]')).toHaveCount(0);
    await settings.getByLabel("role-model").selectOption("deepseek-v4-flash");
    await settings.getByLabel("role-effort").selectOption("high");
    await settings.getByRole("button", { name: "添加角色" }).click();

    const dshRow = settings.locator('[data-testid^="member-row-"]').filter({ hasText: "DSHUI" });
    await expect(dshRow).toContainText("实施");
    await expect(dshRow).toContainText("deepseek-harness · deepseek-v4-flash / high");
    await dshRow.locator("summary", { hasText: "技术详情" }).click();
    await expect(dshRow).toContainText("v1");

    // Reopen page and confirm persistence, then edit effort to low (v2)
    await page.reload();
    await page.getByRole("button", { name: "群设置" }).click();
    const reopenedSettings = page.getByLabel("group-settings");
    const reopenedDshRow = reopenedSettings.locator('[data-testid^="member-row-"]').filter({ hasText: "DSHUI" });
    await expect(reopenedDshRow).toContainText("deepseek-harness · deepseek-v4-flash / high");
    await reopenedSettings.locator('button[aria-label^="edit-role-"]').last().click();
    await reopenedSettings.locator('select[aria-label^="edit-role-effort-"]').last().selectOption("low");
    await reopenedSettings.locator('button[aria-label^="save-role-"]').click();
    await expect(reopenedDshRow).toContainText("deepseek-harness · deepseek-v4-flash / low");
    await reopenedDshRow.locator("summary", { hasText: "技术详情" }).click();
    await expect(reopenedDshRow).toContainText("v2");
  } finally {
    await server.close();
    await host.queue?.close();
    await host.codex?.close();
    await host.dsh?.close();
    store.close();
    rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("GroupSettings enables agy when CLI is available, creates agy role, and persists across reload", async ({ page }) => {
  const { startServer } = await import(pathToFileURL(resolve("apps/local-server/http.ts")).href);
  const { WorkspaceStore } = await import(pathToFileURL(resolve("packages/workspace/project-store.ts")).href);
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");

  const project = mkdtempSync(join(resolve(configured), "pw-agy-"));
  const store = WorkspaceStore.initialize(project, "PW AGY Group", [
    { name: "Impl", kind: "implementation", agentConfig: "none" },
  ]);
  const agyFixture = resolve("tests/product/fixtures/agy-stream.ts");
  const host: WorkspaceHost = {
    store,
    agyConfig: {
      executable: process.execPath,
      argsPrefix: [agyFixture],
      env: { PA_TEST_AGY_SCENARIO: "ready", PA_TEST_AGY_VERSION: "1.4.12" },
    },
  };
  const token = "pw-agy-tok";
  const server = await startServer(host, { token, staticDir: resolve(build) });
  try {
    await page.addInitScript((t: string) => {
      localStorage.setItem("pa_token", t);
    }, token);

    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    const settings = page.getByLabel("group-settings");
    await expect(settings).toBeVisible();
    await settings.locator("summary", { hasText: "高级：连接状态与底层会话" }).click();
    await expect(settings.getByTestId("agy-capability-status")).toContainText("可用（1.4.12）");

    const agyOption = settings.locator('select[aria-label="role-agent"] option[value="agy"]');
    await expect(agyOption).toBeEnabled();

    await settings.getByLabel("role-name").fill("AGYUI");
    await settings.getByLabel("role-kind").selectOption("review");
    await settings.getByLabel("role-agent").selectOption("agy");
    await settings.getByLabel("role-model").selectOption("gemini-4-neon-high");
    await settings.getByRole("button", { name: "添加角色" }).click();

    const agyRow = settings.locator('[data-testid^="member-row-"]').filter({ hasText: "AGYUI" });
    await expect(agyRow).toContainText("审核");
    await expect(agyRow).toContainText("agy · gemini-4-neon-high");

    await page.reload();
    await page.getByRole("button", { name: "群设置" }).click();
    const reloadedAgyRow = page.getByLabel("group-settings").locator('[data-testid^="member-row-"]').filter({ hasText: "AGYUI" });
    await expect(reloadedAgyRow).toContainText("agy · gemini-4-neon-high");
  } finally {
    await server.close();
    await host.queue?.close();
    await host.agy?.close();
    store.close();
    rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("P2-T04 deferred: GroupSettings displays deferred status for openai-api and deepseek-api, exposes no new member entry, and triggers zero API calls", async ({ page }) => {
  const { startServer } = await import(pathToFileURL(resolve("apps/local-server/http.ts")).href);
  const { WorkspaceStore } = await import(pathToFileURL(resolve("packages/workspace/project-store.ts")).href);
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR ?? resolve("dist");
  const rootParent = configured ? resolve(configured) : (await import("node:os")).tmpdir();
  const project = mkdtempSync(join(rootParent, "p2t04-ui-"));
  const store = WorkspaceStore.initialize(project, "P2-T04 UI Workspace", [
    { id: "impl", name: "Implementation", kind: "implementation", agentConfig: "none" },
  ]);
  const token = "pw-p2t04-tok";
  const host: WorkspaceHost = {
    store,
    openAiApiConfig: { apiKey: "sk-pw-openai" },
    deepSeekApiConfig: { apiKey: null, env: {} },
  };
  const server = await startServer(host, { token, staticDir: build });
  const apiRequests: string[] = [];
  page.on("request", (req) => {
    const url = req.url();
    if (url.includes("openai-api") || url.includes("deepseek-api")) {
      apiRequests.push(url);
    }
  });
  try {
    await page.addInitScript((tok) => {
      window.localStorage.setItem("pa_token", tok);
    }, token);
    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置" }).click();
    const settings = page.getByLabel("group-settings");
    await expect(settings).toBeVisible();
    await expect(settings.getByTestId("model-api-capability-status")).toContainText("已暂缓接入");
    await expect(settings.getByTestId("model-api-capability-status")).toContainText("不提供新成员入口且不发起调用");

    const agentOptions = await settings.getByLabel("role-agent").locator("option").evaluateAll((opts) =>
      opts.map((o) => (o as HTMLOptionElement).value),
    );
    expect(agentOptions).not.toContain("openai-api");
    expect(agentOptions).not.toContain("deepseek-api");
    expect(apiRequests).toEqual([]);

    await page.reload();
    await page.getByRole("button", { name: "群设置" }).click();
    await expect(page.getByLabel("group-settings").getByTestId("model-api-capability-status")).toContainText("已暂缓接入");
    expect(apiRequests).toEqual([]);
  } finally {
    await server.close();
    await host.queue?.close();
    await host.openAiApi?.close();
    await host.deepSeekApi?.close();
    store.close();
    rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("P3-T03 UI: group settings displays context delivery mode, state, bytes, and clears projection on project switch", async ({ page }) => {
  const { mkdirSync } = await import("node:fs");
  const { startServer } = await import(pathToFileURL(resolve("apps/local-server/http.ts")).href);
  const { createCandidate } = await import(pathToFileURL(resolve("packages/workspace/candidates.ts")).href);
  const { WorkspaceStore } = await import(pathToFileURL(resolve("packages/workspace/project-store.ts")).href);
  const { draftRound, draftTask } = await import(pathToFileURL(resolve("packages/collaboration/drafts.ts")).href);
  const { prepareContextDelivery } = await import(pathToFileURL(resolve("packages/memory/context.ts")).href);

  const configured = process.env.PA_TEST_ROOT;
  const buildDir = process.env.PA_BUILD_DIR;
  if (!configured || !buildDir) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");

  const base = mkdtempSync(join(resolve(configured), "pa-p3t03-ui-"));
  const projA = join(base, "proj-a");
  const projB = join(base, "proj-b");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projA, "a.txt"), "alpha\n", "utf8");
  writeFileSync(join(projB, "b.txt"), "beta\n", "utf8");

  const storeA = WorkspaceStore.initialize(projA, "Context Proj A", [{ name: "ImplA", kind: "implementation" }]);
  const storeB = WorkspaceStore.initialize(projB, "Context Proj B", [{ name: "ImplB", kind: "implementation" }]);
  storeB.close();

  const roleA = storeA.listRoles()[0]!;
  const taskA = draftTask(storeA, "Task A", "ta-ui-1");
  const roundA = draftRound(storeA, taskA.id, "Round A", "ra-ui-1");
  const candA = await createCandidate(storeA, {
    projectId: storeA.projectId,
    taskId: taskA.id,
    roundId: roundA.id,
    inputs: ["a.txt"],
    exclusions: [],
    operationId: "cand-ui-a",
  });
  const delA = prepareContextDelivery(storeA, {
    roleId: roleA.id,
    taskId: taskA.id,
    roundId: roundA.id,
    purpose: "planning",
    candidateId: candA.candidateId,
    requestId: "ui-del-a-1",
    sessionId: null,
  });

  const host: WorkspaceHost = { store: storeA };
  const token = "p3t03-ui-token";
  const server = await startServer(host, { token, staticDir: resolve(buildDir) });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接" }).click();

    await expect(page.getByRole("heading", { name: "Context Proj A" })).toBeVisible();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    const panel = page.getByTestId("context-deliveries-panel");
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("initial");
    await expect(panel).toContainText("planned");
    await expect(panel).toContainText(`contextBytes: ${delA.contextBytes}`);

    // Switch to Project B -> old delivery projection must clear immediately
    await page.evaluate(
      async ({ tok, path }) => {
        await fetch("/api/workspace", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pa-token": tok },
          body: JSON.stringify({ path }),
        });
      },
      { tok: token, path: projB },
    );
    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await expect(page.getByTestId("context-deliveries-panel")).toContainText("尚无上下文交付记录");
  } finally {
    await server.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("P3-T04 M08 UI: member readiness lifecycle (unprepared -> ready_without_session -> first @ connected -> rebuild -> project switch clears stale state)", async ({ page }) => {
  const { mkdirSync } = await import("node:fs");
  const { startServer } = await import(pathToFileURL(resolve("apps/local-server/http.ts")).href);
  const { WorkspaceStore } = await import(pathToFileURL(resolve("packages/workspace/project-store.ts")).href);

  const configured = process.env.PA_TEST_ROOT;
  const buildDir = process.env.PA_BUILD_DIR;
  if (!configured || !buildDir) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const base = mkdtempSync(join(resolve(configured), "pa-p3t04-ui-"));
  const projA = join(base, "proj-a");
  const projB = join(base, "proj-b");
  const traceFile = join(base, "codex-trace.jsonl");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });

  const storeA = WorkspaceStore.initialize(projA, "P3-T04 UI Proj A", [
    { name: "Impl", kind: "implementation", backend: "codex-app-server", provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Review", kind: "review", backend: "codex-app-server", provider: "openai", model: "gpt-5.3-codex", effort: "medium" },
    { name: "Broken", kind: "discussion", backend: "none" },
  ]);
  const storeB = WorkspaceStore.initialize(projB, "P3-T04 UI Proj B", [
    { name: "OtherImpl", kind: "implementation", backend: "none" },
  ]);
  storeB.close();

  const rolesA = storeA.listRoles() as Array<{ id: string; name: string }>;
  const impl = rolesA.find((r) => r.name === "Impl")!;
  const rev = rolesA.find((r) => r.name === "Review")!;
  const broken = rolesA.find((r) => r.name === "Broken")!;

  const host: WorkspaceHost = {
    store: storeA,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [resolve("tests/product/fixtures/codex-app-server.ts"), "--version", "ready", traceFile],
      appServerArgs: [resolve("tests/product/fixtures/codex-app-server.ts"), "ready", traceFile],
    },
  };
  const token = "p3t04-ui-token";
  const server = await startServer(host, { token, staticDir: resolve(buildDir) });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接" }).click();

    await expect(page.getByRole("heading", { name: "P3-T04 UI Proj A" })).toBeVisible();
    await page.getByRole("button", { name: "群设置", exact: true }).click();

    // Initially unprepared (never "已连接")
    await expect(page.getByTestId(`member-status-${impl.id}`)).toHaveText("待准备");
    await expect(page.getByTestId(`member-status-${rev.id}`)).toHaveText("待准备");

    // Confirm collaboration config (implementation + review), then prepare via UI button (0 model calls)
    await page.evaluate(
      async ({ tok, implId, revId }) => {
        const stRes = await fetch("/api/state", { headers: { "x-pa-token": tok } });
        const st = (await stRes.json()) as { workspaceBinding: unknown };
        await fetch("/api/collaboration/config", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pa-token": tok },
          body: JSON.stringify({
            workspaceBinding: st.workspaceBinding,
            expectedRevision: 0,
            requestId: "ui-p3t04-cfg-1",
            implementationRoleId: implId,
            reviewRoleId: revId,
            discussionRoleId: null,
          }),
        });
      },
      { tok: token, implId: impl.id, revId: rev.id },
    );
    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("button", { name: "prepare-project-members" }).click();
    await expect(page.getByTestId("project-discussion-scope-note")).toBeVisible();
    await expect(page.getByTestId(`member-status-${impl.id}`)).toHaveText("可对话·首次消息建会话");
    await expect(page.getByTestId(`member-status-${rev.id}`)).toHaveText("可对话·首次消息建会话");
    await expect(page.getByTestId(`member-status-${broken.id}`)).toHaveText("受阻");

    // Send first @Impl message on empty project (no manual task/round/candidate!)
    const discId = await page.evaluate(
      async ({ tok, roleId }) => {
        const res = await fetch("/api/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pa-token": tok },
          body: JSON.stringify({
            roleId,
            author: "User",
            body: "@Impl UI first message on empty project",
            mentions: [roleId],
            requestId: "ui-p3t04-msg-1",
          }),
        });
        const data = (await res.json()) as { dispatch?: { discussionId?: string } };
        return data.dispatch?.discussionId ?? "";
      },
      { tok: token, roleId: impl.id },
    );
    expect(discId.length).toBeGreaterThan(0);

    // Wait for discussion to complete
    await page.evaluate(
      async ({ tok, id }) => {
        for (let i = 0; i < 300; i += 1) {
          const r = await fetch(`/api/collaboration/discussions/${id}`, { headers: { "x-pa-token": tok } });
          const d = (await r.json()) as { state?: string };
          if (d.state === "completed" || d.state === "failed") return;
          await new Promise((res) => setTimeout(res, 40));
        }
      },
      { tok: token, id: discId },
    );

    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await expect(page.getByTestId(`member-status-${impl.id}`)).toHaveText("已连接");
    await expect(page.getByTestId(`member-status-${rev.id}`)).toHaveText("可对话·首次消息建会话");

    // Rebuild Impl session via keyboard-accessible button -> back to ready_without_session (0 model calls)
    const rebuildBtn = page.getByRole("button", { name: `rebuild-member-${impl.id}` });
    await rebuildBtn.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(`member-status-${impl.id}`)).toHaveText("可对话·首次消息建会话");

    // Switch to Project B -> old member runtime clears cleanly
    await page.evaluate(
      async ({ tok, path }) => {
        await fetch("/api/workspace", {
          method: "POST",
          headers: { "content-type": "application/json", "x-pa-token": tok },
          body: JSON.stringify({ path }),
        });
      },
      { tok: token, path: projB },
    );
    await page.reload();
    await expect(page.getByRole("heading", { name: "P3-T04 UI Proj B" })).toBeVisible();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await expect(page.getByTestId("project-discussion-scope-note")).toHaveCount(0);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    host.store?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
