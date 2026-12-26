import { expect, test, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

async function showStorage(page: Page) {
  await page.getByRole("button", { name: "应用设置", exact: true }).click();
  await page.getByRole("tab", { name: "数据与备份", exact: true }).click();
}

async function launchMain(token: string): Promise<{ url: string; stop: () => void }> {
  const build = process.env.PA_BUILD_DIR;
  if (!build) throw new Error("PA_BUILD_DIR is required");
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PA_SESSION_TOKEN: token,
      PA_BUILD_DIR: resolve(build),
      PA_WEB_DIST: resolve(build),
      PA_PROJECT_ROOT: "",
      PA_AUTO_ENABLE_TAILSCALE: "0",
      PA_AUTO_DISCOVER_BACKENDS: "0",
    },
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
  return {
    url,
    stop: () => { child.kill(); },
  };
}

test("browser backup, verify, restore, open read-only copy, and return across viewports", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const base = mkdtempSync(join(resolve(configured), "browser-restore-"));
  const srcRoot = join(base, "project");
  const backupDest = join(base, "backups");
  const restoreTarget = join(base, "restored");
  mkdirSync(join(srcRoot, "notes"), { recursive: true });
  mkdirSync(backupDest, { recursive: true });
  writeFileSync(join(srcRoot, "notes", "spec.md"), "restore-e2e-content\n", "utf8");

  const token = "browser-restore-token";
  const server = await launchMain(token);

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接" }).click();

    await page.getByLabel("project-path").fill(srcRoot);
    await page.getByLabel("workspace-name").fill("E2E Backup Restore");
    await page.getByRole("button", { name: "初始化或打开工作区" }).click();
    await expect(page.getByRole("heading", { name: "E2E Backup Restore" })).toBeVisible();

    await page.getByLabel("输入消息").fill("pre-backup message");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByLabel("messages", { exact: true }).getByText("pre-backup message")).toBeVisible();

    await showStorage(page);
    await page.locator("summary", { hasText: "备份选项" }).click();
    await page.getByLabel("backup-include-paths").fill("notes/spec.md");
    await page.getByLabel("backup-destination").fill(backupDest);
    await page.getByLabel("restore-target").fill(restoreTarget);
    await page.locator("summary", { hasText: "高级恢复选项" }).click();
    const opId = await page.getByLabel("restore-operation-id").inputValue();
    expect(opId.length).toBeGreaterThan(0);

    await page.getByRole("button", { name: "创建备份", exact: true }).click();
    await expect(page.getByLabel("backup-path")).not.toHaveValue("");
    await expect(page.getByLabel("backup-manifest-hash")).toHaveValue(/^[0-9a-f]{64}$/);

    // Reload and confirm locator fields persisted cleanly
    await page.reload();
    await showStorage(page);
    await page.locator("summary", { hasText: "高级恢复选项" }).click();
    await expect(page.getByLabel("restore-target")).toHaveValue(restoreTarget);
    await expect(page.getByLabel("restore-operation-id")).toHaveValue(opId);
    await expect(page.getByLabel("backup-manifest-hash")).toHaveValue(/^[0-9a-f]{64}$/);

    await page.getByRole("button", { name: "校验备份", exact: true }).click();
    await expect(page.getByText(/校验通过/)).toBeVisible();

    await page.getByRole("button", { name: "恢复到新目录", exact: true }).click();
    await expect(page.getByText(/恢复完成（只读副本）/)).toBeVisible();

    const expectedProjectId = JSON.parse(readFileSync(join(srcRoot, ".personal-agent", "metadata.json"), "utf8")).projectId;
    const openCopy = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/api/workspace"));
    await page.getByRole("button", { name: "打开恢复副本", exact: true }).click();
    expect((await openCopy).postDataJSON()).toMatchObject({
      path: restoreTarget, expectedProjectId, expectedWorkspaceMode: "restored-read-only",
    });
    await expect(page.getByText(/当前为恢复副本（只读模式）/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "创建备份", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "恢复到新目录", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "一键清理缓存", exact: true })).toBeDisabled();
    await page.locator("summary", { hasText: "高级恢复选项" }).click();
    await expect(page.getByRole("button", { name: "校验备份", exact: true })).toBeEnabled();

    await page.getByRole("button", { name: "关闭 (Esc)", exact: true }).click();
    await expect(page.getByLabel("输入消息")).toBeDisabled();
    await expect(page.getByLabel("messages", { exact: true }).getByText("pre-backup message")).toBeVisible();

    // Verify Escape closes GroupSettings cleanly and keeps focus connected at narrow viewport
    await page.setViewportSize({ width: 390, height: 760 });
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "应用设置", exact: true })).toBeFocused();

    await showStorage(page);
    const openOriginal = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/api/workspace"));
    await page.getByRole("button", { name: "返回原工作区", exact: true }).click();
    expect((await openOriginal).postDataJSON()).toMatchObject({
      path: srcRoot, expectedProjectId, expectedWorkspaceMode: "read-write",
    });
    await expect(page.getByText(/当前为恢复副本（只读模式）/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "创建备份", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "关闭 (Esc)", exact: true }).click();
    await expect(page.getByLabel("输入消息")).toBeEnabled();
  } finally {
    server.stop();
    try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("ui allows creating a new current-state backup after completion while preserving pending recovery across reload", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const base = mkdtempSync(join(resolve(configured), "browser-new-backup-"));
  const srcRoot = join(base, "project");
  const backupDest = join(base, "backups");
  mkdirSync(join(srcRoot, "notes"), { recursive: true });
  mkdirSync(backupDest, { recursive: true });
  writeFileSync(join(srcRoot, "notes", "spec.md"), "delta-check\n", "utf8");

  const token = "browser-delta-token";
  const server = await launchMain(token);

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接" }).click();

    await page.getByLabel("project-path").fill(srcRoot);
    await page.getByLabel("workspace-name").fill("Delta Backup");
    await page.getByRole("button", { name: "初始化或打开工作区" }).click();
    await expect(page.getByRole("heading", { name: "Delta Backup" })).toBeVisible();

    await page.getByLabel("输入消息").fill("first snapshot message");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByLabel("messages", { exact: true }).getByText("first snapshot message")).toBeVisible();

    await showStorage(page);
    await page.locator("summary", { hasText: "备份选项" }).click();
    await page.getByLabel("backup-include-paths").fill("notes/spec.md");
    await page.getByLabel("backup-destination").fill(backupDest);

    const firstCreateResp = page.waitForResponse((r) => r.url().includes("/api/backups/create") && r.request().method() === "POST");
    await page.getByRole("button", { name: "创建备份", exact: true }).click();
    const firstJson = await (await firstCreateResp).json() as { backupPath: string; backupId: string };
    const firstBackupPath = firstJson.backupPath;
    const firstManifestBefore = readFileSync(join(firstBackupPath, "manifest.json"), "utf8");

    await page.getByRole("button", { name: "关闭 (Esc)", exact: true }).click();
    await page.getByLabel("输入消息").fill("second snapshot delta message");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByLabel("messages", { exact: true }).getByText("second snapshot delta message")).toBeVisible();

    await showStorage(page);
    const secondCreateResp = page.waitForResponse((r) => r.url().includes("/api/backups/create") && r.request().method() === "POST");
    await page.getByRole("button", { name: "创建新备份", exact: true }).click();
    const secondJson = await (await secondCreateResp).json() as { backupPath: string; backupId: string };
    expect(secondJson.backupId).not.toBe(firstJson.backupId);
    expect(secondJson.backupPath).not.toBe(firstBackupPath);
    expect(readFileSync(join(firstBackupPath, "manifest.json"), "utf8")).toBe(firstManifestBefore);

    const secondDb = new DatabaseSync(join(secondJson.backupPath, "state.sqlite"), { readOnly: true });
    const bodies = (secondDb.prepare("SELECT body FROM messages").all() as Array<{ body: string }>).map((r) => r.body);
    secondDb.close();
    expect(bodies).toContain("second snapshot delta message");

    const stateRes = await page.request.get(`${server.url}/api/state`, { headers: { "x-pa-token": token } });
    const stateJson = await stateRes.json() as { workspace: { projectId: string } };
    const pendingOp = "ui-pending-backup-op";
    const childFile = join(base, "crash-backup.ts");
    const storeUrl = pathToFileURL(resolve("packages/workspace/project-store.ts")).href;
    const backupUrl = pathToFileURL(resolve("packages/memory/workspace-backup.ts")).href;
    writeFileSync(
      childFile,
      `import { WorkspaceStore } from ${JSON.stringify(storeUrl)};
import { createBackup } from ${JSON.stringify(backupUrl)};
const store = WorkspaceStore.open(${JSON.stringify(srcRoot)});
try {
  await createBackup(
    store,
    {
      projectId: ${JSON.stringify(stateJson.workspace.projectId)},
      operationId: ${JSON.stringify(pendingOp)},
      destinationRoot: ${JSON.stringify(backupDest)},
      includeProjectPaths: ["notes/spec.md"],
    },
    { onStage: (s) => { if (s === "payload_copied") throw new Error("halt-for-ui-recover"); } },
  );
} catch {
  process.exitCode = 1;
} finally {
  store.close();
}
`,
      "utf8",
    );
    await new Promise<void>((resolveChild, rejectChild) => {
      const child = spawn(process.execPath, [childFile], { cwd: process.cwd(), stdio: "ignore" });
      child.once("error", rejectChild);
      child.once("exit", () => resolveChild());
    });

    await page.evaluate((payload) => {
      localStorage.setItem("pa_backup_restore_locator", JSON.stringify(payload));
    }, {
      originalRoot: srcRoot,
      backupIncludePaths: "notes/spec.md",
      backupDestination: backupDest,
      backupOperationId: pendingOp,
      backupRecoveryRequired: true,
      completedBackupOperationId: "",
      backupPath: "",
      backupManifestHash: "",
      restoreTarget: "",
      restoreOperationId: "rst-unused",
      lastRestoredTarget: "",
    });

    await page.reload();
    await showStorage(page);
    await expect(page.getByRole("button", { name: "创建新备份", exact: true })).toHaveCount(0);

    const recoverResp = page.waitForResponse((r) => r.url().includes("/api/backups/recover") && r.request().method() === "POST");
    await page.getByRole("button", { name: "继续备份", exact: true }).click();
    const recoverReq = (await recoverResp).request().postDataJSON() as { operationId: string };
    expect(recoverReq.operationId).toBe(pendingOp);
    await expect(page.getByText(/已继续并完成备份/)).toBeVisible();
  } finally {
    server.stop();
    try { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
