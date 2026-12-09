import { _electron as electron, expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const candidateTest = path.resolve(import.meta.dirname) === path.resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

const defaultExe = path.resolve(
  "D:/AgentGovernance/personal-agent-upgrade/scratch/P4-T03/round-002/desktop-dist/win-unpacked/Personal AI Organization.exe",
);

test("packaged Electron desktop workbench launches securely, enforces draft workspace binding, flushes draft on immediate close, and fits 4 widths", async () => {
  test.setTimeout(90_000);
  const exe = process.env.PA_DESKTOP_EXE ? path.resolve(process.env.PA_DESKTOP_EXE) : defaultExe;
  test.skip(!fs.existsSync(exe), `packaged executable not present at ${exe}`);

  const baseRoot = process.env.PA_TEST_ROOT
    ? path.resolve(process.env.PA_TEST_ROOT)
    : path.resolve("D:/AgentGovernance/personal-agent-upgrade/scratch/P4-T03/round-002/test-data");
  fs.mkdirSync(baseRoot, { recursive: true });
  const runDir = fs.mkdtempSync(path.join(baseRoot, "desktop-e2e-"));
  const dataRoot = path.join(runDir, "userData");
  const projectRoot = path.join(runDir, "中文 空格 项目");
  const projectRootB = path.join(runDir, "项目B");
  fs.mkdirSync(dataRoot, { recursive: true });

  const store = WorkspaceStore.initialize(projectRoot, "桌面端测试项目", [
    { name: "架构实施", kind: "implementation" },
    { name: "独立审核", kind: "review" },
  ]);
  const projectIdA = store.projectId;
  store.close();

  const storeB = WorkspaceStore.initialize(projectRootB, "桌面端项目B", [
    { name: "架构实施", kind: "implementation" },
  ]);
  const projectIdB = storeB.projectId;
  storeB.close();

  const launchEnv: Record<string, string> = {
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    WINDIR: process.env.WINDIR ?? "C:\\Windows",
    PATH: "",
    PA_DESKTOP_DATA_ROOT: dataRoot,
  };

  let app = await electron.launch({ executablePath: exe, env: launchEnv, timeout: 30_000 });
  try {
    const page = await app.firstWindow();
    const prefs = await app.evaluate(({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents as unknown as {
        getLastWebPreferences(): {
          contextIsolation?: boolean;
          sandbox?: boolean;
          nodeIntegration?: boolean;
        };
      };
      return wc.getLastWebPreferences();
    });
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.sandbox).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);

    const boot = await page.evaluate(() => window.desktopAPI!.bootstrap());
    expect("localUrl" in boot && boot.localUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
    const localUrl = (boot as { localUrl: string; sessionToken: string }).localUrl;
    const sessionToken = (boot as { localUrl: string; sessionToken: string }).sessionToken;

    const unauth = await fetch(new URL("/api/state", localUrl));
    expect([401, 403]).toContain(unauth.status);

    const bindRes = await fetch(new URL("/api/workspace", localUrl), {
      method: "POST",
      headers: {
        "x-pa-token": sessionToken,
        origin: new URL(localUrl).origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: projectRoot }),
    });
    expect(bindRes.ok).toBe(true);

    await page.reload();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    for (const tabName of ["成员与协作", "任务流程", "执行与恢复", "备份与空间"]) {
      await page.getByRole("tab", { name: tabName, exact: true }).click();
    }
    await page.getByRole("button", { name: "关闭 (Esc)", exact: true }).click();

    // DESK-F02: Real bridge rejects cross-project draft read/write while bound to Project A
    const crossRead = await page.evaluate(
      ({ rootB, pidB }) => window.desktopAPI!.draft.read({ workspaceRoot: rootB, projectId: pidB, viewer: "owner" }),
      { rootB: projectRootB, pidB: projectIdB },
    );
    expect(crossRead.ok).toBe(false);
    expect(crossRead.code).toBe("DESKTOP_WORKSPACE_MISMATCH");

    const crossWrite = await page.evaluate(
      ({ rootB, pidB }) =>
        window.desktopAPI!.draft.write({
          workspaceRoot: rootB,
          projectId: pidB,
          viewer: "owner",
          expectedRevision: 0,
          body: "unauthorized",
          selectedRoleIds: [],
          hadAttachments: false,
        }),
      { rootB: projectRootB, pidB: projectIdB },
    );
    expect(crossWrite.ok).toBe(false);
    expect(crossWrite.code).toBe("DESKTOP_WORKSPACE_MISMATCH");

    // Missing expectedRevision rejected
    const missingRevWrite = await page.evaluate(
      ({ rootA, pidA }) =>
        (window.desktopAPI!.draft.write as (p: Record<string, unknown>) => Promise<{ ok: boolean; code?: string }>)({
          workspaceRoot: rootA,
          projectId: pidA,
          viewer: "owner",
          body: "missing rev",
          selectedRoleIds: [],
          hadAttachments: false,
        }),
      { rootA: projectRoot, pidA: projectIdA },
    );
    expect(missingRevWrite.ok).toBe(false);
    expect(missingRevWrite.code).toBe("DESKTOP_INVALID_INPUT");

    for (const width of [1440, 1024, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflow).toBe(false);
    }

    // DESK-F03: Type draft and IMMEDIATELY close window (no blur, no 150ms wait)
    const input = page.getByLabel("输入消息", { exact: true });
    await input.fill("立即关闭草稿验证");
    await app.close();

    // Relaunch and verify immediate-close draft persisted across full process restart
    app = await electron.launch({ executablePath: exe, env: launchEnv, timeout: 30_000 });
    const page2 = await app.firstWindow();
    const boot2 = (await page2.evaluate(() => window.desktopAPI!.bootstrap())) as {
      localUrl: string;
      sessionToken: string;
    };
    const bind2 = await fetch(new URL("/api/workspace", boot2.localUrl), {
      method: "POST",
      headers: {
        "x-pa-token": boot2.sessionToken,
        origin: new URL(boot2.localUrl).origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: projectRoot }),
    });
    expect(bind2.ok).toBe(true);
    await page2.reload();
    await expect(page2.getByLabel("输入消息", { exact: true })).toHaveValue("立即关闭草稿验证");
  } finally {
    await app.close();
    try {
      fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // ignore scratch cleanup lock
    }
  }
});
