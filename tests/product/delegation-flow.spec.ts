import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkSummary } from "../../packages/graph/work-summary.ts";
import type { WatchState } from "../../packages/contracts/watch.ts";
import { findProjects, watchLinks } from "../../apps/web/src/features/delegation/assistant.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1366, height: 768 } });
const goal = "修改 index.html 的标题";
const paths = ["index.html"];
const chat = {reply:"我会保留标题以外的内容。",goal,paths};
const plan = {steps:[{role:"编辑",title:"修改标题",paths,acceptance:"标题显示新版"}]};
const patch = {summary:"已更新标题", files:[{path:paths[0],content:"<h1>新版</h1>"}]};
const verdict = {approved:true,summary:"标题符合要求"};
interface Fixture {
  root: string;
  host: WorkspaceHost;
  newProject: () => string;
  calls: string[];
  responses: unknown[];
}
async function withProject(page: Page, run: (f: Fixture) => Promise<void>, bound = true) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "assistant-"));
  const scratch = [root];
  const newProject = () => {
    const path = mkdtempSync(join(resolve(PA_TEST_ROOT), "assistant-switch-"));
    scratch.push(path);
    return path;
  };
  writeFileSync(join(root, "index.html"), "旧标题");
  const responses: unknown[] = [];
  const calls: string[] = [];
  const host: WorkspaceHost = {
    store: bound ? WorkspaceStore.initialize(root, "漫游手记", []) : undefined,
    autoDiscoverEnabled: false,
    openAiApiConfig: { fetchImpl: async () => { throw new Error("Unexpected provider"); } },
    deepSeekApiConfig: {
      apiKey: "mock-assistant-key",
      fetchImpl: async (_url, init) => {
        calls.push(String(init?.body));
        const reply = await responses.shift();
        if (!reply) throw new Error("Unexpected invocation");
        return new Response(JSON.stringify({
          choices:[{message:{role:"assistant",content:JSON.stringify(reply)},finish_reason:"stop"}],
          usage:{prompt_tokens: 44,completion_tokens:21},
        }));
      },
    },
  };
  const token = "assistant-ui-fixture";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await expect(page.getByRole("button", {name:"助手",exact:true})).toBeVisible();
    await run({root,calls,responses,host,newProject});
  } finally {
    try {
      // A watch refresh may still be reading route.fetch() after the last UI
      // assertion. Drain handlers while the server and response bodies exist.
      await page.unrouteAll({behavior:"wait"});
    } finally {
      await server.close();
      await host.orchestrator?.close();
      await host.queue?.close();
      host.store?.close();
      for (const path of scratch) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  }
}

async function openAssistant(page: Page) {
  await page.getByRole("button", {name:"助手",exact:true}).click();
  const dialog = page.getByRole("dialog", {name:"助手",exact:true});
  await expect(dialog).toBeVisible();
  return dialog;
}

async function showDetails(dialog: Locator) {
  await dialog.getByRole("button",{name:"助手详情", exact:true}).click();
}
async function returnToChat(dialog: Locator) {
  await dialog.getByRole("button",{name:"返回", exact:true}).click();
}
async function selectProvider(dialog: Locator) {
  await showDetails(dialog);
  await dialog.getByLabel("助手模型").selectOption("deepseek-api");
  await returnToChat(dialog);
}

