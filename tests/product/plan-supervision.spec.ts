import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1366, height: 768 } });

const title = "调整每日路线的标题";
const body = title + "。请保留原来的介绍文字和天气提示，色彩层次统一。";
const criteria = "把文件内容改成 alpha-verified";
async function withPlan(page: Page, run: (file: string, calls: string[]) => Promise<void>, twoProviders = false) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const { CollaborationStore } = await import(moduleURL("packages/collaboration/collaboration-store.ts"));
  const base = mkdtempSync(join(resolve(PA_TEST_ROOT), "plan-session-"));
  const file = join(base, "input.txt");
  writeFileSync(file, "alpha\n");
  const store = WorkspaceStore.initialize(base, "手册", [
    { id: "impl", name: "阿青", kind: "implementation", backend: "deepseek-harness", agentConfig: "deepseek-harness" },
    { id: "review", name: "江潮", kind: "review", backend: "codex-app-server", agentConfig: "codex-app-server" },
  ]);
  new CollaborationStore(store).setConfig({
    expectedRevision: 0, requestId: "roles", implementationRoleId: "impl", reviewRoleId: "review", discussionRoleId: null,
  });
  store.sendMessage({ author:"owner", body });
  const fixture = resolve("tests/product/fixtures/codex-app-server.ts");
  const calls: string[] = [];
  const host: WorkspaceHost = {
    store, autoDiscoverEnabled:false,
    openAiApiConfig: { apiKey: twoProviders ? "mock-plan-openai" : undefined, env:{},
      fetchImpl: async () => { calls.push("openai"); throw new Error("Unexpected provider"); }},
    deepSeekApiConfig: { apiKey: "mock-plan-deepseek", fetchImpl:async () => {
      calls.push("deepseek");
      return new Response(JSON.stringify({
        choices:[{message:{role:"assistant",content:JSON.stringify({action:"wait",reason:"正在等待下一步。"})},finish_reason:"stop"}],
        usage:{prompt_tokens:15,completion_tokens:12},
      }));
    }},
    codexConfig: { executable: process.execPath, appServerArgs: [fixture, "watch-approved", join(base, "trace.jsonl")],
      versionArgs: [fixture, "--version", "ready"], expectedVersion: "0.169.0-alpha.11.1", model: "gpt-5.3-codex" },
    dshConfig: { executable: process.execPath, dshArgs: [
      resolve("tests/product/fixtures/dsh-runtime.ts"), "proposal-json", join(base, "dsh.jsonl"),
    ] },
  };
  const token = "test-plan-owner";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await run(file,calls);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    host.store?.close();
    rmSync(base, {recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
}

async function openPlan(page: Page) {
  await page.getByRole("button",{name:"整理为方案",exact:true}).click();
  const editor = page.getByRole("dialog",{name:"整理为方案"});
  await expect(editor.getByLabel("目标",{exact:true})).toHaveValue(title);
  await expect(editor.getByLabel("方案内容")).toHaveValue(body);
  await expect(editor.getByPlaceholder("每行一个已有文件或目录")).toHaveCount(0);
  await editor.getByLabel("文件路径 1").fill("input.txt");
  await editor.getByLabel("验收条件",{exact:true}).fill(criteria);
  return editor;
}

test("an unavailable reviewer model blocks both submission paths and keeps the plan editable through settings", async ({page}) => {
  await withPlan(page, async (file,calls) => {
    let invalid = true;
    const writes: string[] = [];
    page.on("request",request => {
      if (request.method() === "POST" && request.url().endsWith("/review")) writes.push(request.url());
    });
    await page.route("**/api/execution/preview",async route => {
      const response = await route.fetch();
      const result = await response.json();
      if (invalid && result.phase === "verification") Object.assign(result,{
        modelMismatch:true,available:false,reason:"unsupported model",access:"none",
      });
      await route.fulfill({response,json:result});
    });
    const editor = await openPlan(page);
    await expect(editor.getByLabel("执行预检")).toContainText("江潮 的模型 gpt-5.3-codex 不可用");
    await expect(editor.getByRole("button",{name:"保存并送审"})).toBeDisabled();
    await editor.getByRole("button",{name:"成员设置"}).click();
    await expect(page.getByLabel("group-settings",{exact:true})).toBeVisible();
    await expect(editor).not.toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor.getByLabel("验收条件",{exact:true})).toHaveValue(criteria);
    await expect(editor.getByLabel("文件路径 1")).toHaveValue("input.txt");
    await page.setViewportSize({width:320,height:568});
    await expect(editor.getByRole("button",{name:"保存方案",exact:true})).toBeInViewport({ratio:.99});
    expect(await editor.locator(".plan-dialog-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await editor.getByRole("button",{name:"保存方案",exact:true}).click();
    const card = page.getByTestId("plan-card");
    await expect(card.getByRole("button",{name:"检查成员设置"})).toBeVisible();
    await expect(card.getByRole("button",{name:"提交独立审核"})).toHaveCount(0);
    invalid = false;
    await card.getByRole("button",{name:"重新检查"}).click();
    await expect(card.getByRole("button",{name:"提交独立审核"})).toBeEnabled();
    expect(writes).toEqual([]);
    expect(calls).toEqual([]);
    expect(readFileSync(file,"utf8")).toBe("alpha\n");
  });
});

test("a plan starts one bounded watch with an explicitly chosen provider, opens activity and hands control back", async ({page}) => {
  test.setTimeout(60000);
  await withPlan(page, async (file,calls) => {
    const submissions: any[] = [];
    const editor = await openPlan(page);
    await editor.getByRole("button",{name:"保存并送审"}).click();
    const card = page.getByTestId("plan-card");
    await expect(card).toContainText("审核人建议批准方案。",{timeout:16000});
    page.on("request",r=>{if (r.url().endsWith("/watch/plan")) submissions.push(r.postDataJSON());});
    await card.getByRole("button",{name:"托管这份方案"}).click();
    const panel = card.getByRole("region",{name:"方案托管"});
    await expect(panel).toContainText("只跟进第 1 版");
    await expect(panel).toContainText("最后由你采纳");
    const start = panel.getByRole("button",{name:"开始托管"});
    await expect(start).toBeDisabled();
    await panel.getByLabel("托管模型").selectOption("deepseek-api");
    expect(calls).toEqual([]);
    await start.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
    await expect(panel.getByRole("button",{name:"暂停并接手"})).toBeVisible();
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      version:1,viewerRoleId:"owner",backendId:"deepseek-api",
      fingerprint:expect.any(String),planId:expect.any(String),requestId:expect.any(String),
    });
    await expect.poll(()=>calls).toEqual(["deepseek"]);
    await expect(card.getByRole("button",{name:"批准并开始实施"})).toHaveCount(0);
    await panel.getByRole("button",{name:"查看动态"}).click();
    const activity = page.getByRole("region",{name:"跟进动态"});
    await expect(activity).toContainText(title+" · 第 1 版");
    await expect(activity).not.toContainText(submissions[0].fingerprint);
    await expect(activity).toContainText("正在等待下一步。");
    await page.getByRole("button",{name:"关闭助手"}).click();
    await panel.getByRole("button",{name:"暂停并接手"}).click();
    await expect(panel).toContainText("跟进暂停");
    await expect(card.getByRole("button",{name:"批准并开始实施"})).toBeEnabled();
    await page.reload();
    await expect(panel).toContainText("跟进暂停");
    await expect(card.getByRole("button",{name:"托管这份方案"})).toHaveCount(0);
    expect(readFileSync(file,"utf8")).toBe("alpha\n");
    expect(submissions).toHaveLength(1);
    expect(calls).toEqual(["deepseek"]);
  },true);
});
