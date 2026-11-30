import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

const FIXTURE_SERVER = resolve("tests/product/fixtures/codex-app-server.ts");

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function activateWithKeyboard(page: import("@playwright/test").Page, button: import("@playwright/test").Locator) {
  await expect(button).toBeEnabled();
  for (let n = 0; n < 180; n += 1) {
    if (await button.evaluate((el) => document.activeElement === el)) {
      await page.keyboard.press("Enter");
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw new Error("keyboard target unreachable");
}

test("D08: DevelopmentRound keyboard dispatch, failed check -> retry round, conflict alert, and reload persistence", async ({ page }) => {
  test.setTimeout(90_000);
  const { startServer } = await import(pathToFileURL(resolve("apps/local-server/http.ts")).href);
  const { createCandidate } = await import(pathToFileURL(resolve("packages/workspace/candidates.ts")).href);

  const baseRoot = process.env.PA_TEST_ROOT ? resolve(process.env.PA_TEST_ROOT) : tmpdir();
  const buildDir = process.env.PA_BUILD_DIR ? resolve(process.env.PA_BUILD_DIR) : resolve("dist");
  const project = mkdtempSync(join(baseRoot, "p3-dev-e2e-"));
  const tracePath = join(project, "codex-dev-e2e-trace.jsonl");
  const checkScript = join(project, "check-e2e.mjs");

  writeFileSync(join(project, "input.txt"), "seed\n", "utf8");
  writeFileSync(
    checkScript,
    `import fs from "node:fs";
if (fs.readFileSync("input.txt", "utf8").trim() !== "verified-ok") process.exit(1);
`,
    "utf8",
  );
  const commands = [{ id: "check-e2e", argv: [process.execPath, checkScript], cwd: "." }];

  const host: WorkspaceHost = {
    store: null,
    codexConfig: {
      executable: process.execPath,
      expectedVersion: "0.169.0-alpha.11.1",
      model: "gpt-5.3-codex",
      versionArgs: [FIXTURE_SERVER, "--version", "ready", tracePath],
      appServerArgs: [FIXTURE_SERVER, "ready", tracePath],
    },
  };
  const token = "dev-flow-e2e-token";
  const server = await startServer(host, { token, staticDir: buildDir });

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        "x-pa-token": token,
        "origin": server.url,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return (await res.json()) as Record<string, unknown>;
  };

  try {
    await api("POST", "/api/workspace", { path: project, name: "P3 Dev Loop Workspace" });
    const rImpl = await api("POST", "/api/roles", {
      name: "Impl",
      kind: "implementation",
      agentConfig: "codex-app-server",
    });
    const rRev = await api("POST", "/api/roles", {
      name: "Review",
      kind: "review",
      agentConfig: "codex-app-server",
    });
    const state0 = await api("GET", "/api/state");
    const workspaceBinding = state0.workspaceBinding as Record<string, unknown>;
    await api("POST", "/api/providers/codex/check", { workspaceBinding });
    await api("POST", "/api/collaboration/config", {
      workspaceBinding,
      expectedRevision: 0,
      requestId: "e2e-cfg",
      implementationRoleId: rImpl.id,
      reviewRoleId: rRev.id,
      discussionRoleId: null,
    });

    let seq = 0;
    const freezeApprovedRound = async () => {
      seq += 1;
      const t = await api("POST", "/api/tasks", { title: `Task ${seq}`, requestId: `t-${seq}` });
      const rd = await api("POST", "/api/rounds", { taskId: t.id, title: `Round ${seq}`, requestId: `r-${seq}` });
      const cand = await createCandidate(host.store!, {
        projectId: host.store!.projectId,
        taskId: t.id as string,
        roundId: rd.id as string,
        inputs: ["input.txt"],
        exclusions: [],
        operationId: `c-${seq}`,
      });
      const planDraft = await api("POST", "/api/collaboration/plans", {
        workspaceBinding,
        requestId: `p-${seq}`,
        taskId: t.id,
        roundId: rd.id,
        candidateId: cand.candidateId,
        title: `Plan ${seq}`,
        body: "E2E plan body",
        paths: [{ path: "input.txt", operation: "modify" }],
        inputs: [{ path: "input.txt", hash: sha256Text(readFileSync(join(project, "input.txt"), "utf8")) }],
        acceptance: [{ id: "A1", assertion: JSON.stringify(commands[0]) }],
        visibility: [],
      });
      await api("POST", `/api/collaboration/plans/${planDraft.planId}/review`, {
        workspaceBinding,
        requestId: `pr-${seq}`,
        version: planDraft.version,
        fingerprint: planDraft.fingerprint,
        maxTurns: 1,
      });
      let planRev = planDraft;
      for (let i = 0; i < 600; i += 1) {
        const cur = await api("GET", `/api/collaboration/plans/${planDraft.planId}`);
        if (cur.state === "awaiting_user") {
          planRev = cur;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      const plan = await api("POST", `/api/collaboration/plans/${planDraft.planId}/decision`, {
        workspaceBinding,
        requestId: `pd-${seq}`,
        version: planDraft.version,
        fingerprint: planDraft.fingerprint,
        expectedRevision: planRev.revision,
        decision: "approve",
      });
      return await api("POST", "/api/development/rounds", {
        workspaceBinding,
        requestId: `frz-${seq}`,
        planId: plan.planId,
        version: plan.version,
        fingerprint: plan.fingerprint,
        commands,
      });
    };

    const runAndVerify = async (devRound: Record<string, unknown>, content: string) => {
      const disp = await api("POST", `/api/development/rounds/${devRound.id}/dispatch`, {
        workspaceBinding,
        requestId: `disp-${devRound.id}`,
        expectedRevision: devRound.revision,
        manifestHash: devRound.manifestHash,
      });
      let runId = "";
      for (let i = 0; i < 600; i += 1) {
        const q = (await api("GET", "/api/queue")) as unknown as Array<{
          id: string;
          state: string;
          runId: string | null;
        }>;
        const job = q.find((j) => j.id === disp.jobId);
        if (job && job.state === "succeeded" && job.runId) {
          runId = job.runId;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      const runningRound = await api("GET", `/api/development/rounds/${devRound.id}`);
      const candSource = join(project, ".personal-agent", "workspaces", devRound.candidateId as string, "source");
      writeFileSync(join(candSource, "input.txt"), content, "utf8");
      const sub = await api("POST", `/api/development/rounds/${devRound.id}/submit`, {
        workspaceBinding,
        requestId: `sub-${devRound.id}`,
        expectedRevision: runningRound.revision,
        manifestHash: runningRound.manifestHash,
        report: {
          runId,
          manifestHash: runningRound.manifestHash,
          files: [{ path: "input.txt", operation: "modify", sha256: sha256Text(content) }],
          success: true,
        },
      });
      return await api("POST", `/api/development/rounds/${devRound.id}/verify`, {
        workspaceBinding,
        requestId: `ver-${devRound.id}`,
        expectedRevision: sub.revision,
        manifestHash: sub.manifestHash,
      });
    };

    // 1. Freeze round 1, connect UI, and dispatch via keyboard
    await freezeApprovedRound();
    await page.goto(server.url);
    await page.getByLabel("session-token").fill(token);
    await page.getByRole("button", { name: "连接", exact: true }).click();

    const btn = (name: string) => page.getByRole("button", { name, exact: true });
    await activateWithKeyboard(page, btn("冻结派工").or(btn("下发实施")).first());
    await expect(page.getByText(/已下发|实施中/).first()).toBeVisible();

    // 2. Round 2 fails verification -> reload -> activate 开启修正轮 -> reload -> 修正轮 visible
    const r2 = await freezeApprovedRound();
    await runAndVerify(r2, "wrong\n");
    await page.reload();
    await expect(page.getByText(/验收失败/).first()).toBeVisible();

    await activateWithKeyboard(page, btn("开启修正轮").first());
    await page.reload();
    await expect(page.getByText(/修正轮/).first()).toBeVisible();

    // 3. Round 3 passes verification -> owner edits input.txt -> reload -> activate 确认回写 -> conflict visible & persisted across reload
    const r3 = await freezeApprovedRound();
    await runAndVerify(r3, "verified-ok\n");
    writeFileSync(join(project, "input.txt"), "owner edit", "utf8");
    await page.reload();
    await activateWithKeyboard(page, btn("确认回写").last());
    await expect(page.getByText(/冲突.*input.txt|input.txt.*冲突/).first()).toBeVisible();
    await page.reload();
    await expect(page.getByText(/冲突/).first()).toBeVisible();
    expect(readFileSync(join(project, "input.txt"), "utf8")).toBe("owner edit");

    // 4. P4-T02 round-003: closing failed round with active child retry shows blocked closure;
    // resolving conflict on Round 3 -> re-apply -> close via keyboard shows complete; GroupSettings shows both business and cleanup axes
    await activateWithKeyboard(page, btn("收尾关轮").first());
    await expect(page.getByText(/收尾阻断/).first()).toBeVisible();
    writeFileSync(join(project, "input.txt"), "seed\n", "utf8");
    await activateWithKeyboard(page, btn("重新确认回写").last());
    await expect(page.getByText(/已回写采用/).first()).toBeVisible();
    await activateWithKeyboard(page, btn("收尾关轮").last());
    await expect(page.getByText(/已收尾/).first()).toBeVisible();
    await page.getByRole("button", { name: "群设置", exact: true }).click();
    await page.getByRole("tab", { name: "备份与空间", exact: true }).click();
    await expect(page.getByText(/开发轮次收尾/)).toBeVisible();
    await expect(page.getByText(/收尾：.*清理：/).first()).toBeVisible();
  } finally {
    await server.close();
    await host.developmentLoop?.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    await host.codex?.close();
    host.store?.close();
    rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