test.describe("scaled desktop display", () => {
  test.use({deviceScaleFactor:1.5,viewport:{width:320,height:568}});
  test("details, project choices and closing the assistant leave the same unsent draft ready to type", async ({page}) => {
    await withProject(page, async ({calls}) => {
      const dialog = await openAssistant(page);
      const input = dialog.getByLabel("告诉助手");
      const project = dialog.getByRole("button",{name:"漫游手记"});
      const example = dialog.getByRole("button",{name:/帮我盯着这个项目/});
      const sample = (await example.textContent())!.replace("↘","");
      await example.click();
      await expect(input).toHaveValue(sample);
      await input.fill("下次回来接着写");
      await expect(input).toHaveValue("下次回来接着写");
      await input.clear();
      // Select the sample before the next paint, as a fast replacement does.
      // No deferred focus may then collapse the selection to the end.
      const selection = await example.evaluate(async button => {
        const field = button.closest("dialog")!.querySelector("textarea")!;
        (button as HTMLButtonElement).click();
        await Promise.resolve();
        const focused = document.activeElement === field;
        field.select();
        await new Promise(requestAnimationFrame);
        return { focused, start: field.selectionStart, end: field.selectionEnd };
      });
      expect(selection).toEqual({ focused: true, start: 0, end: sample.length });
      await page.keyboard.insertText("下次回来接着写");
      await expect(input).toHaveValue("下次回来接着写");
      await dialog.getByRole("button",{name:"查看详情"}).click();
      await expect(dialog.getByText(/每条消息调用/)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(input).toBeFocused();
      await showDetails(dialog);
      await project.click();
      await expect(dialog.getByLabel("助手项目目录")).toBeVisible();
      await expect(dialog.getByRole("button",{name:"打开并发送"})).toHaveCount(0);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.keyboard.press("Escape");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("下次回来接着写");
      await dialog.getByRole("button",{name:"关闭助手",exact:true}).click();
      await expect(dialog).toBeHidden();
      await page.setViewportSize({width:960,height:640});
      await openAssistant(page);
      await expect(input).toBeFocused();
      await page.keyboard.insertText("，封面先别改");
      await expect(input).toHaveValue("下次回来接着写，封面先别改");
      await input.press("Home");
      await input.press("ArrowRight");
      await showDetails(dialog);
      await returnToChat(dialog);
      await page.keyboard.insertText("一");
      await expect(input).toHaveValue("下一次回来接着写，封面先别改");
      await expect(dialog.getByRole("button",{name:"发送",exact:true})).toBeInViewport({ratio:0.99});
      expect(calls).toHaveLength(0);
    });
  });
});

test("assistant keeps the request local until a project is confirmed, and makes no assumption about duplicate names", async ({ page }) => {
  const two = [{name:"游记",path:"/local/a"}, {name:"游记",path:"/local/b"}];
  expect(findProjects(two,"请把游记交给助手")).toEqual(two);
  expect(findProjects(two,"托管 游记，继续处理")).toEqual(two);
  expect(findProjects(two,"托管 未知游记，继续处理")).toEqual([]);
  await withProject(page, async ({root,calls,responses}) => {
    responses.push({reply:"我可以先和你讨论这个问题。"});
    const dialog = await openAssistant(page);
    await dialog.getByLabel("告诉助手").fill("如果请你盯着项目，会做什么？");
    await dialog.getByRole("button",{name:"选项目",exact:true}).click();
    await dialog.getByLabel("助手项目目录").fill(root);
    expect(calls).toHaveLength(0);
    await dialog.getByRole("button",{name:"打开并发送",exact:true}).click();
    await expect(dialog).toContainText("我可以先和你讨论这个问题。");
    await expect(dialog.getByLabel("项目跟进")).toHaveCount(0);
    await expect(dialog.getByRole("button",{name:/核对托管范围/})).toHaveCount(0);
    expect(calls).toHaveLength(1);
    expect(readFileSync(join(root,paths[0]),"utf8")).toBe("旧标题");
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  }, false);
});

test("an unknown explicitly addressed project never sends a message to the current workspace", async ({page}) => {
  await withProject(page, async ({calls}) => {
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const request = "托管 不存在的项目，我今天不在，帮我盯着这个项目，遇到风险找我。";
    await dialog.getByLabel("告诉助手").fill(request);
    await dialog.getByLabel("告诉助手").press("Enter");
    await expect(dialog).toContainText("未找到「不存在的项目」");
    await dialog.getByRole("button",{name:"返回",exact:true}).click();
    await expect(dialog.getByLabel("告诉助手")).toHaveValue(request);
    await expect(dialog.getByRole("region",{name:"项目跟进"})).toHaveCount(0);
    expect(calls).toHaveLength(0);
  });
});

test("selecting a folder manually only keeps unsent text, never starting work", async ({page}) => {
  await withProject(page, async ({root,calls}) => {
    const dialog = await openAssistant(page);
    await dialog.getByLabel("告诉助手").fill(goal);
    await dialog.getByRole("button",{name:"选择项目"}).click();
    await dialog.getByLabel("助手项目目录").fill(root);
    await dialog.getByRole("button",{name:"确认打开",exact:true}).click();
    await expect(dialog.getByLabel("告诉助手")).toHaveValue(goal);
    await showDetails(dialog);
    await expect(dialog.getByRole("button",{name:"手动交办"})).toBeVisible();
    await returnToChat(dialog);
    expect(calls).toHaveLength(0);
    expect(readFileSync(join(root,paths[0]),"utf8")).toBe("旧标题");
  }, false);
});

test("one assistant message starts a project watch, survives the panel closing, and supports pause, resume and stop", async ({page}) => {
  await withProject(page, async ({root,calls,responses}) => {
    const request = "明天回来看成果，今天这边的活儿请持续推进，卡住了找我。";
    responses.push({reply:"会跟进项目。",watch:true,mode:"advance"});
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    await dialog.getByLabel("告诉助手").fill(request);
    await dialog.getByLabel("告诉助手").press("Enter");
    const card = dialog.getByRole("region",{name:"项目跟进"});
    await expect(card.getByRole("status")).toHaveText("跟进中");
    await expect(card.getByRole("button",{name:"暂停跟进"})).toBeVisible();
    await expect(dialog.getByRole("button",{name:/核对托管范围/})).toHaveCount(0);
    await expect(dialog.getByText("模型设置")).toHaveCount(0);
    await showDetails(dialog);
    const tools = dialog.getByRole("region",{name:"跟进详情"});
    await expect(tools).toContainText("可推进任务");
    await expect(tools).toContainText("不会取消已派发的任务");
    await tools.locator("summary").click();
    await expect(tools).toContainText(request);
    await expect(tools).toContainText("截止");
    await page.keyboard.press("Escape");
    await expect(dialog.getByLabel("告诉助手")).toBeFocused();
    await page.keyboard.press("Escape");
    const trigger = page.getByRole("button",{name:"助手",exact:true});
    await expect(trigger).toContainText("跟进中");
    await page.reload();
    await expect(trigger).toContainText("跟进中");
    await page.setViewportSize({width:320,height:568});
    await expect(trigger).toBeInViewport({ratio:0.99});
    await trigger.click();
    await dialog.getByRole("button",{name:"跟进动态"}).click();
    const progress = dialog.getByRole("region",{name:"跟进动态"});
    await expect(progress).toContainText("整个项目");
    await progress.getByRole("button",{name:"暂停跟进"}).click();
    await expect(progress.getByRole("status")).toHaveText("跟进暂停");
    await progress.getByRole("button",{name:"继续跟进"}).click();
    await expect(progress.getByRole("status")).toHaveText("跟进中");
    await dialog.getByRole("button",{name:"返回对话"}).click();
    await card.getByRole("button",{name:"暂停跟进"}).click();
    await expect(card.getByRole("status")).toHaveText("跟进暂停");
    await card.getByRole("button",{name:"继续跟进"}).click();
    await expect(card.getByRole("status")).toHaveText("跟进中");
    await showDetails(dialog);
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await tools.getByRole("button",{name:"停止",exact:true}).click();
    await tools.getByRole("button",{name:"确认停止"}).click();
    await expect(card.getByRole("status")).toHaveText("已停止");
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(calls).toHaveLength(1);
    expect(readFileSync(join(root,paths[0]),"utf8")).toBe("旧标题");
  });
});

test("a dropped watch reply reconciles once, with an attention badge and a direct way to take over", async ({page}) => {
  await withProject(page, async ({calls,responses}) => {
    responses.push({reply:"会观察这个任务。",watch:true,mode:"observe",taskTitle:"开发第 2 章"});
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    let sent = 0;
    await page.route("**/api/delegations/chat", async route => {
      sent++;
      await route.fetch();
      await route.abort();
    });
    await dialog.getByLabel("告诉助手").fill("请只跟进开发第 2 章这个任务，有情况找我。");
    await dialog.getByLabel("告诉助手").press("Enter");
    await expect(dialog.getByLabel("告诉助手")).toHaveValue("");
    await page.keyboard.press("Escape");
    const trigger = page.getByRole("button",{name:"助手",exact:true});
    await expect(trigger).toContainText("等你处理",{timeout:12000});
    await trigger.click();
    const card = dialog.getByRole("region",{name:"项目跟进"});
    await showDetails(dialog);
    await expect(dialog.getByRole("region",{name:"跟进详情"})).toContainText("仅观察");
    await returnToChat(dialog);
    await expect(card).toContainText("没有找到唯一匹配的任务");
    await expect(card.getByRole("button",{name:/查看待处理/})).toHaveCount(0);
    await card.getByRole("button",{name:/项目任务/}).click();
    await expect(page.getByRole("heading",{name:"项目任务"})).toBeVisible();
    expect(sent).toBe(1);
    expect(calls).toHaveLength(1);
  });
});

test("the real acknowledgement stays in chat, with controls and cost information outside the chat history", async ({page}) => {
  await withProject(page, async ({calls,responses}) => {
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const request = "跟进封面，只需要留意进展。";
    responses.push({reply:"我会留意。",watch:true,mode:"observe",taskTitle:"封面"}, {reply:"还没找到叫「封面」的任务。"});
    await dialog.getByLabel("告诉助手").fill(request);
    await dialog.getByLabel("告诉助手").press("Enter");
    const card = dialog.getByRole("region",{name:"项目跟进"});
    await expect(card.getByRole("status")).toHaveText("等你处理");
    const acknowledgement = await dialog.locator(".da-turn.assistant").first().innerText();
    expect(acknowledgement).toContain("进度");
    await dialog.getByLabel("告诉助手").fill("现在怎么样了？");
    await dialog.getByLabel("告诉助手").press("Enter");
    await expect(dialog.getByText("还没找到叫「封面」的任务。",{exact:true})).toBeVisible();
    await expect(dialog.locator(".da-turn.assistant")).toHaveCount(2);
    await expect(dialog.locator(".da-turn.user")).toHaveCount(2);
    await expect(dialog.locator(".da-turn")).toHaveText([request,acknowledgement,"现在怎么样了？","还没找到叫「封面」的任务。"]);
    expect(calls[1]).toContain(acknowledgement);
    await expect(card.getByRole("button",{name:/项目任务/})).toBeVisible();
    await expect(dialog).not.toContainText("预算上限");
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain("查看待处理");
    expect(calls[1]).not.toContain("模型按量计费");
  });
});

async function draftPlan(page: Page) {
  await page.getByTestId("message-body").fill("核对封面标题");
  await page.locator(".composer").getByRole("button",{name:"发送",exact:true}).click();
  await page.getByRole("button",{name:"整理为方案",exact:true}).click();
  await page.getByPlaceholder("项目内的相对文件路径").fill("index.html");
  await page.getByLabel("验收条件",{exact:true}).fill("保留封面原意");
  await page.getByRole("button",{name:"保存方案",exact:true}).click();
  await expect(page.getByTestId("plan-card")).toContainText("核对封面标题");
}

function watchFixture(rows: WorkSummary[]): WatchState {
  const now = new Date().toISOString();
  return {
    id:"fixture",mode:"observe",status:"watching",backendId:"deepseek-api",goal:"留意项目进度",
    createdAt:now,expiresAt:new Date(Date.now()+60000).toISOString(),summary:"需要你核对几个事项。",
    events:[],revision:1,usage:{requests:1,inputTokens:40,outputTokens:10,estimatedCostUsd:0},
    pendingItems: rows.map(({kind,id,taskId,updatedAt}) => ({kind,id,taskId,updatedAt,at:now,reason:"需要核对"})),
  };
}

test("a cold local watch resumes once with its original model and never opts chat in", async ({page}) => {
  const local = {backendId:"codex-cli",model:"local-original",available:true} as const;
  let watch:WatchState = {...watchFixture([]),status:"paused",backendId:local.backendId,model:local.model,
    summary:"项目重开后可继续。",usage:{requests:1,inputTokens:0,outputTokens:0}};
  let available = false;
  let reconnected = false;
  const requests:string[] = [];
  await page.route("**/api/delegations?*",async route => {
    if (available && !reconnected) {
      reconnected = true;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
    }
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),watch,providers:available ? [local] : []}});
  });
  await page.route("**/api/backends/probe",async route => {
    requests.push("probe");
    expect(route.request().postDataJSON().backend).toBe("codex-app-server");
    available=true;
    await route.fulfill({json:{results:{"codex-app-server":{ok:true}}}});
  });
  await page.route("**/api/delegations/watch/resume",async route => {
    requests.push("resume");
    expect(route.request().postDataJSON()).toMatchObject({id:watch.id,expectedRevision:1,viewerRoleId:"owner"});
    watch = {...watch,status:"watching",revision:2,summary:"已继续跟进，沿用剩余额度。"};
    await route.fulfill({json:watch});
  });
  await page.route("**/api/delegations/chat",async route => {
    requests.push("chat");
    await route.fulfill({json:{reply:"未授权的消息"}});
  });
  await withProject(page,async ({calls}) => {
    const dialog=await openAssistant(page);
    const resume=dialog.getByRole("button",{name:"继续跟进",exact:true});
    await expect(resume).toBeVisible();
    await expect(dialog.getByRole("button",{name:/查找本机 Codex|重新检查 Codex|使用本机 Codex|配置 API Key|发送/})).toHaveCount(0);
    expect(requests).toEqual([]);
    await resume.evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
    await expect(dialog.getByRole("button",{name:"暂停跟进"})).toBeEnabled();
    await expect(dialog.getByRole("button",{name:/查找本机 Codex|使用本机 Codex|配置 API Key|发送/})).toHaveCount(0);
    expect(requests).toEqual(["probe","resume"]);
    const input=dialog.getByLabel("告诉助手");
    await input.fill("进度如何？");
    await input.press("Enter");
    await expect(dialog.getByLabel("助手模型")).toHaveValue("");
    await dialog.getByLabel("助手模型").selectOption("codex-cli");
    await returnToChat(dialog);
    await expect(input).toHaveValue("进度如何？");
    await expect(dialog.getByRole("button",{name:"发送",exact:true})).toBeEnabled();
    expect(requests).toEqual(["probe","resume"]);
    expect(calls).toEqual([]);
  });
});

