import { expect, test } from "@playwright/test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
test("Atelier dual agents stop before adoption and rollback survives closure", async ({ page }) => {
  test.setTimeout(50_000);
  if (!process.env.PA_TEST_ROOT || !process.env.PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { CollaborationStore } = await import(moduleURL("packages/collaboration/collaboration-store.ts"));
  const base = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "atelier-pair-"));
  const root = join(base, "project");
  mkdirSync(root);
  const file = join(root, "input.txt");
  writeFileSync(file, "alpha\n");
  const store = WorkspaceStore.initialize(root, "Atelier Demo", [
    { id: "impl", name: "实施人", kind: "implementation", backend: "deepseek-harness", agentConfig: "deepseek-harness" },
    { id: "review", name: "审核人", kind: "review", backend: "codex-app-server", agentConfig: "codex-app-server" },
  ]);
  new CollaborationStore(store).setConfig({
    expectedRevision: 0, requestId: "roles", implementationRoleId: "impl", reviewRoleId: "review", discussionRoleId: null,
  });
  store.sendMessage({ author: "owner", body: "把文件内容改成 alpha-verified" });
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled: false,
    codexConfig: { executable: process.execPath, appServerArgs: [fixture, "watch-approved", join(base, "trace.jsonl")],
      versionArgs: [fixture, "--version", "ready"], expectedVersion: "0.169.0-alpha.11.1", model: "gpt-5.3-codex" },
    dshConfig: { executable: process.execPath, dshArgs: [
      resolve("tests/product/fixtures/dsh-runtime.ts"), "proposal-json", join(base, "dsh.jsonl"),
    ] },
  };
  const token = "isolated-pair-test";
  const server = await startServer(host, { token, staticDir: resolve(process.env.PA_BUILD_DIR) });
  try {
    const button = (name: string) => page.getByRole("button", {name, exact: true});
    await page.addInitScript((t: string) => localStorage.setItem("pa_token", t), token);
    await page.goto(server.url);
    await button("整理为方案").click({timeout: 5000});
    await page.getByPlaceholder("项目内的相对文件路径").fill("input.txt");
    await page.getByLabel("验收条件", {exact: true}).fill("内容为 alpha-verified");
    await button("保存并送审").click();
    await expect(page.getByTestId("plan-card")).toContainText("审核人建议批准方案。", {timeout: 12000});
    await expect(page.locator(".msg-agent-body").filter({ hasText: "审核人建议批准方案。" })).toHaveCount(1);
    await expect(page.locator("body")).not.toContainText("USER CONFIRMATION");
    await expect(page.locator("body")).not.toContainText("PLAN REVIEW APPROVED");
    const brief = new CollaborationStore(store).listPlans()[0].reviewBrief;
    expect(brief).toContain("USER CONFIRMATION: NONE");
    expect(brief).toContain("PLAN REVIEW APPROVED");
    await button("批准并开始实施").click({timeout: 12000});
    await expect(page.getByTestId("development-round-card").getByRole("button", {name:"审查改动"})).toBeVisible({timeout: 18000});
    expect(readFileSync(file, "utf8")).toBe("alpha\n");
    await expect(page.getByTestId("development-round-card")).toHaveCount(1);
    await expect(page.getByLabel("当前任务", {exact: true})).not.toHaveValue("");
    const field = page.getByTestId("message-body");
    await field.fill("等我回来看");
    await expect(page.locator(".nav-conv-row.active")).toContainText("草稿");
    const inbox = page.getByRole("button", { name: /待我处理/ }).first();
    await expect(inbox).toContainText("1");
    await inbox.click();
    const items = page.locator("[data-work-id]");
    await expect(items).toHaveCount(1);
    const filter = page.getByRole("searchbox", { name: "筛选任务" });
    await filter.fill("方案 v");
    const review = items.getByRole("button", { name: "审查改动" });
    await review.click();
    await expect(page.locator('input[aria-label="筛选任务"]')).toHaveCount(0);
    await button("← 返回").click();
    await expect(filter).toHaveValue("方案 v");
    await expect(review).toBeFocused();
    await page.keyboard.press("Enter");
    await button("采纳改动").click();
    await page.getByRole("dialog").getByRole("button", {name:"取消"}).click();
    expect(readFileSync(file, "utf8")).toBe("alpha\n");
    await button("采纳改动").click();
    await button("确认采纳").click();
    await expect(button("回退本次采纳")).toBeVisible();
    expect(readFileSync(file, "utf8")).toBe("alpha-verified\n");
    await page.getByRole("button", { name: "← 返回" }).click();
    await expect(inbox).toContainText("0");
    await expect(filter).toHaveValue("方案 v");
    await expect(filter).toBeFocused();
    await expect(items).toHaveCount(0);
    await page.getByRole("button", { name: /项目任务/ }).first().click();
    await expect(filter).toHaveValue("");
    await expect(items).toHaveCount(1);
    await expect(items).toContainText("已收尾");
    await button("返回对话").click();
    await expect(field).toHaveValue("等我回来看");
    await expect(page.getByTestId("development-round-card")).toContainText("已收尾");
    await page.reload();
    await button("回退本次采纳").click({timeout: 7000});
    await button("确认回退").click();
    await expect(page.getByTestId("development-round-card")).toContainText("已回退");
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
