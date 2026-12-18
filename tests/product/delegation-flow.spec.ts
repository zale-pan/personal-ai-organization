import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import { findProjects } from "../../apps/web/src/features/delegation/assistant.ts";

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
    await run({root,calls,responses});
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    host.store?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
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

test("the watch answer is a single chat reply, with controls and cost information outside the chat history", async ({page}) => {
  await withProject(page, async ({calls,responses}) => {
    const dialog = await openAssistant(page);
    await selectProvider(dialog);
    const request = "跟进封面，只需要留意进展。";
    responses.push({reply:"我会留意。",watch:true,mode:"observe",taskTitle:"封面"}, {reply:"还没找到叫「封面」的任务。"});
    await dialog.getByLabel("告诉助手").fill(request);
    await dialog.getByLabel("告诉助手").press("Enter");
    const card = dialog.getByRole("region",{name:"项目跟进"});
    await expect(card.getByRole("status")).toHaveText("等你处理");
    await dialog.getByLabel("告诉助手").fill("现在怎么样了？");
    await dialog.getByLabel("告诉助手").press("Enter");
    await expect(dialog.getByText("还没找到叫「封面」的任务。",{exact:true})).toBeVisible();
    await expect(dialog.locator(".da-turn.assistant")).toHaveCount(1);
    await expect(dialog.locator(".da-turn.user")).toHaveCount(2);
    await expect(card.getByRole("button",{name:/项目任务/})).toBeVisible();
    await expect(dialog).not.toContainText("预算上限");
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain("查看待处理");
    expect(calls[1]).not.toContain("模型按量计费");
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
    await page.unroute("**/api/delegations?*");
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