test("resuming a local watch rejects a missing login, changed model and swapped watch", async ({page}) => {
  let watch:WatchState = {...watchFixture([]),status:"paused",backendId:"codex-cli",model:"local-original",
    summary:"已暂停跟进。",usage:{requests:1,inputTokens:0,outputTokens:0}};
  let probes=0;
  const writes:string[] = [];
  await page.route("**/api/delegations?*",async route => {
    const response=await route.fetch();
    const providers=probes < 2 ? [] : [{backendId:"codex-cli",available:true,model:probes===2?"changed":"local-original"}];
    await route.fulfill({response,json:{...await response.json(),watch,providers}});
  });
  await page.route("**/api/backends/probe",async route => {
    probes++;
    if(probes===3)watch={...watch,id:"replacement"};
    await route.fulfill({json:{results:{"codex-app-server":{ok:probes>1}}}});
  });
  page.on("request",req => {
    if(req.method()==="POST" && req.url().includes("/api/delegations")) writes.push(req.url());
  });
  await withProject(page,async ({calls}) => {
    const dialog=await openAssistant(page);
    const resume=dialog.getByRole("button",{name:"继续跟进"});
    for (const reason of ["检查安装、登录","local-original 不可用","跟进状态已更新"]) {
      await resume.click();
      await expect(dialog.getByRole("alert")).toContainText(reason);
      await expect(resume).toBeEnabled();
      await expect(dialog.getByRole("button",{name:"暂停跟进"})).toHaveCount(0);
    }
    expect(probes).toBe(3);
    expect(writes).toEqual([]);
    expect(calls).toEqual([]);
  });
});

