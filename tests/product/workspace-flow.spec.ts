import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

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
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByLabel("role-name").fill("Review");
    await page.getByLabel("role-kind").selectOption("review");
    await page.getByLabel("role-agent").selectOption("codex");
    await page.getByRole("button", { name: "添加角色" }).click();
    await expect(page.getByText("Review · review · Agent codex")).toBeVisible();
    await page.getByLabel("task-title").fill("Browser draft");
    await page.getByRole("button", { name: "创建草稿任务" }).click();
    await page.getByLabel("round-task").selectOption({ label: "Browser draft" });
    await page.getByLabel("round-title").fill("round-001");
    await page.getByRole("button", { name: "创建 round" }).click();
    await expect(page.getByTestId("relationship-graph")).toBeVisible();
    await expect(page.getByText("round 分支：round-001")).toBeVisible();
    await page.getByLabel("round-task").selectOption({ label: "Browser draft" });
    await page.getByRole("button", { name: "返回群聊" }).click();
    await page.getByRole("button", { name: "群设置" }).click();
    await expect(page.getByLabel("round-task")).toHaveValue(/.+/);
    await page.getByRole("button", { name: "返回群聊" }).click();
    await page.reload();
    await expect(page.getByRole("heading", { name: "Browser workspace" })).toBeVisible();
    await page.getByRole("button", { name: "群设置" }).click();
    await expect(page.getByText("Browser draft · draft · synthetic")).toBeVisible();
    await expect(page.getByText("round 分支：round-001")).toBeVisible();
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
