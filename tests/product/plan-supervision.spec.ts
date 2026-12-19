import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import { projectFile, projectFiles } from "../../apps/web/src/features/workbench/projectFiles.ts";
import { suggestedPaths } from "../../apps/web/src/features/delegation/assistant.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1366, height: 768 } });

const title = "调整每日路线的标题";
const body = title + "。请保留原来的介绍文字和天气提示，色彩层次统一。";
const criteria = "把文件内容改成 alpha-verified";

test("absolute file inputs are converted only below the active root with exact path segments", () => {
  const root = "D:\\日记 Space\\Summer";
  expect(projectFile(root,'"d:\\日记 Space\\summer\\Docs\\河流.md"')).toEqual({path:"Docs/河流.md"});
  expect(projectFile(root,"'D:/日记 Space/SUMMER/a b.txt'")).toEqual({path:"a b.txt"});
  expect(projectFile(root,".\\docs\\one.txt")).toEqual({path:"docs/one.txt"});
  expect(projectFiles(root,"docs/one.txt\r\nD:/日记 Space/Summer/Note.md").paths).toEqual(["docs/one.txt","Note.md"]);
  expect(projectFile("/opt/current","/opt/current/Guide.md")).toEqual({path:"Guide.md"});
  expect(projectFile("/opt/current","/opt/CURRENT/Guide.md").error).toBeTruthy();
  for (const value of [
    root, root+"-copy/Note.md",root+"/../Summer/Note.md",root+"/./Note.md",root+"//file",
    "D:Note.md","D:/Note.md","C:/日记 Space/Summer/Note.md", "../Note.md","/Note.md",
    "\\\\server\\share\\Note.md","\\\\?\\D:\\日记 Space\\Summer\\Note.md",
    "file:///D:/日记 Space/Summer/Note.md",root+"/file:part","'"+root+"/foo",
  ]) expect(projectFile(root,value).error, value).toBeTruthy();
  expect(suggestedPaths("修改 D:\\其他目录\\index.txt")).toEqual([]);
});