test("local Codex is opt-in after probing, preserves the question and never approves a one-off file edit", async ({page}) => {
  const local = {backendId:"codex-cli",model:"gpt-local",available:true} as const;
  let probed = false;
  const probes: unknown[] = [];
  const posts: any[] = [];
  let watch: WatchState | undefined;
  await page.route("**/api/delegations?*",async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({response,json:{...data,watch,providers:probed ? [local] : []}});
  });
  await page.route("**/api/backends/probe",async route => {
    probes.push(route.request().postDataJSON());
    probed = true;
    await route.fulfill({json:{results:{"codex-app-server":{ok:true}}}});
  });
  await page.route("**/api/delegations/chat",async route => {
    posts.push(route.request().postDataJSON());
    if (posts.length === 1) return route.fulfill({json:chat});
    watch = {...watchFixture([]), backendId:local.backendId, model:local.model,
      usage:{requests:1,inputTokens:40,outputTokens:10}};
    await route.fulfill({json:{reply:"我会跟进。",watch}});
  });
  await withProject(page,async ({calls}) => {
    await page.setViewportSize({width:320,height:568});
    const dialog = await openAssistant(page);
    const input = dialog.getByLabel("告诉助手");
    await input.fill(goal);
    expect(probes).toHaveLength(0);
    await dialog.getByRole("button",{name:"查找本机 Codex"}).click();
    const connect = dialog.getByRole("button",{name:/使用本机 Codex/});
    await expect(connect).toBeInViewport({ratio:0.99});
    await expect(connect).toContainText("使用登录账号额度");
    await expect(input).toHaveValue(goal);
    expect(probes).toEqual([expect.objectContaining({backend:"codex-app-server"})]);
    await expect(dialog.getByRole("button",{name:"发送",exact:true})).toHaveCount(0);
    await connect.click();
    await expect(input).toBeFocused();
    expect(posts).toHaveLength(0);
    await input.press("Enter");
    await expect(dialog).toContainText("指定文件修改请切换到 API");
    await expect(dialog).not.toContainText("核对托管范围");
    await showDetails(dialog);
    await dialog.getByRole("button",{name:"手动交办"}).click();
    await expect(dialog.getByRole("alert")).toContainText("指定文件修改请切换到 API");
    await expect(dialog.locator(".da-auth")).toHaveCount(0);
    await returnToChat(dialog);
    await input.fill("请跟进这个项目");
    await input.press("Enter");
    await dialog.getByRole("button",{name:"跟进动态",exact:true}).click();
    await dialog.getByText("我的要求和时限").click();
    await expect(dialog).toContainText("本机 Codex · gpt-local");
    await expect(dialog).not.toContainText("$");
    await dialog.getByRole("button",{name:"返回对话"}).click();
    await showDetails(dialog);
    await dialog.getByText("权限与费用").click();
    await expect(dialog).not.toContainText("$");
    expect(posts).toHaveLength(2);
    expect(posts.every(p => p.backendId === local.backendId && p.model === local.model)).toBeTruthy();
    expect(calls).toEqual([]);
  });
});

test("API chat stays on its provider and changing the local Codex model requires a fresh selection", async ({page}) => {
  let local = {backendId:"codex-cli",model:"local-first",available:true};
  const posts: any[] = [];
  await page.route("**/api/delegations?*",async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({response,json:{...data,providers:[local,...data.providers]}});
  });
  await page.route("**/api/delegations/chat",async route => {
    posts.push(route.request().postDataJSON());
    await route.fulfill({json:{reply:"收到 " + posts.length}});
  });
  await withProject(page,async ({calls}) => {
    const dialog = await openAssistant(page);
    const input = dialog.getByLabel("告诉助手");
    await input.fill("仅发给原模型的内容");
    await dialog.getByRole("button",{name:"发送",exact:true}).click();
    await expect(dialog).toContainText("收到 1");
    expect(posts[0].backendId).toMatch(/-api$/);
    expect(posts[0]).not.toHaveProperty("model");
    await showDetails(dialog);
    await dialog.getByLabel("助手模型").selectOption("codex-cli");
    await returnToChat(dialog);
    await input.fill("检查任务进展");
    await input.press("Enter");
    await expect(dialog).toContainText("收到 2");
    expect(posts[1]).toMatchObject({backendId:"codex-cli",model:"local-first"});
    expect(JSON.stringify(posts[1])).not.toContain("仅发给原模型的内容");
    await input.fill("保持草稿");
    local = {...local,model:"local-second"};
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(dialog.getByRole("button",{name:"切换模型"})).toBeVisible();
    await input.press("Enter");
    await expect(dialog.getByLabel("助手模型")).toHaveValue("");
    expect(posts).toHaveLength(2);
    await dialog.getByLabel("助手模型").selectOption("codex-cli");
    await returnToChat(dialog);
    await expect(input).toHaveValue("保持草稿");
    await input.press("Enter");
    await expect(dialog).toContainText("收到 3");
    expect(posts[2]).toMatchObject({backendId:"codex-cli",model:"local-second"});
    expect(JSON.stringify(posts[2])).not.toContain("检查任务进展");
    expect(calls).toEqual([]);
  });
});

test("one verified plan hands off to its exact review without a redundant resume or inbox", async ({page}) => {
  const row: WorkSummary = {kind:"round",id:"verified",taskId:"task",roundId:"work",title:"检查封面",
    group:"attention",review:true,label:"待采纳",detail:"",updatedAt:new Date().toISOString(),conversations:[]};
  const plan = {planId:"single",version:3,fingerprint:"same"};
  const single: WatchState = {...watchFixture([row]), status:"attention",mode:"advance",taskId:row.taskId,taskTitle:row.title,plan,
    events:[{at:row.updatedAt,text:"已经完成验收。"}]};
  let watch=single;
  let state="verified";
  let extra=false;
  await page.route("**/api/state?*",async route => {
    const response=await route.fetch();
    const data=await response.json();
    const round={id:row.id,taskId:row.taskId,roundId:row.roundId,projectId:data.workspaceBinding.projectId,
      planId:plan.planId,planVersion:plan.version,planFingerprint:plan.fingerprint,updatedAt:row.updatedAt,
      conflicts:[],failureReason:null,state};
    await route.fulfill({response,json:{...data,developmentRounds:[round],
      workSummary:extra ? [row,{...row,id:"other",taskId:"another"}] : [row]}});
  });
  await page.route("**/api/delegations?*",async route => {
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),watch}});
  });
  await withProject(page,async ({calls}) => {
    const dialog=await openAssistant(page);
    const review=dialog.getByRole("button",{name:/审查改动.*检查封面/});
    const resume=dialog.getByRole("button",{name:"继续跟进"});
    await expect(review).toBeVisible();
    await expect(resume).toHaveCount(0);
    await dialog.getByRole("button",{name:"跟进动态"}).click();
    await expect(review).toBeVisible();
    await expect(resume).toHaveCount(0);
    await expect(dialog.getByRole("button",{name:/查看待处理/})).toHaveCount(0);
    await expect(dialog).toContainText("验收通过 · 检查封面 · 第 3 版");
    await expect(dialog.getByRole("list",{name:"跟进记录"})).toContainText("已经完成验收。");
    await dialog.getByRole("button",{name:"停止",exact:true}).click();
    await expect(dialog.getByRole("button",{name:"确认停止"})).toBeVisible();
    await dialog.getByRole("button",{name:"取消",exact:true}).click();
    for (const change of [{status:"paused" as const},{plan:undefined},{plan:{...plan,version:2}},
      {plan:{...plan,fingerprint:"different"}},{pendingItems:[]},
      {pendingItems:[...single.pendingItems!,{...single.pendingItems![0],id:"another"}]}]) {
      watch={...single,...change};
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(resume).toBeVisible();
      await expect(dialog.getByRole("button",{name:/查看待处理/})).toBeVisible();
      watch=single;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(resume).toHaveCount(0);
    }
    for (const stage of ["failed","apply_conflict","verified"]) {
      state=stage; extra=stage==="verified";
      await page.reload();
      await openAssistant(page);
      await expect(review).toBeVisible();
      await expect(resume).toBeVisible();
    }
    expect(calls).toEqual([]);
  });
});

