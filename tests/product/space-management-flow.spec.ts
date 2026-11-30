import { expect, test } from "@playwright/test";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { draftRound, draftTask } from "../../packages/collaboration/drafts.ts";
import { ResourceStore } from "../../packages/memory/resource-store.ts";
import { RoundSummaryStore } from "../../packages/memory/round-summary.ts";
import type { LifecycleProvider } from "../../packages/memory/space-manager.ts";
import { createBackup } from "../../packages/memory/workspace-backup.ts";
import { restoreBackup } from "../../packages/memory/workspace-restore.ts";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

function makeRoot(): string {
  const configured = process.env.PA_TEST_ROOT;
  if (!configured) throw new Error("PA_TEST_ROOT is required");
  const root = resolve(configured);
  if (root.toLowerCase() === resolve(process.cwd()).toLowerCase()) {
    throw new Error("refusing to use project root as PA_TEST_ROOT");
  }
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(join(root, "browser-space-"));
}

test("browser space management workflow across viewports and read-only restore", async ({ page }) => {
  const buildDir = process.env.PA_BUILD_DIR;
  if (!buildDir) throw new Error("PA_BUILD_DIR is required");

  const base = makeRoot();
  const projectRoot = join(base, "proj");
  const store = WorkspaceStore.initialize(projectRoot, "UI Space Workspace", [
    { name: "Implementation", kind: "implementation" },
  ]);
  fs.mkdirSync(join(projectRoot, ".personal-agent", "runtime", "ui-tmp"), { recursive: true });
  fs.writeFileSync(join(projectRoot, ".personal-agent", "runtime", "ui-tmp", "data.txt"), "ui-payload-1234", "utf8");
  const task = draftTask(store, "UI Space Task", "ui-t-1");
  const round = draftRound(store, task.id, "UI Space Round", "ui-r-1");
  const sumStore = new RoundSummaryStore(store);
  sumStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "ui-sum-1",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "Initial UI state",
      validation: "Pass",
      importantDefects: "None",
      remaining: "Cleanup",
      limitations: "None",
    },
  });
  const resStore = new ResourceStore(store);
  const resource = resStore.register({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "ui-reg-1",
    kind: "temporary",
    producerId: "ui-tmp",
    path: ".personal-agent/runtime/ui-tmp",
    consumer: {
      consumerId: "c-ui-1",
      taskId: task.id,
      roundId: round.id,
      reason: "ui scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(resource.resourceId);

  const lifecycle: LifecycleProvider = {
    readRound: ({ projectId, taskId, roundId }) => {
      const cur = sumStore.getSummary(roundId).locator;
      return {
        projectId,
        taskId,
        roundId,
        version: 1,
        verdict: "verified",
        permission: "closed",
        adoption: "applied",
        summary: { version: cur.version, path: cur.path, contentHash: cur.contentHash },
        activeInputs: [],
        unresolvedPins: [],
        releasableConsumerIds: ["c-ui-1"],
      };
    },
  };

  const host: WorkspaceHost = { store, lifecycle };
  const token = "browser-space-token";
  const server = await startServer(host, { token, staticDir: resolve(buildDir) });

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接" }).click();

    await expect(page.getByRole("heading", { name: "UI Space Workspace" })).toBeVisible();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "备份与空间", exact: true }).click();
    await expect(page.getByRole("heading", { name: "空间管理" })).toBeVisible();

    await page.getByRole("button", { name: "刷新空间统计", exact: true }).click();
    await expect(page.getByRole("button", { name: "释放引用 c-ui-1" })).toBeVisible();

    await page.getByRole("button", { name: "释放引用 c-ui-1" }).click();
    await expect(page.getByRole("button", { name: "释放引用 c-ui-1" })).toBeHidden();

    const checkbox = page.getByRole("checkbox", { name: `清理资源 ${resource.resourceId}` });
    await checkbox.focus();
    await expect(checkbox).toBeFocused();
    await checkbox.check();

    await page.getByRole("button", { name: "生成清理计划", exact: true }).click();
    const resultRegion = page.getByRole("region", { name: "空间管理结果" });
    await expect(resultRegion).toContainText("ready");

    const checkViewportsNoOverflow = async (stage: string) => {
      for (const vp of [
        { width: 1440, height: 900 },
        { width: 1280, height: 800 },
        { width: 1024, height: 900 },
        { width: 768, height: 900 },
        { width: 390, height: 900 },
        { width: 375, height: 812 },
      ]) {
        await page.setViewportSize(vp);
        const metrics = await page.evaluate(() => {
          const panel = document.querySelector(".settings");
          const docScrollWidth = document.documentElement.scrollWidth;
          const docClientWidth = document.documentElement.clientWidth;
          const panelScrollWidth = panel ? panel.scrollWidth : 0;
          const panelClientWidth = panel ? panel.clientWidth : 0;
          const docOverflow = docScrollWidth > docClientWidth;
          const panelOverflow = panel ? panelScrollWidth > panelClientWidth + 1 : false;
          return { docScrollWidth, docClientWidth, panelScrollWidth, panelClientWidth, docOverflow, panelOverflow };
        });
        expect(metrics.docOverflow, `${stage} @ ${vp.width}x${vp.height}: ${JSON.stringify(metrics)}`).toBe(false);
        expect(metrics.panelOverflow, `${stage} @ ${vp.width}x${vp.height}: ${JSON.stringify(metrics)}`).toBe(false);
      }
    };

    // Check layout overflow with loaded resource + plan state
    await checkViewportsNoOverflow("plan-ready");
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole("button", { name: "确认清理", exact: true }).click();
    await expect(resultRegion).toContainText("cleaned");
    expect(fs.existsSync(join(projectRoot, ".personal-agent", "runtime", "ui-tmp"))).toBe(false);

    // Check layout overflow across all required viewports after cleanup result
    await checkViewportsNoOverflow("post-cleanup");
    await page.setViewportSize({ width: 1440, height: 900 });

    // Create backup + restored read-only copy and verify UI disables mutations cleanly
    const bkDir = join(base, "backups");
    fs.mkdirSync(bkDir, { recursive: true });
    const bk = await createBackup(store, {
      projectId: store.projectId,
      operationId: "ui-bk-ro",
      destinationRoot: bkDir,
      includeProjectPaths: [],
    });
    const roTarget = join(base, "ro-copy");
    restoreBackup({
      operationId: "ui-rst-ro",
      backupPath: bk.backupPath,
      expectedProjectId: store.projectId,
      expectedManifestHash: bk.manifestHash,
      targetRoot: roTarget,
    });

    await page.getByLabel("restore-target").fill(roTarget);
    await page.locator("summary", { hasText: "高级恢复参数" }).click();
    await page.getByLabel("backup-path").fill(bk.backupPath);
    await page.getByLabel("backup-manifest-hash").fill(bk.manifestHash);
    await page.evaluate(async ({ tok, path }) => {
      await fetch("/api/workspace", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pa-token": tok },
        body: JSON.stringify({ path }),
      });
    }, { tok: token, path: roTarget });
    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "备份与空间", exact: true }).click();
    await expect(page.getByRole("button", { name: "生成清理计划", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "确认清理", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "继续清理", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "刷新空间统计", exact: true })).toBeEnabled();
  } finally {
    await server.close();
    host.store?.close();
  }
});

