import { expect, test } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { CODEX_BACKEND_ID } from "../../packages/execution/codex-protocol.ts";
import { createCandidate } from "../../packages/workspace/candidates.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

const FIXTURE = resolve("tests/product/fixtures/codex-app-server.ts");

function makeCodexCfg(scenario: string) {
  return {
    executable: process.execPath,
    expectedVersion: "0.169.0-alpha.11.1",
    model: "gpt-5.3-codex",
    appServerArgs: [FIXTURE, scenario],
    versionArgs: [FIXTURE, "--version", scenario],
    requestTimeoutMs: 5_000,
    turnTimeoutMs: 15_000,
  };
}

test("codex UI supports connection check, role binding, turn approval, message persistence after reload, and responsive viewports", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");

  const root = mkdtempSync(join(resolve(configured), "codex-browser-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "app.txt"), "browser fixture seed\n", "utf8");

  const store = WorkspaceStore.initialize(project, "Codex Browser Workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  const task = draftTask(store, "Codex Browser Task", "req-br-t1");
  const round = draftRound(store, task.id, "round-001", "req-br-r1");
  const candidate = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["app.txt"],
    exclusions: [],
    operationId: "cand-br-1",
  });

  const token = "codex-browser-token";
  const host: WorkspaceHost = {
    store,
    codexConfig: makeCodexCfg("approval-command"),
  };
  const server = await startServer(host, { token, staticDir: resolve(build) });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接" }).click();
    await expect(page.getByRole("button", { name: "群设置" })).toBeVisible({ timeout: 5_000 });

    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await expect(page.getByRole("heading", { name: "Codex 集成（app-server）与候选工作区" })).toBeVisible();

    // Check layout across 375, 768, 1280, 1440 without horizontal page overflow
    for (const width of [375, 768, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(overflow).toBe(false);
    }
    await page.setViewportSize({ width: 1280, height: 900 });

    // Check connection button transitions status to ready (可连接)
    await page.getByRole("button", { name: "检查 Codex 连接" }).click();
    await expect(page.getByLabel("codex-connection-status")).toContainText("可连接", { timeout: 5_000 });

    // Add a codex-app-server role via UI
    await page.getByRole("tab", { name: "成员与协作", exact: true }).click();
    await page.getByLabel("role-name").fill("DevCodex");
    await page.getByLabel("role-kind").selectOption("implementation");
    await page.getByLabel("role-agent").selectOption(CODEX_BACKEND_ID);
    await page.getByRole("button", { name: "添加角色" }).click();
    const devCodexRow = page.locator('[data-testid^="member-row-"]').filter({ hasText: "DevCodex" });
    await expect(devCodexRow).toContainText("实施");
    await expect(devCodexRow).toContainText("codex-app-server");

    const devRole = store.listRoles().find((r) => r.name === "DevCodex");
    expect(devRole).toBeTruthy();

    // Keyboard-focus reachability for Codex prompt & controls
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    const checkBtn = page.getByRole("button", { name: "检查 Codex 连接" });
    await checkBtn.focus();
    await expect(checkBtn).toBeFocused();

    // Fill Codex submission form and enqueue
    await page.getByLabel("codex-task").selectOption(task.id);
    await page.getByLabel("codex-round").selectOption(round.id);
    await page.getByLabel("codex-role").selectOption(devRole!.id);
    await page.getByLabel("codex-candidate").selectOption(candidate.candidateId);
    await page.getByLabel("codex-model").fill("gpt-5.3-codex");
    await page.getByLabel("codex-prompt").fill("Inspect app.txt safely");
    await page.getByRole("button", { name: "提交 Codex 任务" }).click();
    await expect(page.getByText(/Codex 任务已入队/)).toBeVisible({ timeout: 5_000 });

    // Start queued Codex job and approve command in UI
    await page.getByRole("button", { name: "启动 Codex 下一项" }).click();
    await page.getByRole("tab", { name: "成员与协作", exact: true }).click();
    await expect(page.getByRole("button", { name: "允许一次" })).toBeVisible({ timeout: 8_000 });
    await page.getByRole("button", { name: "允许一次" }).click();

    // Wait for completion and close settings to inspect rendered assistant reply
    await page.locator("summary", { hasText: "高级：连接状态与底层会话" }).click();
    await expect(page.getByText(/\[command\] decided \(accept\)/)).toBeVisible({ timeout: 8_000 });
    await expect(page.getByText(/会话 .* · DevCodex · .* · active/)).toBeVisible({ timeout: 8_000 });

    // Close session via button in UI
    await page.getByRole("button", { name: "结束会话" }).click();
    await expect(page.getByText(/会话 .* · DevCodex · .* · closed/)).toBeVisible({ timeout: 5_000 });

    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    const replyMsg = page.locator("article.message.left", { hasText: "Approved (command) and completed turn cleanly" });
    await expect(replyMsg).toBeVisible({ timeout: 5_000 });
    await replyMsg.locator("summary", { hasText: "技术详情" }).click();
    await expect(replyMsg).toContainText(/session .* · turn .* · attempt 1/, { timeout: 5_000 });

    // Reload preserves messages, provenance, and closed session state
    await page.reload();
    await expect(page.locator("article.message.left", { hasText: "Approved (command) and completed turn cleanly" })).toBeVisible({ timeout: 5_000 });
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();
    await expect(page.getByLabel("codex-connection-status")).toContainText("可连接", { timeout: 5_000 });
  } finally {
    await host.queue?.close();
    await host.codex?.close();
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("permissions approval renders only deny controls and never shows an accept button", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");

  const root = mkdtempSync(join(resolve(configured), "codex-perm-ui-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "app.txt"), "perm check\n", "utf8");

  const store = WorkspaceStore.initialize(project, "Codex Perm UI", [
    { id: "impl", name: "Implementation", kind: "implementation", agentConfig: CODEX_BACKEND_ID },
  ]);
  const implRole = store.listRoles()[0];
  const task = draftTask(store, "Perm Task", "req-pm-t1");
  const round = draftRound(store, task.id, "round-001", "req-pm-r1");
  const candidate = await createCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    inputs: ["app.txt"],
    exclusions: [],
    operationId: "cand-pm-1",
  });

  const token = "codex-perm-token";
  const host: WorkspaceHost = {
    store,
    codexConfig: makeCodexCfg("approval-permissions"),
  };
  const server = await startServer(host, { token, staticDir: resolve(build) });

  try {
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接" }).click();
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("tab", { name: "执行与恢复", exact: true }).click();
    await page.locator("summary", { hasText: "开发者诊断与上下文账本" }).click();

    await page.getByLabel("codex-task").selectOption(task.id);
    await page.getByLabel("codex-round").selectOption(round.id);
    await page.getByLabel("codex-role").selectOption(implRole.id);
    await page.getByLabel("codex-candidate").selectOption(candidate.candidateId);
    await page.getByLabel("codex-model").fill("gpt-5.3-codex");
    await page.getByLabel("codex-prompt").fill("Attempt escalation");
    await page.getByRole("button", { name: "提交 Codex 任务" }).click();
    await page.getByRole("button", { name: "启动 Codex 下一项" }).click();

    await page.getByRole("tab", { name: "成员与协作", exact: true }).click();
    await expect(page.getByRole("button", { name: "拒绝扩权" })).toBeVisible({ timeout: 8_000 });
    await expect(page.getByRole("button", { name: "拒绝并中止" })).toBeVisible();
    await expect(page.getByRole("button", { name: "允许一次" })).toHaveCount(0);

    await page.getByRole("button", { name: "拒绝扩权" }).click();
    await page.locator("summary", { hasText: "高级：连接状态与底层会话" }).click();
    await expect(page.getByText(/\[permissions\] decided \(decline\)/)).toBeVisible({ timeout: 8_000 });
  } finally {
    await host.queue?.close();
    await host.codex?.close();
    await server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