test("work links reject changes in identity, version, ambiguity, completed work, or expired watch", () => {
  const row: WorkSummary = {kind:"plan",id:"plan",taskId:"task",title:"封面",label:"待审核",group:"attention",
    updatedAt:new Date().toISOString(),detail:"等待决定",conversations:["one"]};
  const watch = watchFixture([row]);
  expect(watchLinks(watch,[row])).toEqual([row]);
  for (const change of [{id:"stale"},{taskId:"other"},{kind:"discussion" as const},
    {updatedAt:"changed"},{supersededByPlanId:"new"},{group:"done" as const}]) {
    expect(watchLinks(watch,[{...row,...change}])).toEqual([]);
  }
  expect(watchLinks(watch,[row,row])).toEqual([]);
  expect(watchLinks(watchFixture([row,row]),[row])).toEqual([]);
  expect(watchLinks({...watch,expiresAt:"2000-01-01T00:00:00Z"},[row])).toEqual([]);
  expect(watchLinks({...watch,status:"stopped"},[row])).toEqual([]);
  expect(watchLinks({...watch,taskId:"other"},[row])).toEqual([]);
});

test("returning to a watch shows dated updates, keeps the draft, and opens only the live handoff", async ({page}) => {
  await withProject(page, async ({host,calls,newProject}) => {
    await draftPlan(page);
    const state = await page.request.get(new URL("/api/state?messages=active&limit=50",page.url()).href,
      {headers:{"x-pa-token":"assistant-ui-fixture"}});
    const rows: WorkSummary[] = (await state.json()).workSummary;
    const project = host.store!.projectId;
    const watch = watchFixture([]);
    watch.taskTitle = "核对封面标题";
    watch.taskId = rows[0].taskId;
    watch.summary = "我会留意进度。";
    const day = 86400000;
    const start = Date.now() - day;
    watch.events = [{at:new Date(start).toISOString(),text:watch.summary}];
    let failed = false;
    await page.route("**/api/delegations?*", async route => {
      if (failed) return route.abort();
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({response,json:data.workspaceBinding?.projectId === project ? {...data,watch} : data});
    });
    await page.getByRole("button",{name:"切换深浅主题"}).click();
    await page.setViewportSize({width:320,height:568});
    const dialog = await openAssistant(page);
    const input = dialog.getByLabel("告诉助手");
    const entry = dialog.getByRole("button",{name:"跟进动态",exact:true});
    const activity = dialog.getByRole("region",{name:"跟进动态"});
    await expect(entry).toBeVisible();
    await input.fill("接着写");
    await input.press("Home");
    await input.press("ArrowRight");
    await page.keyboard.press("Escape");
    const now = new Date().toISOString();
    watch.summary = "请检查封面后再安排下一步。";
    watch.status = "attention";
    watch.pendingItems = watchFixture(rows).pendingItems;
    watch.events.push(
      {at:new Date(start + 1000).toISOString(),text:"正在等待审核。"},
      {at:now,text:"正在核对任务。"},
      {at:now,text:watch.summary},
    );
    watch.revision++;
    const writes:string[] = [];
    page.on("request",req=>{ if (req.method()==="POST") writes.push(req.url()); });
    await openAssistant(page);
    await expect(dialog.getByRole("region",{name:"项目跟进"})).toContainText(watch.summary);
    await expect(entry).toHaveAccessibleDescription(/3 条/);
    await entry.press("Enter");
    await expect(activity).toBeVisible();
    await expect(activity).toContainText("仅观察");
    await expect(activity).toContainText("核对封面标题");
    await expect(activity).toContainText("上次离开");
    await expect(activity.getByText(watch.summary,{exact:true})).toHaveCount(1);
    const events = activity.getByRole("list",{name:"跟进记录"});
    await expect(events.locator("time")).toHaveCount(4);
    await expect(events.locator("time").first()).toHaveAttribute("datetime",now);
    await expect(events.getByRole("listitem")).toHaveCount(4);
    await expect(events).toContainText(/请检查封面后再安排下一步。.*正在核对任务。.*正在等待审核。.*我会留意进度。/s);
    await expect(activity.getByRole("button",{name:"继续跟进"})).toBeInViewport({ratio:.99});
    await expect(dialog.getByRole("button",{name:"返回对话"})).toBeFocused();
    expect(await dialog.locator(".da-body").evaluate(el=>el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("接着写");
    await expect.poll(() => input.evaluate(el=>(el as HTMLTextAreaElement).selectionStart)).toBe(1);
    await expect(entry).not.toHaveAttribute("aria-description");
    await entry.click();
    failed = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(dialog.getByRole("alert")).toContainText("无法更新");
    await expect(activity.getByRole("button",{name:/查看方案/})).toHaveCount(0);
    failed = false;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await activity.getByRole("button",{name:/查看方案.*核对封面标题/}).click();
    await expect(page.locator(".proof-entry-card:focus")).toContainText("核对封面标题");
    expect(writes).toEqual([]);
    await openAssistant(page);
    await expect(input).toHaveValue("接着写");
    await entry.click();
    await dialog.getByRole("button",{name:"漫游手记"}).click();
    await dialog.getByLabel("助手项目目录").fill(newProject());
    await dialog.getByRole("button",{name:"确认打开"}).click();
    await expect(dialog.getByRole("button",{name:/assistant-switch-/})).toBeVisible();
    await expect(entry).toHaveCount(0);
    await expect(dialog).not.toContainText(watch.summary);
    expect(calls).toHaveLength(0);
  });
});

test("a background watch update does not pull readers away from an earlier assistant reply", async ({page}) => {
  await withProject(page, async ({responses,calls}) => {
    const watch = watchFixture([]);
    watch.summary = "我会关注进展。";
    await page.route("**/api/delegations?*", async route => {
      const response = await route.fetch();
      await route.fulfill({response,json:{...await response.json(),watch}});
    });
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const input = dialog.getByLabel("告诉助手");
    for (const question of ["先说说封面","再说说目录","正文呢"]) {
      responses.push({reply:question+"。"+"颜色要清晰，注意版心宽度。".repeat(10)});
      await input.fill(question);
      await input.press("Enter");
      await expect(dialog.locator(".da-turn.assistant").last()).toContainText(question);
    }
    const body = dialog.locator(".da-body");
    expect(await body.evaluate(el=>el.scrollHeight - el.clientHeight)).toBeGreaterThan(80);
    await body.evaluate(el=>{el.scrollTop=24;});
    watch.summary = "需要你检查新方案。";
    watch.status = "attention";
    watch.revision++;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(dialog.getByRole("region",{name:"项目跟进"})).toContainText(watch.summary);
    await expect.poll(()=>body.evaluate(el=>el.scrollTop)).toBe(24);
    await dialog.getByRole("button",{name:"跟进动态"}).click();
    await expect(dialog.getByRole("region",{name:"跟进动态"})).toContainText(watch.summary);
    await page.keyboard.press("Escape");
    await expect.poll(()=>body.evaluate(el=>el.scrollTop)).toBe(24);
    expect(calls).toHaveLength(3);
  });
});

test("one-off progress opens a real plan and keeps its local answer out of subsequent messages and other projects", async ({page}) => {
  await withProject(page, async ({responses,calls,newProject,root}) => {
    await draftPlan(page);
    await page.getByRole("button",{name:"新建",exact:true}).click();
    await expect(page.getByTestId("plan-card")).toHaveCount(0);
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const input = dialog.getByLabel("告诉助手");
    const progress = dialog.getByRole("region",{name:"项目进度"});
    responses.push({reply:"我已开始跟进。",lookup:"progress"}, {reply:"不客气。"}, {lookup:"progress"});
    await input.fill("只看看项目现在什么进度");
    await input.press("Enter");
    await expect(progress).toContainText("1 项待安排");
    await expect(dialog).not.toContainText("已开始跟进");
    await expect(dialog.getByLabel("项目跟进")).toHaveCount(0);
    await expect(dialog.getByRole("button",{name:/核对托管范围/})).toHaveCount(0);
    await progress.getByRole("button",{name:/方案草稿.*核对封面标题/}).click();
    await expect(page.locator(".proof-entry-card:focus")).toContainText("核对封面标题");
    expect(calls).toHaveLength(1);
    await openAssistant(page);
    await input.fill("谢谢");
    await input.press("Enter");
    await expect(dialog).toContainText("不客气。");
    expect(JSON.parse(JSON.parse(calls[1]).messages.at(-1).content).messages).toEqual([{role:"user",content:"谢谢"}]);
    await input.fill("项目有什么进展？");
    await input.press("Enter");
    await expect(progress).toContainText("核对封面标题");
    await dialog.getByRole("button",{name:"漫游手记"}).click();
    await dialog.getByLabel("助手项目目录").fill(newProject());
    await dialog.getByRole("button",{name:"确认打开"}).click();
    await expect(dialog.getByRole("button",{name:/assistant-switch-/})).toBeVisible();
    await expect(progress).toHaveCount(0);
    await expect(dialog).not.toContainText("核对封面标题");
    expect(calls).toHaveLength(3);
    expect(calls.join("")).not.toMatch(/核对封面标题|待安排|index\.html|旧标题/);
    expect(readFileSync(join(root,"index.html"),"utf8")).toBe("旧标题");
  });
});

test("one-off progress on an empty project shows no invented tasks or follow-up", async ({page}) => {
  await withProject(page, async ({responses,calls}) => {
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    responses.push({reply:"3 项执行中",lookup:"progress"});
    await dialog.getByLabel("告诉助手").fill("项目还有什么事情要做？");
    await dialog.getByLabel("告诉助手").press("Enter");
    await expect(dialog.getByRole("region",{name:"项目进度"})).toContainText("还没有任务");
    await expect(dialog).not.toContainText("3 项执行中");
    await expect(dialog.getByLabel("项目跟进")).toHaveCount(0);
    expect(calls).toHaveLength(1);
  });
});

test("a real watch question links to the exact plan in another conversation and lets the owner resume", async ({page}) => {
  await withProject(page, async ({responses,calls,root}) => {
    await draftPlan(page);
    await page.getByRole("button",{name:"新建",exact:true}).click();
    await expect(page.getByTestId("plan-card")).toHaveCount(0);
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const question = "请核对封面标题。";
    responses.push({reply:"会跟进。",watch:true,mode:"observe"},{action:"ask",reason:question});
    await dialog.getByLabel("告诉助手").fill("请留意整个项目，需要我确认时告诉我。");
    await dialog.getByLabel("告诉助手").press("Enter");
    const action = dialog.getByRole("button",{name:/查看方案.*核对封面标题/});
    await expect(action).toBeVisible({timeout:12000});
    await expect(dialog.getByText(question,{exact:true})).toHaveCount(1);
    await expect(dialog.getByRole("button",{name:"继续跟进"})).toBeEnabled();
    responses.push({lookup:"progress"});
    await dialog.getByLabel("告诉助手").fill("只看当前项目进度");
    await dialog.getByLabel("告诉助手").press("Enter");
    await expect(dialog.getByRole("region",{name:"项目进度"})).toBeVisible();
    await expect(dialog.getByRole("button",{name:/核对封面标题/})).toHaveCount(1);
    await expect(dialog.getByText(question,{exact:true})).toHaveCount(1);
    await action.click();
    await expect(page.locator(".proof-entry-card:focus")).toContainText("核对封面标题");
    await expect(page.getByRole("button",{name:"放弃草稿"})).toBeVisible();
    expect(calls).toHaveLength(3);
    expect(readFileSync(join(root,"index.html"),"utf8")).toBe("旧标题");
    responses.push({action:"wait",reason:"等你完成核对。"});
    await openAssistant(page);
    await dialog.getByRole("button",{name:"继续跟进"}).click();
    await expect(dialog.getByRole("button",{name:"暂停跟进"})).toBeVisible();
    await expect(action).toHaveCount(0);
  });
});

test("multiple pending links open real reviews, unlinked tasks and plan cards from the board or another review", async ({page}) => {
  test.setTimeout(50000);
  await withProject(page, async ({host,root,responses,calls,newProject}) => {
    const sourceProject = host.store!.projectId;
    const orphan = host.store!.createDraftTask("核对索引");
    responses.push(plan,patch,verdict);
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    await dialog.getByLabel("告诉助手").fill(goal);
    await showDetails(dialog);
    await dialog.getByRole("button",{name:"手动交办"}).click();
    await dialog.getByRole("button",{name:"确认托管",exact:true}).click();
    await expect(dialog.getByRole("button",{name:"审查改动",exact:true})).toBeVisible({timeout:15000});
    await page.keyboard.press("Escape");
    await page.getByRole("button",{name:"新建",exact:true}).click();
    await draftPlan(page);
    await page.getByRole("button",{name:"新建",exact:true}).click();
    await expect(page.getByTestId("plan-card")).toHaveCount(0);
    const state = await page.request.get(new URL("/api/state?messages=active&limit=50",page.url()).href,
      {headers:{"x-pa-token":"assistant-ui-fixture"}});
    const rows: WorkSummary[] = (await state.json()).workSummary;
    const watch = watchFixture(rows);
    expect(rows.map(row=>row.kind).sort()).toEqual(["direct","plan","task"]);
    // Inject only the watch notification. All destinations are real workspace data.
    await page.route("**/api/delegations?*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({response,json:data.workspaceBinding?.projectId === sourceProject ? {...data,watch} : data});
    });
    await page.reload();
    const trigger = page.getByRole("button",{name:"助手",exact:true});
    await expect(trigger).toContainText("等你处理");
    await page.getByRole("button",{name:"项目任务",exact:true}).click();
    const board = page.getByRole("heading",{name:"项目任务"});
    await expect(board).toBeVisible();
    const writes:string[] = [];
    page.on("request",req=>{ if (req.method()==="POST") writes.push(req.url()); });
    await trigger.click();
    const pending = dialog.getByRole("group",{name:"需要你处理"});
    await expect(pending.getByRole("button")).toHaveCount(3);
    await expect(dialog.getByRole("button",{name:"暂停跟进"})).toBeVisible();
    await pending.getByRole("button",{name:/查看任务.*核对索引/}).click();
    await expect(page.getByRole("button",{name:"整个项目",exact:true})).toHaveAttribute("aria-pressed","true");
    await expect(page.locator(".task-node-btn.selected")).toHaveAttribute("data-task-id",orphan.id);
    await page.keyboard.press("Escape");
    await expect(board).toBeVisible();
    await trigger.click();
    await pending.getByRole("button",{name:/审查改动/}).click();
    const review = page.getByRole("region",{name:"审查改动"});
    await expect(review.getByRole("button",{name:"采纳改动",exact:true})).toBeVisible();
    await review.getByRole("button",{name:/返回/}).click();
    await expect(board).toBeVisible();
    await trigger.click();
    await pending.getByRole("button",{name:/审查改动/}).click();
    await expect(review).toBeVisible();
    await trigger.click();
    await pending.getByRole("button",{name:/查看方案.*核对封面标题/}).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("plan-card")).toContainText("核对封面标题");
    await expect(page.locator(".proof-entry-card:focus")).toContainText("核对封面标题");
    expect(writes).toEqual([]);
    expect(calls).toHaveLength(3);
    expect(readFileSync(join(root,"index.html"),"utf8")).toBe("旧标题");
    await trigger.click();
    await dialog.getByRole("button",{name:"漫游手记"}).click();
    await dialog.getByLabel("助手项目目录").fill(newProject());
    await dialog.getByRole("button",{name:"确认打开"}).click();
    await expect(dialog.getByRole("button",{name:/assistant-switch-/})).toBeVisible();
    await expect(dialog.getByRole("region",{name:"项目跟进"})).toHaveCount(0);
    await expect(dialog).not.toContainText("核对封面标题");
    await page.keyboard.press("Escape");
    await expect(trigger).not.toContainText("等你处理");
    await page.getByRole("button",{name:"项目任务",exact:true}).click();
    await page.getByRole("button",{name:"任务图",exact:true}).click();
    await expect(page.getByRole("button",{name:"当前对话",exact:true})).toHaveAttribute("aria-pressed","true");
    await expect(page.locator(".task-node-btn")).toHaveCount(0);
    await expect(page.getByText("原选中的任务",{exact:false})).toHaveCount(0);
    expect(calls).toHaveLength(3);
  });
});