test("D02-F05: browser recovers pending cleanup across reload, handles multi-op selection & malformed locators", async ({
  page,
}) => {
  const buildDir = process.env.PA_BUILD_DIR;
  if (!buildDir) throw new Error("PA_BUILD_DIR is required");

  const base = makeRoot();
  const projectRoot = join(base, "proj-reload");
  const store = WorkspaceStore.initialize(projectRoot, "Reload Recovery Workspace", [
    { name: "Implementation", kind: "implementation" },
  ]);
  const task = draftTask(store, "Reload Task", "req-ui-rel-t");
  const round = draftRound(store, task.id, "Round 1", "req-ui-rel-r");
  const sumStore = new RoundSummaryStore(store);
  sumStore.writeSummary({
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: "sum-ui-rel-1",
    expectedVersion: 0,
    summary: {
      result: "verified",
      changes: "Initial",
      validation: "Pass",
      importantDefects: "None",
      remaining: "None",
      limitations: "None",
    },
  });

  const outDir = join(store.dataPath, "runtime", "reload-run");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(join(outDir, "a.log"), "alpha", "utf8");
  fs.writeFileSync(join(outDir, "b.log"), "beta", "utf8");
  const resStore = new ResourceStore(store);
  const rec = resStore.register({
    projectId: store.projectId,
    operationId: "reg-ui-rel-1",
    kind: "temporary",
    path: ".personal-agent/runtime/reload-run",
    producerId: "tmp-ui-rel-1",
    taskId: task.id,
    roundId: round.id,
    consumer: {
      consumerId: "c-ui-rel-1",
      taskId: task.id,
      roundId: round.id,
      reason: "scratch",
      releaseCondition: "closed",
      nextTrigger: "cleanup",
    },
  });
  resStore.markMaterialized(rec.resourceId);

  const lifecycle: LifecycleProvider = {
    readRound: ({ projectId, taskId, roundId }) => {
      const cur = sumStore.getSummary(roundId).locator;
      return {
        projectId,
        taskId,
        roundId,
        version: 1,
        verdict: "verified",
        permission: "closed",
        adoption: "applied",
        summary: { version: cur.version, path: cur.path, contentHash: cur.contentHash },
        activeInputs: [],
        unresolvedPins: [],
        releasableConsumerIds: ["c-ui-rel-1"],
      };
    },
  };
  const host: WorkspaceHost = { store, lifecycle };
  const token = "ui-reload-token-1234";
  const server = await startServer(host, {
    token,
    staticDir: resolve(buildDir),
  });

  try {
    await page.addInitScript((tok) => {
      localStorage.setItem("pa_token", tok);
    }, token);

    await page.goto(server.url);
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "备份与空间", exact: true }).click();
    await page.getByRole("button", { name: "刷新空间统计", exact: true }).click();
    await page.getByRole("button", { name: "释放引用 c-ui-rel-1" }).click();
    await expect(page.getByRole("button", { name: "释放引用 c-ui-rel-1" })).toBeHidden();
    await page.getByRole("checkbox", { name: `清理资源 ${rec.resourceId}` }).check();
    await page.getByRole("button", { name: "生成清理计划", exact: true }).click();
    await expect(page.locator(".space-result-region")).toContainText("已生成清理计划");

    // Simulate EBUSY during first execute, then reload before continuing recovery
    const origUnlink = fs.unlinkSync.bind(fs);
    let injected = false;
    (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = ((p: fs.PathLike) => {
      if (String(p).includes(".cleanup-quarantine") && !injected) {
        injected = true;
        const err = new Error("EBUSY: busy") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origUnlink(p);
    }) as typeof fs.unlinkSync;
    try {
      await page.getByRole("button", { name: "确认清理", exact: true }).click();
      await expect(page.locator(".space-result-region")).toContainText("部分或受阻清理");
    } finally {
      (fs as unknown as { unlinkSync: typeof fs.unlinkSync }).unlinkSync = origUnlink;
    }

    // Intercept malformed locator check on reload -> blocked without auto recovery
    await page.route("**/api/state", async (route) => {
      const resp = await route.fetch();
      const json = await resp.json();
      if (Array.isArray(json.spaceOperations) && json.spaceOperations.length > 0) {
        json.spaceOperations = [{ ...json.spaceOperations[0], expectedPlanHash: "bad-hash" }];
      }
      await route.fulfill({ response: resp, json });
    });
    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "备份与空间", exact: true }).click();
    await expect(page.locator(".space-result-region [role='alert']")).toContainText("恢复定位信息损坏");
    await expect(page.getByRole("button", { name: "继续清理", exact: true })).toBeDisabled();
    await page.unroute("**/api/state");

    // Multiple recoverable operations require explicit selection
    await page.route("**/api/state", async (route) => {
      const resp = await route.fetch();
      const json = await resp.json();
      if (Array.isArray(json.spaceOperations) && json.spaceOperations.length === 1) {
        const first = json.spaceOperations[0];
        json.spaceOperations = [
          first,
          { ...first, operationId: `${first.operationId}-second`, planId: `${first.planId}-second` },
        ];
      }
      await route.fulfill({ response: resp, json });
    });
    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "备份与空间", exact: true }).click();
    await expect(page.getByLabel("recovery-operation-select")).toBeVisible();
    await expect(page.getByRole("button", { name: "继续清理", exact: true })).toBeDisabled();
    const firstOptionVal = await page.locator("select[aria-label='recovery-operation-select'] option").nth(1).getAttribute("value");
    await page.getByLabel("recovery-operation-select").selectOption(firstOptionVal!);
    await expect(page.getByRole("button", { name: "继续清理", exact: true })).toBeEnabled();
    await page.unroute("**/api/state");

    // Clean reload with single valid backend locator enables 继续清理 and completes cleanup
    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "备份与空间", exact: true }).click();
    const continueBtn = page.getByRole("button", { name: "继续清理", exact: true });
    await expect(continueBtn).toBeEnabled();
    await continueBtn.click();
    await expect(page.locator(".space-result-region")).toContainText("继续清理完成");
    await expect(continueBtn).toBeDisabled();
    expect(fs.existsSync(outDir)).toBe(false);
  } finally {
    await server.close();
    host.store?.close();
  }
});