test("plan scope and one-off file authorization show relative paths and block another project", async ({page}) => {
  await withPlan(page, async (file,calls) => {
    const editor = await openPlan(page);
    const outside = dirname(file) + "-copy/input.txt";
    const path = editor.getByLabel("文件路径 1");
    await path.fill(outside);
    await expect(editor.getByRole("alert")).toContainText("不在当前项目内");
    await expect(editor.getByRole("button",{name:"保存方案",exact:true})).toBeDisabled();
    await path.fill('"'+file+'"');
    await path.blur();
    await expect(path).toHaveValue("input.txt");
    await editor.getByRole("button",{name:"添加参考文件"}).click();
    const other = editor.getByPlaceholder("每行一个已有文件或目录");
    await other.fill("notes.md\n"+outside);
    await expect(editor.getByRole("alert")).toContainText("第 2 行");
    await other.fill("notes.md\n"+file);
    await other.blur();
    await expect(other).toHaveValue("notes.md\ninput.txt");
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"助手",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:"助手",exact:true});
    await dialog.getByLabel("告诉助手").fill("修改文件标题");
    await dialog.getByRole("button",{name:"助手详情"}).click();
    await dialog.getByRole("button",{name:"手动交办"}).click();
    const files = dialog.getByLabel("添加文件路径");
    await files.fill(file+"\n"+outside);
    await expect(dialog.getByRole("alert")).toContainText("不在当前项目内");
    await expect(dialog.getByRole("button",{name:"确认托管",exact:true})).toBeDisabled();
    await files.fill("'"+file+"'");
    await files.blur();
    await expect(files).toHaveValue("input.txt");
    await dialog.getByRole("button",{name:"完成添加"}).click();
    await expect(dialog.getByRole("button",{name:"移除 input.txt"})).toBeVisible();
    await expect(dialog.getByRole("button",{name:"确认托管",exact:true})).toBeEnabled();
    expect(calls).toHaveLength(0);
  });
});
async function withPlan(page: Page, run: (file: string, calls: string[], store: NonNullable<WorkspaceHost["store"]>) => Promise<void>,
  twoProviders = false, scenario = "watch-approved") {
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
    codexConfig: { executable: process.execPath, appServerArgs: [fixture, scenario, join(base, "trace.jsonl")],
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
    await run(file,calls,store);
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

test("only a bound review request folds, keeping raw copy and paged search intact", async ({page}) => {
  test.setTimeout(45000);
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {value:{
    writeText:async (text:string) => { document.documentElement.dataset.copied = text; },
  }}));
  await withPlan(page,async (_file,_calls,store) => {
    const editor = await openPlan(page);
    await editor.getByRole("button",{name:"保存并送审"}).click();
    await expect(page.getByTestId("plan-card")).toContainText("审核人建议批准方案。",{timeout:16000});
    const original = store.listMessages().find(item => item.body.startsWith("[方案评审]"))!;
    const opinion = page.getByTestId("plan-card").locator(".plan-review-opinion");
    await expect(opinion.locator("summary")).toContainText("审核人建议批准方案。");
    await expect(opinion).not.toHaveAttribute("open", "");
    await expect(page.locator(".msg-agent-body").filter({hasText:"已核对逐文件范围"})).toBeVisible();
    await expect(page.locator(".at-criteria")).toContainText("1. " + criteria);
    await expect(page.locator(".at-criteria")).not.toContainText("A1");
    const row = page.locator('[data-entry-id="msg:' + original.id + '"]');
    await expect(row.locator("summary")).toContainText("已送独立审核");
    await expect(row.locator(".msg-user-right")).toHaveCount(0);
    await expect(row.locator("pre")).toBeHidden();
    await row.locator("summary").press("Enter");
    await expect(row.locator("pre")).toBeVisible();
    expect(await row.locator("pre").textContent()).toBe(original.body);
    await row.getByRole("button",{name:"复制",exact:true}).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.copied)).toBe(original.body);
    for (let i=0; i<60; i++) store.sendMessage({author:"owner",body:"历史消息 " + i});
    const own = store.sendMessage({author:"owner",body:"[方案评审] 这是一条普通消息"});
    const legacy = store.sendMessage({author:"user",body:"[Plan Review Request]\nPlan ID: ordinary\n\n普通文本"});
    await page.reload();
    for (const message of [own,legacy]) {
      const live = page.locator('[data-entry-id="msg:' + message.id + '"]');
      await expect(live.locator(".msg-user-body")).toContainText(message.body.split("\n")[0]);
      await expect(live.getByRole("button",{name:"整理为方案"})).toBeVisible();
      await expect(live.locator(".timeline-review-request")).toHaveCount(0);
    }
    await expect(row).toHaveCount(0);
    await expect(opinion).toHaveAttribute("open", "");
    await expect(opinion).toContainText("已核对逐文件范围");
    await page.keyboard.press("Control+f");
    const input = page.getByRole("searchbox",{name:"消息关键词"});
    await input.fill("input.txt (modify)");
    await expect(row).toHaveClass(/at-found/);
    await expect(row.locator("pre")).toBeInViewport();
    expect(await row.locator("pre").textContent()).toBe(original.body);
    await input.press("Escape");
    await expect(row.locator("pre")).toBeHidden();
    expect(store.getMessage(original.id).body).toBe(original.body);

    // An identical review in chat must never hide a question or blocker in the card.
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      const plan = data.collaboration.plans[0];
      plan.reviewBrief = "请确认要保留哪份原稿。\nUSER CONFIRMATION: REQUIRED\nPLAN REVIEW BLOCKED";
      data.messages.unshift({...store.getMessage(plan.reviewResultMessageId),body:plan.reviewBrief});
      await route.fulfill({response,json:data});
    });
    await page.reload();
    await expect(opinion).toHaveAttribute("open", "");
    await expect(opinion.getByText("请确认要保留哪份原稿。")).toBeVisible();
  });
});