test("assistant chats once, waits for a scope grant, stages a change and links to adoption and rollback", async ({ page }) => {
  await withProject(page, async ({root,calls,responses}) => {
    responses.push(chat, plan, patch, verdict);
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    await dialog.getByLabel("告诉助手").fill("可以帮我修改 index.html 的标题吗？");
    await dialog.getByRole("button",{name:"发送",exact:true}).click();
    await expect(dialog).toContainText(chat.reply);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("旧标题");
    await dialog.getByRole("button",{name:/核对托管范围/}).click();
    await expect(dialog.getByRole("checkbox")).not.toBeChecked();
    await expect(dialog.getByRole("button",{name:"确认托管",exact:true})).toBeInViewport({ratio:0.99});
    await expect(dialog.getByRole("button",{name:"移除 index.html"})).toBeVisible();
    await dialog.locator("summary").click();
    await dialog.getByLabel("任务数").selectOption("1");
    await expect(dialog).toContainText("最多 3 次调用");
    expect(calls).toHaveLength(1);
    await dialog.getByRole("button",{name:"确认托管",exact:true}).click();
    const review = dialog.getByRole("button",{name:"审查改动",exact:true});
    await expect(review).toBeVisible({timeout:15000});
    expect(calls).toHaveLength(4);
    await expect(dialog).not.toContainText("mock-assistant-key");
    expect(readFileSync(join(root,paths[0]),"utf8")).toBe("旧标题");
    await review.click();
    await page.getByRole("button",{name:"采纳改动",exact:true}).click();
    await page.getByRole("button",{name:"确认采纳",exact:true}).click();
    await expect(page.getByRole("button",{name:"回退本次采纳"})).toBeVisible();
    expect(readFileSync(join(root,paths[0]),"utf8")).toBe(patch.files[0].content);
    await page.getByRole("button",{name:"回退本次采纳"}).click();
    await page.getByRole("button",{name:"确认回退",exact:true}).click();
    await expect.poll(() => readFileSync(join(root,paths[0]),"utf8")).toBe("旧标题");
  });
});

