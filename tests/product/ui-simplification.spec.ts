import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

test.use({ launchOptions: process.env.PA_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PA_CHROMIUM_EXECUTABLE } : {} });
test("simplified navigation, delivery truth, private chat plan and narrow layouts", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  if (!process.env.PA_TEST_ROOT) throw new Error("PA_TEST_ROOT required");
  const project = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "ui-simple-"));
  const store = WorkspaceStore.initialize(project, "界面试用", [
    { id: "impl", name: "开发", kind: "implementation" },
    { id: "review", name: "审核", kind: "review" },
  ]);
  store.sendMessage({ roleId: "review", author: "审核", body: "调整页面布局，减少重复说明。\n\n| 页面 | 内容 |\n| --- | --- |\n| 首页 | **聊天** |\n\n<script>alert(1)</script>", audience: ["review"] });
  store.close();
  writeFileSync(join(project, "index.html"), "<main>hello</main>");
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(), env: { ...process.env, PA_SESSION_TOKEN: "ui-test", PA_BUILD_DIR: resolve("dist"), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    const url = await new Promise<string>((resolveUrl, reject) => {
      let output = "";
      const timeout = setTimeout(() => reject(new Error(stderr || "server timeout")), 10_000);
      child.stdout.on("data", chunk => {
        output += chunk;
        try {
          const line = JSON.parse(output.split(/\r?\n/)[0]);
          if (line.url) { clearTimeout(timeout); resolveUrl(line.url); }
        } catch { /* next chunk */ }
      });
      child.once("error", reject);
    });
    await page.addInitScript(() => localStorage.setItem("pa_token", "ui-test"));
    await page.goto(url);
    await page.getByRole("button", { name: "项目导航", exact: true }).click();
    await expect(page.getByLabel("viewer-nav")).toHaveCount(0);
    await expect(page.getByText("群设置分区")).toHaveCount(0);
    await page.getByRole("button", { name: "关闭项目导航" }).click();
    await page.getByRole("button", { name: "任务", exact: true }).click();
    await expect(page.getByText("新建任务与轮次", { exact: true })).toHaveCount(0);
    await expect(page.getByText("项目经验", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await expect(page.getByRole("button", { name: "继续备份", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "继续恢复", exact: true })).toHaveCount(0);
    await expect(page.getByLabel("backup-include-paths")).not.toBeVisible();
    await page.getByRole("tab", { name: "开发者工具" }).click();
    await page.getByLabel("viewer-nav").selectOption("impl");
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByText("调整页面布局，减少重复说明。", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.getByRole("tab", { name: "开发者工具" }).click();
    await page.getByLabel("viewer-nav").selectOption("owner");
    await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    await expect(page.getByRole("table")).toBeVisible();
    await expect(page.locator(".message-rich-text strong")).toHaveText("聊天");
    await expect(page.locator(".message-rich-text script")).toHaveCount(0);
    await page.getByRole("button", { name: "整理为方案", exact: true }).click();
    await page.getByLabel("目标", { exact: true }).fill("简化布局");
    await page.getByLabel("文件路径 1", { exact: true }).fill("index.html");
    await page.getByLabel("验收条件", { exact: true }).fill("页面可以正常打开");
    await expect(page.getByText("保留原消息的可见范围")).toBeVisible();
    await page.route("**/api/collaboration/plans", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "临时失败，请重试" }) }), { times: 1 });
    await page.getByRole("button", { name: "保存方案", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("临时失败");
    await page.getByRole("button", { name: "重试保存", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "整理为方案" })).toHaveCount(0);
    const state = await page.evaluate(async () => (await fetch("/api/state", { headers: { "x-pa-token": "ui-test" } })).json());
    expect(state.tasks).toHaveLength(1);
    expect(state.collaboration.plans[0].roundId).toBeTruthy();
    expect(state.collaboration.plans).toHaveLength(1);
    expect(state.collaboration.plans[0].visibility).toEqual(["review"]);
    expect(state.collaboration.plans[0].title).toBe("简化布局");
    // No backend configured: saved is not delivered.
    await page.getByRole("button", { name: "@ 提及", exact: true }).click();
    await page.getByRole("option").filter({ hasText: "开发" }).click();
    await page.getByLabel("输入消息").press("End");
    await page.getByLabel("输入消息").pressSequentially("测试连接");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText(/消息已保存，暂未投递/)).toBeVisible();
    // Only the HTTP delivery result is simulated here; no real model call.
    await page.route("**/api/messages", route => route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ dispatch: { status: "dispatched" } }) }));
    await page.getByLabel("输入消息").fill("delivery response test");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("已发送，等待成员回复", { exact: true })).toBeVisible();
    await page.unroute("**/api/messages");
    for (const width of [1280, 736, 375, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      expect(await overflow()).toBe(false);
      await page.getByRole("button", { name: "应用设置", exact: true }).click();
      await expect(page.getByRole("tab", { name: "数据管理" })).toBeVisible();
      expect(await overflow()).toBe(false);
      await page.getByRole("button", { name: "关闭 (Esc)" }).click();
    }
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.screenshot({ path: testInfo.outputPath("chat.png") });
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.screenshot({ path: testInfo.outputPath("settings.png") });
  } finally {
    child.kill();
    await new Promise<void>(resolveExit => child.exitCode !== null ? resolveExit() : child.once("exit", () => resolveExit()));
    rmSync(project, { recursive: true, force: true });
  }
});