test("two plan requests stay independently folded, searchable and readable in both themes", async ({ page }) => {
  test.setTimeout(120000);
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async (text: string) => { document.documentElement.dataset.copied = text; },
  } }));
  await withPlan(page, async (file, _calls, store) => {
    const other = "单独修改 route.md 的标题";
    writeFileSync(join(dirname(file), "route.md"), "路线\n");
    store.sendMessage({ author: "owner", body: other });
    await page.reload();
    for (const [index, text, path] of [[0, body, "input.txt"], [1, other, "route.md"]] as const) {
      const source = page.locator("article.msg-user-right").filter({ hasText: text });
      await source.hover();
      await source.getByRole("button", { name: "整理为方案" }).click();
      const editor = page.getByRole("dialog", { name: "整理为方案" });
      if (index) await editor.getByLabel("归属任务").selectOption("");
      await editor.getByLabel("文件路径 1").fill(path);
      await editor.getByLabel("验收条件", { exact: true }).fill(path + " 的第一行已修改");
      await editor.getByRole("button", { name: "保存并送审" }).click();
      await expect(page.getByTestId("plan-card").filter({ hasText: "审核人建议批准方案。" }))
        .toHaveCount(index + 1, { timeout: 30000 });
    }
    const originals = store.listMessages().filter(m => m.body.startsWith("[方案评审]"));
    expect(originals).toHaveLength(2);
    const row = (id: string) => page.locator('[data-entry-id="msg:' + id + '"]');
    const [first, second] = originals.map(m => row(m.id));
    const requests = page.locator(".timeline-review-request");
    await expect(requests).toHaveCount(2);
    await expect(requests.locator("pre")).toHaveCount(0);
    // A native disclosure state change is not a request to inspect either prompt.
    await requests.evaluateAll(rows => rows.forEach(el => el.setAttribute("open", "")));
    await expect(page.locator(".timeline-review-request[open]")).toHaveCount(0);
    await expect(requests.locator("pre")).toHaveCount(0);
    await second.locator("summary").click();
    await expect(first.locator("pre")).toHaveCount(0);
    expect(await second.locator("pre").textContent()).toBe(originals[1].body);
    for (const theme of ["dark", "light"]) {
      if (theme === "light") await page.getByRole("button", { name: "切换深浅主题" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect.poll(() => second.locator("pre").evaluate(el => {
        const style = getComputedStyle(el);
        const luminance = (rgb: string) => {
          const [r, g, b] = (rgb.match(/[\d.]+/g) ?? []).map(value => {
            const c = Number(value) / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const fg = luminance(style.color), bg = luminance(style.backgroundColor);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      })).toBeGreaterThanOrEqual(4.5);
      await second.screenshot({ path: test.info().outputPath("review-" + theme + ".png") });
    }
    await second.locator("summary").press("Enter");
    await expect(requests.locator("pre")).toHaveCount(0);
    await page.keyboard.press("Control+f");
    const search = page.getByRole("searchbox", { name: "消息关键词" });
    await search.fill("input.txt (modify)");
    await expect(first.locator("pre")).toBeVisible();
    await expect(second.locator("pre")).toHaveCount(0);
    await search.fill("route.md (modify)");
    await expect(second.locator("pre")).toBeVisible();
    await expect(first.locator("pre")).toHaveCount(0);
    await search.press("Escape");
    await expect(requests.locator("pre")).toHaveCount(0);

    const own = store.sendMessage({ author: "owner", body: originals[0].body });
    const copied = store.sendMessage({ author: "user", body: originals[1].body });
    await page.route("**/api/state?*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      for (const discussion of data.collaboration.discussions) {
        if (discussion.triggerMessageId === originals[0].id) discussion.candidateId = "unverified";
        if (discussion.triggerMessageId === originals[1].id) discussion.triggerMessageId = own.id;
      }
      await route.fulfill({ response, json: data });
    });
    try {
      await page.reload();
      for (const message of [...originals, own, copied]) {
        const visible = row(message.id);
        await expect(visible.locator(".msg-user-body")).toContainText("[方案评审]");
        await visible.hover();
        await visible.getByRole("button", { name: "复制", exact: true }).click();
        await expect.poll(() => page.evaluate(() => document.documentElement.dataset.copied)).toBe(message.body);
      }
      await expect(requests).toHaveCount(0);
    } finally {
      await page.unrouteAll({ behavior: "wait" });
    }
  });
});

test("a failed bound review is distinguished from an active or successful submission", async ({page}) => {
  await withPlan(page,async (file) => {
    const editor = await openPlan(page);
    await editor.getByRole("button",{name:"保存并送审"}).click();
    const request = page.locator(".timeline-review-request");
    await expect(request.locator("summary")).toContainText("独立审核失败",{timeout:16000});
    await expect(request.locator("pre")).toBeHidden();
    await expect(page.getByTestId("plan-card").getByRole("button",{name:"提交独立审核"})).toBeVisible();
    expect(readFileSync(file,"utf8")).toBe("alpha\n");
  },false,"fail-all");
});

test("a plan never defaults to the local Codex login and sends the displayed model only after selection", async ({page}) => {
  const local = {backendId:"codex-cli",model:"gpt-local",available:true};
  const submissions: any[] = [];
  await page.route("**/api/delegations?*",async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({response,json:{...data,providers:[local]}});
  });
  await page.route("**/api/delegations/watch/plan",async route => {
    submissions.push(route.request().postDataJSON());
    await route.fulfill({status:409,json:{error:"本机 Codex 模型已变化，请重新选择。",code:"CONFLICT"}});
  });
  await withPlan(page,async (file,calls) => {
    const editor = await openPlan(page);
    await editor.getByRole("button",{name:"保存并送审"}).click();
    const card = page.getByTestId("plan-card");
    await expect(card).toContainText("审核人建议批准方案。",{timeout:16000});
    await card.getByRole("button",{name:"托管这份方案"}).click();
    const panel = card.getByRole("region",{name:"方案托管"});
    const start = panel.getByRole("button",{name:"开始托管"});
    await expect(start).toBeDisabled();
    await expect(panel.getByLabel("托管模型")).toHaveValue("");
    await expect(panel.getByLabel("托管模型")).toContainText("使用登录账号额度");
    await panel.getByLabel("托管模型").selectOption("codex-cli");
    expect(submissions).toHaveLength(0);
    await start.click();
    await expect(panel.getByRole("alert")).toContainText("本机 Codex 模型已变化");
    expect(submissions).toEqual([expect.objectContaining({version:1,backendId:local.backendId,model:local.model})]);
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