test("cancelling a message handoff restores the assistant draft, caret, history and pending retry", async ({page}) => {
  await withProject(page, async ({calls,responses}) => {
    await page.getByTestId("message-body").fill(goal);
    await page.locator(".composer").getByRole("button",{name:"发送",exact:true}).click();
    const delegate = page.getByRole("button",{name:"交给助手",exact:true});
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const input = dialog.getByLabel("告诉助手");
    responses.push({reply:"可以先看标题。"},{reply:"可以改成蓝色。"});
    await input.fill("封面先看哪里？");
    await input.press("Enter");
    await expect(dialog).toContainText("可以先看标题。");
    const requests: string[] = [];
    await page.route("**/api/delegations/chat", route => {
      requests.push(route.request().postDataJSON().requestId);
      return requests.length === 1 ? route.abort() : route.continue();
    });
    const original = "标题用什么颜色？";
    await input.fill(original);
    await input.press("Enter");
    await expect(dialog.getByRole("alert")).toContainText("未收到确认");
    await input.press("Home");
    await input.press("ArrowRight");
    await page.keyboard.press("Escape");
    await delegate.click();
    await expect(input).toHaveValue(goal);
    await input.press("End");
    await page.keyboard.press("Escape");
    await openAssistant(page);
    await expect(input).toHaveValue(original);
    await expect.poll(() => input.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(1);
    await expect(dialog).toContainText("可以先看标题。");
    await expect(dialog.getByRole("alert")).toContainText("未收到确认");
    await page.keyboard.press("Escape");
    await delegate.click();
    await dialog.getByRole("button",{name:"填写交办"}).click();
    await dialog.getByRole("button",{name:"返回对话"}).click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(original);
    await expect.poll(() => input.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(1);
    await expect(dialog.getByRole("button",{name:"发送",exact:true})).toBeEnabled();
    expect(calls).toHaveLength(1);
    expect(requests).toHaveLength(1);
    await input.press("Enter");
    await expect(dialog).toContainText("可以改成蓝色。");
    expect(requests).toEqual([requests[0],requests[0]]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("可以先看标题。");
    expect(calls[1]).not.toContain(goal);
  });
});

test("a watch alert arriving during a chat stays visible through an unrelated answer and manual authorization", async ({page}) => {
  await withProject(page, async ({calls,responses}) => {
    const watch = watchFixture([]);
    watch.summary = "还在等实施结果。";
    await page.route("**/api/delegations?*", async route => {
      const response = await route.fetch();
      await route.fulfill({json:{...await response.json(), watch}});
    });
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const card = dialog.getByRole("region",{name:"项目跟进"});
    await expect(card).toContainText(watch.summary);
    const input = dialog.getByLabel("告诉助手");
    let finish!: (result:unknown) => void;
    responses.push(new Promise(resolve => {finish = resolve;}), chat);
    await input.fill("封面配色有什么建议？");
    await input.press("Enter");
    await expect.poll(() => calls.length).toBe(1);
    watch.status = "attention";
    watch.summary = "标题和正文有冲突，请核对两份方案。";
    watch.revision++;
    watch.events.push({at:new Date().toISOString(),text:watch.summary});
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    try {
      await expect(card).toContainText(watch.summary);
    } finally { finish({reply:"可以用蓝色。"}); }
    await expect(dialog).toContainText("可以用蓝色。");
    await expect(card).toContainText(watch.summary);
    await input.fill(goal);
    await input.press("Enter");
    await expect(dialog.getByRole("button",{name:/核对托管范围/})).toBeVisible();
    await expect(card).toContainText(watch.summary);
    await page.setViewportSize({width:320,height:568});
    await dialog.getByRole("button",{name:/核对托管范围/}).click();
    await expect(card.getByRole("button",{name:"继续跟进"})).toBeInViewport({ratio:0.99});
    await expect(dialog.getByRole("button",{name:"确认托管",exact:true})).toBeInViewport({ratio:0.99});
    await expect(dialog.getByText(watch.summary,{exact:true})).toHaveCount(1);
    watch.status = "stopped";
    watch.summary = "跟进时间已到。如需继续，请重新安排。";
    watch.revision++;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(card).toContainText(watch.summary);
    await expect(card.getByRole("button",{name:"继续跟进"})).toHaveCount(0);
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain(watch.summary);
  });
});

test("assistant can be opened from my public message; optional auto apply is not reused", async ({page}) => {
  await withProject(page, async ({root,calls,responses}) => {
    await page.getByTestId("message-body").fill(goal);
    await page.locator(".composer").getByRole("button",{name:"发送",exact:true}).click();
    await page.getByRole("button",{name:"交给助手",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:"助手",exact:true});
    await expect(dialog.getByLabel("告诉助手")).toHaveValue(goal);
    await selectProvider(dialog);
    await page.setViewportSize({width:320,height:568});
    await dialog.getByRole("button",{name:"填写交办"}).click();
    await dialog.getByRole("checkbox").check();
    await expect(dialog.getByRole("button",{name:"确认托管并允许写回"})).toBeInViewport({ratio:0.99});
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(calls).toHaveLength(0);
    responses.push(plan,patch,verdict);
    await dialog.getByRole("button",{name:"确认托管并允许写回"}).click();
    await expect(dialog.getByRole("button",{name:"查看改动与回退"})).toBeVisible({timeout:15000});
    expect(readFileSync(join(root,paths[0]),"utf8")).toBe(patch.files[0].content);
    await showDetails(dialog);
    await dialog.getByRole("button",{name:"新建助手对话"}).click();
    await dialog.getByLabel("告诉助手").fill("再次检查 index.html");
    await showDetails(dialog);
    await dialog.getByRole("button",{name:"手动交办"}).click();
    await expect(dialog.getByRole("checkbox")).not.toBeChecked();
    expect(calls).toHaveLength(3);
  });
});

test("missing API settings keep the draft; active work can pause before the next call and cancel", async ({page}) => {
  await withProject(page, async ({calls,responses}) => {
    const dialog = await openAssistant(page);
    await page.route("**/api/delegations?*", async route => {
      const response = await route.fetch();
      const list = await response.json();
      await route.fulfill({response,json:{...list,providers:list.providers.map((p: object)=>({...p,available:false}))}});
    });
    await showDetails(dialog);
    await dialog.getByLabel("刷新托管记录").click();
    await returnToChat(dialog);
    await dialog.getByLabel("告诉助手").fill(goal);
    await expect(dialog.getByRole("button",{name:"配置 API Key"})).toBeVisible();
    await dialog.getByLabel("告诉助手").press("Enter");
    await expect(page.getByLabel("deepseek-api-api-key")).toBeVisible();
    await expect(page.getByLabel("deepseek-api-api-key")).toBeInViewport();
    await expect(page.getByLabel("deepseek-api-api-key")).toBeFocused();
    await page.unrouteAll({behavior:"wait"});
    await page.keyboard.press("Escape");
    await expect(dialog.getByLabel("告诉助手")).toHaveValue(goal);
    expect(calls).toHaveLength(0);
    await showDetails(dialog);
    await expect(dialog.getByRole("button",{name:"手动交办"})).toBeVisible();
    await returnToChat(dialog);
    await selectProvider(dialog);
    await showDetails(dialog);
    await dialog.getByRole("button",{name:"手动交办"}).click();
    let finish!: () => void;
    responses.push(new Promise(resolve => { finish = () => resolve(plan); }));
    try {
      await dialog.getByRole("checkbox").check();
      await dialog.getByRole("button",{name:"确认托管并允许写回"}).click();
      await expect.poll(() => calls.length).toBe(1);
      await dialog.getByRole("button",{name:"完成本步后暂停"}).click();
      await expect(dialog).toContainText("已撤销自动采纳");
      finish();
      await expect(dialog.getByRole("button",{name:"继续执行"})).toBeVisible({timeout:10000});
      await dialog.getByRole("button",{name:"取消托管"}).click();
      await dialog.getByRole("button",{name:"确认取消"}).click();
      await expect(dialog.getByRole("status")).toHaveText("已取消");
      expect(calls).toHaveLength(1);
    } finally { finish(); }
  });
});
