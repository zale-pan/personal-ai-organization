import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1432, height: 900 } });

async function withProject(page: Page, run: (store: WorkspaceStore) => Promise<void>) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "screen-"));
  writeFileSync(join(root, "sample.md"), "sample");
  const store = WorkspaceStore.initialize(root, "漫游手记", []);
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "screen-fixture";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await expect(page.getByTestId("message-body")).toBeEnabled();
    await run(store);
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    host.store?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

test("member activity follows the actual request, preserves the reader's place and stops on approval", async ({page}) => {
  await withProject(page, async store => {
    store.addRole({id:"reader",name:"舟行",kind:"implementation",backend:"none",agentConfig:"none"});
    store.addRole({id:"editor",name:"明鉴",kind:"review",backend:"none",agentConfig:"none"});
    for (let i=0; i<26; i++) store.sendMessage({author:"owner", body:"第 " + i + " 段"});
    store.renameConversation("default","河上散记");
    const other = store.createConversation({title:"另一份笔记"});
    let approval = false, first = "running", second = "queued", discussion = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let holdOther = false;
    await page.route("**/api/state?**", async route => {
      const response = await route.fetch();
      const state = await response.json();
      if (holdOther && state.activeConversationId === other.id) await held;
      const scope = {projectId:store.projectId, taskId:"t", roundId:"r"};
      state.agentRequests = ["reader","editor"].map(roleId => ({...scope, roleId, id:"req-" + roleId,
        requestId:(discussion ? "step:" : "chat-mention-req:m:") + roleId, conversationId:"default",
        purpose:"planning", prompt:"PRIVATE_PROMPT"}));
      state.queue = ["reader","editor"].map((role, i) => ({...scope,id:role,agentRequestId:"req-" + role,
        state:i ? second : first,sequence:i,requestId:role}));
      if (approval) state.agentApprovals = [{id:"a",roleId:"reader",state:"pending",jobId:"reader",
        payload:{command:"PRIVATE_COMMAND"}}];
      if (discussion) state.collaboration.discussions = [{...scope,id:"d",participantRoleIds:["reader","editor"],
        state:"running",triggerMessageId:state.messages.at(-1).id,activeStepId:"step",
        steps:[{id:"step",roleId:"editor",state:"running",jobId:"editor"}]}];
      await route.fulfill({response,json:state});
    });
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
    try {
      await page.reload();
      const list = page.getByLabel("对话列表",{exact:true});
      await list.getByText("河上散记",{exact:true}).click();
      const work = page.locator(".chat-work");
      const dot = work.locator(".sig-running");
      const jump = page.locator(".work-jump");
      await expect(work).toContainText("舟行正在回复");
      await expect(work).toContainText("明鉴等待中");
      await expect(work).toHaveCSS("display","flex");
      await expect(dot).toHaveCSS("animation-name","member-working");
      await expect(work).toBeInViewport();
      await expect(jump).toHaveCount(0);
      await page.emulateMedia({reducedMotion:"reduce"});
      await expect(dot).toHaveCSS("animation-name","none");
      await page.emulateMedia({reducedMotion:"no-preference"});
      const anchor = page.locator(".stream-scroll").getByText("第 3 段",{exact:true});
      await anchor.evaluate(el => el.scrollIntoView({block:"center"}));
      await expect(jump).toContainText("舟行正在回复");
      await expect(jump).not.toHaveAttribute("aria-live", "polite");
      await jump.click();
      await expect(work).toBeInViewport();
      await expect(jump).toHaveCount(0);
      expect(await page.locator(".stream-scroll").evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight))
        .toBeLessThanOrEqual(1);
      await page.getByRole("button",{name:"返回原处",exact:true}).click();
      await expect(anchor).toBeInViewport();
      approval = true;
      await refresh();
      await expect(jump).toContainText("等待确认");
      await expect(dot).toHaveCSS("animation-name","none");
      await expect(page.locator(".proofing-stage-col")).not.toContainText(/PRIVATE_COMMAND|PRIVATE_PROMPT/);
      holdOther = true;
      await list.getByText("另一份笔记",{exact:true}).click();
      await expect(page.locator(".stream-scroll")).toHaveAttribute("aria-busy","true");
      await expect(page.locator(".stream-scroll")).not.toContainText(/第 3 段|未配置|今天想做点什么/);
      await expect(page.locator(".conversation-loading")).toBeVisible();
      await expect(page.locator(".studio-hero")).toHaveCount(0);
      await expect(jump).toHaveCount(0);
      await expect(work).toHaveCount(0);
      release();
      await expect(page.getByTestId("message-body")).toBeEnabled();
      await expect(page.locator(".studio-hero")).toBeVisible();
      await expect(page.locator(".conversation-loading")).toHaveCount(0);
      await expect(work).toHaveCount(0);
      approval = false; first = "succeeded"; second = "running";
      await list.getByText("河上散记",{exact:true}).click();
      await expect(work).toContainText("明鉴正在回复");
      await expect(work).not.toContainText("舟行");
      await page.setViewportSize({width:320,height:568});
      await expect(jump).toBeInViewport();
      const masthead = page.locator(".compact-context-header");
      const height = await masthead.evaluate(el => el.clientHeight);
      await expect(masthead.getByRole("button",{name:"会话流转"})).toBeInViewport();
      await jump.click();
      await expect(work).toBeInViewport();
      await expect.poll(() => masthead.evaluate(el => el.clientHeight)).toBe(height);
      discussion = true;
      await refresh();
      const card = page.getByTestId("discussion-card");
      await expect(card).toContainText("明鉴正在回复");
      await expect(card).not.toContainText("舟行");
      await expect(work).toHaveCount(0);
      second = "cancelled";
      await refresh();
      await expect(card).toContainText("已取消");
      await expect(card.locator(".sig-running")).toHaveCSS("animation-name","none");
      discussion = false;
      await refresh();
      await expect(card).toHaveCount(0);
      await expect(work).toHaveCount(0);
    } finally {
      release();
      await page.unrouteAll({behavior:"wait"});
    }
  });
});

test("a paused discussion and a queued plan review keep separate explanations and controls", async ({page}) => {
  await withProject(page, async store => {
    store.addRole({id:"editor",name:"明鉴",kind:"review",backend:"none",agentConfig:"none"});
    const source = store.sendMessage({author:"owner",body:"请核对手记的标题"});
    const trigger = store.sendMessage({author:"owner",body:"请审核这份方案"});
    let phase = "queued";
    const calls: string[] = [];
    await page.route("**/api/collaboration/discussions/*/*", async route => {
      calls.push(new URL(route.request().url()).pathname.split("/").slice(-2).join("/"));
      await route.fulfill({json:{}});
    });
    await page.route("**/api/state?**", async route => {
      const response = await route.fetch();
      const state = await response.json();
      const scope = {projectId:store.projectId,taskId:"task",roundId:"round",candidateId:"copy"};
      const paused = {...scope,state:"blocked",participantRoleIds:["editor"],revision:1,
        blockedReason:"unrelated job at queue head blocked collaboration step"};
      state.collaboration.discussions = [
        {...paused,id:"talk",triggerMessageId:source.id,state:phase === "queued" ? "running" : "blocked",
          activeStepId:"talk-step",steps:[{id:"talk-step",roleId:"editor",state:"queued",jobId:"talk-job"}]},
        {...paused,id:"review",triggerMessageId:trigger.id,state:["blocked","paused"].includes(phase) ? phase : "running",
          lastError:phase === "paused" ? "interrupted before queued step started" : null,
          activeStepId:"step",steps:[{id:"step",roleId:"editor",state:"running",jobId:"job"}]},
      ];
      state.collaboration.plans = [{...scope,planId:"plan",version:1,sourceMessageId:source.id,
        reviewDiscussionId:"review",state:"review_pending",title:"核对手记",body:"检查标题",paths:[],
        visibility:["editor"],acceptance:[{id:"A1",assertion:"[独立审查] 核对标题"}]}];
      state.queue = [{...scope,id:"job",state:phase === "running" ? "running" : "queued"},
        {...scope,id:"talk-job",state:"queued"}];
      await route.fulfill({response,json:state});
    });
    try {
      await page.reload();
      const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
      const plan = page.getByTestId("plan-card");
      const active = "审核人正在核对方案范围与验收条件";
      await expect(plan).toContainText("已排队");
      await expect(plan).not.toContainText(active);
      const cards = page.getByTestId("discussion-card");
      await expect(cards.filter({hasText:"讨论已排队"}).getByRole("button",{name:"取消讨论"})).toBeEnabled();
      await expect(cards.filter({hasText:"方案审核已排队"}).getByRole("button",{name:"取消审核"})).toBeEnabled();
      phase = "running";
      await refresh();
      await expect(plan).toContainText(active);
      phase = "blocked";
      await refresh();
      await expect(plan).toContainText("审核已暂停");
      await expect(plan).not.toContainText(active);
      await expect(page.getByTitle("定位到当前任务",{exact:true})).toContainText("审核已暂停");
      const talk = page.getByRole("status",{name:"明鉴 讨论已暂停"});
      const review = page.getByRole("status",{name:"明鉴 方案审核已暂停"});
      for (const card of [talk,review]) {
        await expect(card).toContainText("请先处理排在前面的任务，再重试");
        await expect(card).not.toContainText(/queue head|collaboration step/);
        await expect(card.getByRole("button",{name:"重试"})).toBeEnabled();
      }
      await review.getByRole("button",{name:"重试"}).click();
      await expect.poll(() => calls).toEqual(["review/resume"]);
      await talk.getByRole("button",{name:"取消讨论"}).click();
      await expect.poll(() => calls).toEqual(["review/resume","talk/cancel"]);
      phase = "paused";
      await refresh();
      await expect(review.getByRole("button",{name:"继续审核"})).toBeEnabled();
      await expect(review.getByRole("button",{name:"取消审核"})).toBeEnabled();
      await expect(review).not.toContainText("interrupted");
    } finally {
      await page.unrouteAll({behavior:"wait"});
    }
  });
});

test("a blocked owner can address just the manual head or verify an interruption without restarting it", async ({page}) => {
  await withProject(page, async store => {
    store.addRole({id:"editor",name:"明鉴",kind:"review",backend:"none",agentConfig:"none"});
    const source = store.sendMessage({author:"owner",body:"核对游记"});
    const task = store.createDraftTask("检查资料");
    const round = store.createDraftRound(task.id,"校对");
    let stage = "agent";
    const calls: string[] = [];
    await page.route("**/api/state?**", async route => {
      const response = await route.fetch();
      const state = await response.json();
      const scope = {projectId:store.projectId,taskId:task.id,roundId:round.id};
      const unknown = stage === "verify" || stage === "confirm" || stage === "ack";
      state.collaboration.discussions = [{...scope,id:"d",triggerMessageId:source.id,participantRoleIds:["editor"],
        state:"blocked",blockedReason:unknown ? "unacknowledged unknown queue job 'held' blocks execution"
          : "unrelated job at queue head blocked collaboration step"}];
      state.queue = [
        {...scope,id:"waiting",sequence:2,backend:"openai-api",agentRequestId:"agent",state:"queued"},
        {...scope,id:"held",sequence:1,backend:stage === "agent" ? "openai-api" : "local-diagnostic",
          agentRequestId:stage === "agent" ? "first" : null,unknownLiveCleared:stage !== "verify",
          state:unknown ? "interrupted_unknown" : stage === "finished" ? "succeeded" : "queued"},
      ];
      state.queueAcknowledgedIds = stage === "ack" ? ["held"] : [];
      await route.fulfill({response,json:state});
    });
    await page.route("**/api/queue/**", async route => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().postDataJSON();
      calls.push(path + (body.expectedJobId ? "/" + body.expectedJobId : ""));
      stage = path.endsWith("/recover") ? "confirm" : path.endsWith("/acknowledge") ? "ack" : "finished";
      await route.fulfill({json:{id:"held",sequence:1,state:stage === "finished" ? "running" : "interrupted_unknown"}});
    });
    try {
      const button = (name:string) => page.getByRole("button",{name,exact:true});
      const open = button("查看队列");
      const close = button("关闭 (Esc)");
      const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
      const queueTab = page.getByRole("tab",{name:"执行队列"});
      await page.reload();
      await expect(page.getByTestId("discussion-card")).toBeVisible();
      await expect(open).toHaveCount(0);
      stage = "manual";
      await refresh();
      await open.click();
      await expect(queueTab).toHaveAttribute("aria-selected","true");
      await expect(page.getByTestId("queue-job")).toHaveCount(1);
      await expect(page.getByTestId("queue-job")).toContainText("检查资料");
      await expect(page.getByLabel("viewer-nav")).toHaveCount(0);
      expect(calls).toEqual([]);
      await button("执行下一项").click();
      await expect(button("执行下一项")).toHaveCount(0);
      expect(calls).toEqual(["/api/queue/start/held"]);
      await close.click();
      await button("应用设置").click();
      await expect(page.getByRole("tab",{name:"成员与模型"})).toHaveAttribute("aria-selected","true");
      await expect(queueTab).toHaveCount(0);
      await close.click();
      stage = "verify";
      await refresh();
      await expect(open).toBeVisible();
      await expect(page.getByTestId("discussion-card").getByRole("button",{name:"重试"})).toHaveCount(0);
      await open.click();
      await expect(button("执行下一项")).toHaveCount(0);
      await expect(button("允许后续任务执行")).toHaveCount(0);
      await button("核对中断").click();
      await expect(page.getByTestId("queue-job")).toContainText("不会重发");
      await button("允许后续任务执行").click();
      await expect(page.getByTestId("queue-job")).toHaveCount(0);
      expect(calls).toEqual(["/api/queue/start/held","/api/queue/held/recover","/api/queue/held/acknowledge"]);
    } finally {
      await page.unrouteAll({behavior:"wait"});
    }
  });
});

test("a quick result follows only its bound answer and an empty change never asks for adoption", async ({page}) => {
  await withProject(page, async store => {
    store.addRole({id:"maker",name:"知行",kind:"implementation",backend:"none",agentConfig:"none"});
    const source = store.sendMessage({author:"owner",body:"把标题改为夏日集"});
    const answer = store.sendMessage({author:"知行",roleId:"maker",body:'{"files":[{"path":"a.md","content":"夏日集"}]}'});
    let statsAvailable = true;
    let summary = answer.id;
    await page.route("**/api/state?**", async route => {
      const response = await route.fetch();
      const state = await response.json();
      state.directBuilds = [{id:"quick",projectId:store.projectId,conversationId:"default",roleId:"maker",
        roleName:"知行",taskId:"t",roundId:"r",state:"ready",messageId:source.id,summaryMessageId:summary,
        createdAt:"2020-01-01T00:00:00Z",statsAvailable,changedFilesCount:0,files:[]}];
      await route.fulfill({response,json:state});
    });
    try {
      await page.reload();
      const jump = page.getByTitle("定位到当前任务",{exact:true});
      const row = page.locator('[data-entry-id="direct-build:quick"]');
      const following = page.locator('[data-entry-id="msg:' + answer.id + '"] + [data-entry-id="direct-build:quick"]');
      await expect(row).toContainText("没有文件变更");
      await expect(following).toHaveCount(1);
      await expect(jump).toHaveCount(0);
      statsAvailable = false;
      summary = source.id;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(jump).toContainText("待核实");
      await expect(following).toHaveCount(0);
      await expect(row).toContainText("暂时无法核对");
    } finally {
      await page.unrouteAll({behavior:"wait"});
    }
  });
});

// The server already created the chat. Hold its response so refreshes,
// shortcuts and later navigation can race it without sleeps.
async function withDelayedCreation(page: Page, run: (release: () => void, requests: unknown[]) => Promise<void>) {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requests: unknown[] = [];
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "POST") return route.continue();
    requests.push(route.request().postDataJSON());
    const response = await route.fetch();
    await held;
    await route.fulfill({response});
  });
  try {
    await run(release, requests);
  } finally {
    release();
    await page.unrouteAll({behavior:"wait"});
  }
}

test("creating a chat locks the original draft through refresh, ignores extra shortcuts and focuses the new chat", async ({page}) => {
  await withProject(page, async store => {
    const input = page.getByTestId("message-body");
    const send = page.getByRole("button",{name:"发送",exact:true});
    const create = page.getByRole("button",{name:"新建",exact:true});
    await input.fill("留在原对话的草稿");
    await withDelayedCreation(page, async (release, requests) => {
      await create.click();
      await expect(input).toBeDisabled();
      await expect(send).toBeDisabled();
      await expect(create).toBeDisabled();
      await expect.poll(() => store.listConversations().length).toBe(2);
      const refresh = page.waitForResponse(r => r.url().includes("/api/state?"));
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await refresh;
      await expect(page.getByLabel("对话列表",{exact:true}).getByText("新对话",{exact:true})).toBeVisible();
      await expect(input).toBeDisabled();
      await page.keyboard.press("Control+n");
      await page.keyboard.press("Control+n");
      await page.keyboard.type("wrong draft");
      await page.keyboard.press("Enter");
      await expect(input).toHaveValue("留在原对话的草稿");
      expect(store.listMessages()).toHaveLength(0);
      release();
      await expect(page.getByRole("heading",{name:"新对话",exact:true})).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("");
      expect(requests).toEqual([expect.objectContaining({workspaceBinding:expect.objectContaining({projectId:store.projectId})})]);
      await input.fill("只发送到新对话");
      await send.click();
      await expect.poll(() => store.listMessages().length).toBe(1);
      const created = store.listConversations().find(c => c.id !== "default")!;
      expect(store.listMessages()[0]).toMatchObject({conversationId:created.id,body:"只发送到新对话"});
      await page.getByLabel("对话列表",{exact:true}).getByText("默认对话").click();
      await expect(input).toHaveValue("留在原对话的草稿");
      await expect(input).toBeEnabled();
    });
  });
});

test("a delayed new chat cannot override a later conversation choice or erase its input", async ({page}) => {
  await withProject(page, async store => {
    store.createConversation({title:"第二份笔记"});
    await page.reload();
    const nav = page.getByLabel("对话列表",{exact:true});
    await nav.getByText("默认对话").click();
    const input = page.getByTestId("message-body");
    await input.fill("旧稿");
    await withDelayedCreation(page, async (release, requests) => {
      const create = page.getByRole("button",{name:"新建",exact:true});
      await create.click();
      await expect.poll(() => requests.length).toBe(1);
      await nav.getByText("第二份笔记").click();
      await input.fill("后来选择的对话");
      release();
      await expect(create).toBeEnabled();
      await expect(page.getByRole("heading",{name:"第二份笔记",exact:true})).toBeVisible();
      await expect(input).toHaveValue("后来选择的对话");
      await expect(input).toBeEnabled();
      expect(store.listMessages()).toHaveLength(0);
    });
  });
});

test("a failed new chat preserves the current draft and can be retried with the shortcut", async ({page}) => {
  await withProject(page, async store => {
    const input = page.getByTestId("message-body");
    await input.fill("发起失败也保留");
    await page.route("**/api/conversations", route => route.fulfill({status:409,json:{error:"暂时无法新建"}}),{times:1});
    const create = page.getByRole("button",{name:"新建",exact:true});
    await create.click();
    await expect(page.getByRole("alert")).toContainText("暂时无法新建");
    await expect(input).toHaveValue("发起失败也保留");
    await expect(input).toBeEnabled();
    await expect(create).toBeEnabled();
    await page.keyboard.press("Control+n");
    await expect(page.getByRole("heading",{name:"新对话",exact:true})).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await expect(page.getByText("暂时无法新建")).toHaveCount(0);
    expect(store.listConversations()).toHaveLength(2);
  });
});

test("a failed snapshot after creating a chat keeps input locked until reload and never duplicates the chat", async ({page}) => {
  await withProject(page, async store => {
    const input = page.getByTestId("message-body");
    await input.fill("保留旧稿");
    // A pending workspace update can trigger another GET between the error
    // and the click. Keep failing those reads until the user actually retries.
    await page.route("**/api/state?**", async route => {
      const target = new URL(route.request().url()).searchParams.get("conversationId");
      if (target && target !== "default" && !await page.locator("html").getAttribute("data-retry-requested")) {
        return route.fulfill({status:503,json:{error:"对话暂未加载"}});
      }
      await route.continue();
    });
    await page.getByRole("button",{name:"新建",exact:true}).click();
    await expect(page.getByText("对话暂未加载")).toBeVisible();
    await expect(page.locator(".conversation-loading, .studio-hero")).toHaveCount(0);
    await expect(page.locator(".stream-scroll")).not.toHaveAttribute("aria-busy","true");
    await expect(input).toBeDisabled();
    await expect(page.getByRole("button",{name:"发送",exact:true})).toBeDisabled();
    await page.keyboard.press("Control+n");
    const retry = page.getByRole("button",{name:"重新加载",exact:true});
    await retry.evaluate(button => button.addEventListener("click", () => {
      document.documentElement.dataset.retryRequested = "true";
    }, {capture:true,once:true}));
    await retry.click();
    await expect(page.getByRole("heading",{name:"新对话",exact:true})).toBeVisible();
    await expect(page.locator(".studio-hero")).toBeVisible();
    await expect(input).toBeEnabled();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("");
    await page.getByLabel("对话列表",{exact:true}).getByText("默认对话").click();
    await expect(input).toHaveValue("保留旧稿");
    expect(store.listConversations()).toHaveLength(2);
    await page.unrouteAll({behavior:"wait"});
  });
});

test("a delayed new chat response from another project cannot replace the current draft", async ({page}) => {
  if (!process.env.PA_TEST_ROOT) throw new Error("Requires isolated test root");
  const other = mkdtempSync(join(resolve(process.env.PA_TEST_ROOT), "creation-switch-"));
  try {
    await withProject(page, async store => {
      const input = page.getByTestId("message-body");
      const create = page.getByRole("button",{name:"新建",exact:true});
      await input.fill("原项目的草稿");
      await withDelayedCreation(page, async release => {
        await create.click();
        await expect.poll(() => store.listConversations().length).toBe(2);
        await page.locator(".toc-switcher-summary").click();
        await page.getByRole("button",{name:"输入路径",exact:true}).click();
        await page.getByLabel("switch-project-path").fill(other);
        await page.getByRole("button",{name:"打开目录",exact:true}).click();
        await expect(page.locator(".toc-switcher-summary")).toHaveAttribute("title", other);
        await expect(input).toHaveValue("");
        await input.fill("新项目的草稿");
        const settled = page.waitForResponse(r => r.url().endsWith("/api/conversations") && r.request().method() === "POST");
        release();
        await settled;
        await expect(create).toBeEnabled();
        await expect(input).toHaveValue("新项目的草稿");
        await expect(page.getByLabel("对话列表",{exact:true}).locator(".nav-conv-main")).toHaveCount(1);
      });
    });
  } finally {
    rmSync(other, {recursive:true, force:true, maxRetries:5, retryDelay:150});
  }
});

async function expectCentered(page: Page, empty = true) {
  await expect.poll(() => page.evaluate(checkEmpty => {
    const center = (selector: string) => {
      const rect = document.querySelector(selector)?.getBoundingClientRect();
      return rect && rect.width ? rect.left + rect.width / 2 : Infinity;
    };
    const target = center(".chat");
    const parts = [".proofing-pinned-inner", ".stream-inner", ".composer-editor"];
    if (checkEmpty) parts.push(".studio-hero", ".onboarding-title", ".onboarding-prompts");
    return Math.max(...parts.map(p => Math.abs(center(p) - target)));
  }, empty)).toBeLessThanOrEqual(1);
  await expect(page.getByRole("button", { name: "会话流转", exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test("empty projects support attached and modal inspectors; header, messages and composer stay centered", async ({ page }) => {
  await withProject(page, async () => {
    const panel = page.getByRole("complementary", { name: "会话详情" });
    const open = page.getByRole("button", { name: "显示右侧栏" });
    const hide = page.getByRole("button", { name: "隐藏右侧栏" });
    const input = page.getByTestId("message-body");
    await expect(panel.getByRole("button", { name: "添加第一位 AI 成员" })).toBeVisible();
    await expect(page.locator(".studio-hero .btn-primary")).toHaveCount(1);
    await expect(page.locator(".studio-hero .onboarding-title")).toHaveText("今天想做点什么？");
    await expect(page.locator(".studio-hero .studio-fold")).toBeInViewport({ ratio: 1 });
    // An empty chat shares the reading pane with the real composer.
    const editor = page.locator(".composer-editor");
    const spare = () => editor.evaluate(el => el.closest(".chat")!.getBoundingClientRect().bottom -
      el.getBoundingClientRect().bottom);
    const spaceBeforeDraft = await spare();
    expect(spaceBeforeDraft).toBeGreaterThan(80);
    const draft = "整理部分章节\n".repeat(40);
    await input.fill(draft);
    await expect.poll(spare).toBeLessThan(spaceBeforeDraft - 20);
    await expect(editor).toBeInViewport({ ratio: 0.99 });
    await expect(input).toHaveValue(draft);
    await input.clear();
    await expect.poll(spare).toBeGreaterThanOrEqual(spaceBeforeDraft - 1);
    await expect(page.locator(".at-count:visible")).toHaveCount(0);
    const starters = page.locator(".studio-scenario-card");
    await expect(starters).toHaveCount(4);
    const positions = await starters.evaluateAll(buttons => buttons.map(button => {
      const preview = button.querySelector(".studio-scenario-preview")!;
      return { left: button.getBoundingClientRect().left, top: button.getBoundingClientRect().top,
        lines: Math.round(preview.getBoundingClientRect().height / parseFloat(getComputedStyle(preview).lineHeight)) };
    }));
    expect(new Set(positions.map(p => p.left)).size).toBe(2);
    expect(new Set(positions.map(p => p.top)).size).toBe(2);
    expect(positions.every(p => p.lines === 1)).toBe(true);
    await expect(starters.first()).toHaveAccessibleDescription(/核心模块/);
    await page.getByRole("button", { name: "架构讨论", exact: true }).click();
    await expect(input).toHaveValue(/目录结构/);
    await page.getByRole("button", { name: "问题排查", exact: true }).press("Enter");
    await expect(input).toHaveValue(/目录结构.*\n.*定位异常/);
    await input.clear();
    await expectCentered(page);
    await hide.click();
    await expect(panel).toHaveCount(0);
    await expectCentered(page);
    await page.reload();
    await expect(open).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".composer [role=radio]")).toHaveCount(2);
    await expect(page.getByText("双人协作")).toHaveCount(0);
    await expect(page.locator(".composer").getByRole("button", { name: "更多操作" })).toHaveCount(0);
    await page.getByRole("radio", { name: "快速修改" }).click();
    await expect(page.getByLabel("快速修改预检")).toContainText("添加实施成员");
    await expect(page.locator(".direct-preview .at-warning")).toHaveCount(0);
    await input.fill("稍后继续补充");
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
    for (const width of [1230, 1024, 390, 320]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 690 });
      await expectCentered(page);
      if (width === 320) {
        const last = page.locator(".studio-scenario-card").last();
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 0.99 });
      }
      await open.click();
      const drawer = page.getByRole("dialog", { name: "右侧栏" });
      await expect(drawer.getByRole("heading", { name: "团队成员" })).toBeInViewport();
      await expect(drawer.getByRole("button", { name: "流转到其他对话" })).toBeEnabled();
      if (width > 400) await page.keyboard.press("Escape");
      else await drawer.getByRole("button", { name: "关闭右侧栏" }).click();
      await expect(drawer).toHaveCount(0);
      await expect(open).toBeFocused();
      await expect(input).toHaveValue("稍后继续补充");
    }
    await open.click();
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect(panel).toHaveCount(0);
    await open.click();
    await expect(panel).toBeVisible();
    await expectCentered(page);
    await page.setViewportSize({ width: 960, height: 720 });
    await expect(panel).toHaveCount(0);
  });
});

test("handoff is always available, even without AI members or a first message", async ({ page }) => {
  await withProject(page, async store => {
    const handoff = page.getByRole("button", { name: "会话流转", exact: true });
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    const content = dialog.getByLabel("交接内容");
    const submit = dialog.getByRole("button", { name: "确认流转并切换" });
    await handoff.click();
    await expect(dialog).toContainText("可以手写交接内容");
    await expect(submit).toBeDisabled();
    await dialog.getByLabel("新对话标题").fill("接手绘图");
    await content.fill("先核对图片比例");
    await submit.click();
    await expect(page.getByRole("heading", { name: "接手绘图" })).toBeVisible();
    await expect(page.locator(".messages")).toContainText("先核对图片比例");
    const actions = page.locator(".message .msg-action-bar").first();
    await page.mouse.move(4, 4);
    await expect(actions).toHaveCSS("opacity", "0");
    await page.locator(".message").first().hover();
    await expect(actions).toHaveCSS("opacity", "1");
    await page.mouse.move(4, 4);
    await actions.getByRole("button", { name: "复制" }).focus();
    await page.keyboard.press("Tab");
    await expect(actions.getByRole("button", { name: "整理为方案" })).toBeFocused();
    await expect(actions).toHaveCSS("opacity", "1");
    await expectCentered(page, false);
    await page.getByRole("button", { name: "隐藏右侧栏" }).click();
    await expectCentered(page, false);
    await handoff.click();
    await expect(content).toHaveValue(/先核对图片比例/);
    await dialog.getByText("发送到已有对话").click();
    await content.fill("已核对，继续下一步");
    await submit.click();
    await expect(page.locator(".messages")).toContainText("已核对，继续下一步");
    expect(store.listMessages().length).toBe(2);
  });
});

test.describe("touch message controls", () => {
  test.use({ hasTouch: true });
  test("message actions stay available without a hover gesture", async ({ page }) => {
    await withProject(page, async store => {
      store.sendMessage({ author: "owner", body: "请看一看" });
      await page.reload();
      await expect(page.locator(".message .msg-action-bar").first()).toHaveCSS("opacity", "1");
      await page.getByRole("button", { name: "流转", exact: true }).tap();
      await expect(page.getByRole("dialog", { name: "会话流转" })).toBeVisible();
    });
  });
});

test("closing find returns to the composer without stealing the next project search", async ({ page }) => {
  await withProject(page, async () => {
    const composer = page.getByTestId("message-body");
    const local = page.getByRole("searchbox", { name: "消息关键词" });
    const project = page.getByLabel("搜索对话或项目");
    await composer.fill("待发草稿");
    await page.keyboard.press("Control+f");
    await expect(local).toBeFocused();
    await local.press("Escape");
    await expect(composer).toBeFocused();

    await page.keyboard.press("Control+f");
    await expect(local).toBeFocused();
    // Both key events land before the browser paints. An unguarded deferred
    // return from Escape would move the next input back into the draft.
    await local.evaluate(async input => {
      const options = { bubbles: true, cancelable: true };
      input.dispatchEvent(new KeyboardEvent("keydown", { ...options, key: "Escape" }));
      await Promise.resolve();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { ...options, key: "k", ctrlKey: true }));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    await expect(local).toHaveCount(0);
    await expect(project).toBeFocused();
    await page.keyboard.insertText("行程 2 ·");
    await expect(project).toHaveValue("行程 2 ·");
    await expect(composer).toHaveValue("待发草稿");
  });
});

test("handoff starts at the visible search result and keeps historical, latest and edited messages separate", async ({ page }) => {
  await withProject(page, async store => {
    store.renameConversation("default", "行程");
    const other = store.createConversation({ title: "地理索引", mode: "plan" });
    const insert = store.db.prepare(
      "INSERT INTO messages(id, conversation_id, author, body, audience, created_at) VALUES (?, 'default', ?, ?, ?, ?)",
    );
    store.db.exec("BEGIN");
    for (let n = 0; n < 110; n++) {
      const author = n === 4 ? "system" : "owner";
      insert.run("m-" + n, author, "行程 " + n + " · " + (n === 20 ? "星河".repeat(60) : "逐日记录"), n === 3 ? "reader" : "",
        new Date(1700000000000 + n * 60000).toISOString());
    }
    store.db.exec("COMMIT");
    await page.reload();
    await page.getByLabel("对话列表", { exact: true }).getByText("行程", { exact: true }).click();
    await page.keyboard.press("Control+f");
    await page.getByRole("searchbox", { name: "消息关键词" }).fill("行程 2 ·");
    await expect(page.locator(".at-found")).toContainText("行程 2 ·");
    await expect(page.locator(".at-found")).toBeInViewport();
    const open = page.getByRole("button", { name: "会话流转", exact: true });
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    const picker = page.getByRole("dialog", { name: "选择消息" });
    const choose = dialog.getByRole("button", { name: "选择消息" });
    const content = dialog.getByLabel("交接内容");
    const title = dialog.getByLabel("新对话标题");
    const item = (n: number) => picker.getByRole("checkbox", { name: new RegExp("行程 " + n + " ·") });
    await open.click();
    await expect(content).toHaveValue("行程 2 · 逐日记录");
    await expect(dialog).toContainText("正在阅读");
    await page.keyboard.press("Escape");
    await page.getByRole("searchbox", { name: "消息关键词" }).press("Escape");
    await page.keyboard.press("Control+k");
    await page.getByLabel("搜索对话或项目").fill("行程 2 ·");
    await page.getByRole("region", { name: "匹配消息" }).getByRole("button").first().click();
    await expect(page.locator(".at-found")).toBeInViewport();
    await page.getByLabel("消息关键词").press("Escape");
    await expect(page.locator(".at-found")).toHaveCount(0);
    await open.click();
    await expect(content).toHaveValue("行程 2 · 逐日记录");
    await page.keyboard.press("Escape");
    await page.locator(".messages.stream-scroll").evaluate(el => { el.scrollTop += 140; });
    await open.click();
    await expect(content).toHaveValue("");
    await expect(dialog).not.toContainText("正在阅读");
    await choose.click();
    await item(2).check();
    await picker.getByRole("button", { name: "带入 1 条" }).click();
    await title.fill("我保留的标题");
    await dialog.getByRole("radio", { name: "快速修改" }).click();
    await content.fill("我编辑的草稿");
    await choose.click();
    await expect(item(2)).toBeChecked();
    await expect(item(3)).toHaveCount(0);
    await expect(item(4)).toHaveCount(0);
    await expect(item(103)).toHaveCount(0);
    await expect(item(104)).toHaveCount(1);
    await item(109).check();
    await page.keyboard.press("Escape");
    await expect(content).toHaveValue("我编辑的草稿");
    await expect(title).toHaveValue("我保留的标题");
    await expect(dialog.getByRole("radio", { name: "快速修改" })).toBeChecked();
    await choose.click();
    await expect(item(109)).not.toBeChecked();
    await item(109).check();
    await picker.getByRole("button", { name: "替换已编辑内容" }).click();
    await expect(content).toHaveValue(/行程 2 ·[\s\S]+行程 109 ·/);
    await dialog.getByRole("button", { name: "撤销替换" }).click();
    await expect(content).toHaveValue("我编辑的草稿");
    await dialog.getByText("发送到已有对话").click();
    await dialog.getByRole("radio", { name: "切换为快速修改" }).click();
    await choose.click();
    await item(107).check();
    await picker.getByRole("searchbox").fill("星河");
    await picker.getByRole("button", { name: "全文" }).click();
    await expect(picker.getByRole("button", { name: "收起" })).toBeVisible();
    await item(20).check();
    await picker.getByRole("searchbox").clear();
    await picker.getByRole("button", { name: "已选 3 条" }).click();
    await expect(picker.getByRole("checkbox")).toHaveCount(3);
    await picker.getByRole("button", { name: "替换已编辑内容" }).click();
    await expect(dialog.getByLabel("选择已有对话")).toHaveValue(other.id);
    await expect(dialog.getByRole("radio", { name: "切换为快速修改" })).toBeChecked();
    const expected = "【我】\n行程 2 · 逐日记录\n\n【我】\n行程 20 · " + "星河".repeat(60) + "\n\n【我】\n行程 107 · 逐日记录";
    await expect(content).toHaveValue(expected);
    await dialog.getByRole("button", { name: "确认流转并切换" }).click();
    await expect(page.getByRole("heading", { name: "地理索引", exact: true })).toBeVisible();
    const stored = store.listConversationHandoffs();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      sourceMessageIds: ["m-2", "m-20", "m-107"], content: expected, mode: "build", toConversationId: other.id,
    });
  });
});

test("handoff to a new conversation excludes private text in the picker and preserves it only on single transfer", async ({ page }) => {
  await withProject(page, async store => {
    store.addRole({ id: "editor", name: "编者", kind: "review", agentConfig: "none", backend: "none" });
    const first = store.sendMessage({ author: "owner", body: "公开行程" });
    const secret = store.sendMessage({ author: "owner", body: "私人计划", audience: ["editor"] });
    store.sendMessage({ author: "system", body: "内部通知" });
    store.sendMessage({ author: "user", body: "[方案评审] 审核提示 (v1)\n不要带入" });
    await page.reload();
    await page.locator('[data-entry-id="msg:' + secret.id + '"]').getByRole("button", { name: "流转", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    await expect(dialog.getByLabel("交接内容")).toHaveValue("私人计划");
    await expect(dialog.getByRole("button", { name: "选择消息" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "会话流转", exact: true }).click();
    await expect(dialog.getByLabel("交接内容")).toHaveValue("公开行程");
    await dialog.getByRole("button", { name: "选择消息" }).click();
    const picker = page.getByRole("dialog", { name: "选择消息" });
    await expect(picker.getByRole("checkbox")).toHaveCount(1);
    await picker.getByRole("button", { name: "清空", exact: true }).click();
    await picker.getByRole("button", { name: "清空并手写" }).click();
    await expect(dialog.getByLabel("交接内容")).toHaveValue("");
    await dialog.getByRole("button", { name: "选择消息" }).click();
    await picker.getByRole("checkbox", { name: /公开行程/ }).check();
    await picker.getByRole("button", { name: "带入 1 条" }).click();
    await dialog.getByLabel("新对话标题").fill("行程副本");
    await dialog.getByRole("button", { name: "确认流转并切换" }).click();
    await expect(page.getByRole("heading", { name: "行程副本", exact: true })).toBeVisible();
    expect(store.listConversationHandoffs()[0].sourceMessageIds).toEqual([first.id]);
    await expect(page.locator(".messages")).not.toContainText(/私人计划|内部通知|不要带入/);
  });
});

test("handoff reads task messages beyond the current page and preserves each edited draft", async ({ page }) => {
  await withProject(page, async store => {
    const source = "核对旧方案中的图片";
    store.sendMessage({ author: "owner", body: source });
    await page.reload();
    await page.getByRole("button", { name: "整理为方案" }).click();
    await page.getByPlaceholder("项目内的相对文件路径").fill("sample.md");
    await page.getByPlaceholder("每行一个可检查的结果").fill("图文一致");
    await page.getByRole("button", { name: "保存方案" }).click();
    await expect(page.getByTestId("plan-card")).toBeVisible();
    const sourceId = store.listMessages().find(message => message.body === source)!.id;
    expect(() => store.handoffConversation({
      fromConversationId: "default", publicSelection: true, content: "重新编辑", sourceMessageIds: [sourceId],
    })).toThrow(/可选范围/);
    await page.getByRole("button", { name: "会话流转", exact: true }).click();
    await expect(page.getByRole("dialog").getByRole("button", { name: "选择消息" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    for (let i = 0; i < 60; i++) store.sendMessage({ author: "owner", body: "普通消息 " + i });
    await page.reload();
    await expect(page.locator(".messages")).toContainText("普通消息 59");
    await page.getByRole("button", { name: "会话流转", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    const task = dialog.getByRole("combobox").first();
    const content = dialog.getByLabel("交接内容");
    await expect(content).toHaveValue(/普通消息 54[\s\S]*普通消息 59/);
    await content.fill("编辑过的交接草稿");
    await page.route("**/api/conversations/*/messages?*taskId=*", route => route.abort(), { times: 1 });
    await task.selectOption({ index: 1 });
    await expect(dialog.getByRole("alert")).toContainText("未能读取");
    await expect(dialog.getByRole("button", { name: "确认流转并切换" })).toBeDisabled();
    await dialog.getByRole("button", { name: "重试" }).click();
    await expect(content).toHaveValue(source);
    await content.fill("只交接图片");
    await task.selectOption("");
    await expect(content).toHaveValue("编辑过的交接草稿");
    await task.selectOption({ index: 1 });
    await expect(content).toHaveValue("只交接图片");
  });
});

test("handoff retries reuse the exact request after a lost response for new and existing targets", async ({ page }) => {
  await withProject(page, async store => {
    const handoff = page.getByRole("button", { name: "会话流转", exact: true });
    const dialog = page.getByRole("dialog", { name: "会话流转" });
    const body = dialog.getByLabel("交接内容");
    const submit = dialog.getByRole("button", { name: "确认流转并切换" });
    const attempts: Array<{ requestId: string; content: string }> = [];
    await page.route("**/api/conversations/*/handoff", async route => {
      attempts.push(route.request().postDataJSON());
      if (attempts.length === 3) return route.abort(); // User edits this attempt before retrying.
      if (attempts.length === 1 || attempts.length === 4) {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        return route.abort("failed");
      }
      await route.continue();
    });
    await handoff.click();
    await dialog.getByLabel("新对话标题").fill("移动端交接");
    await body.fill("修正图文布局");
    await dialog.locator("form").evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(dialog.getByRole("alert")).toContainText("重试");
    await expect(submit).toBeEnabled();
    expect(attempts).toHaveLength(1);
    expect(store.listConversations()).toHaveLength(2);
    expect(store.listMessages()).toHaveLength(1);
    await body.fill(" 修正图文布局 ");
    await submit.click();
    await expect(page.getByRole("heading", { name: "移动端交接", exact: true })).toBeVisible();
    expect(attempts[0].requestId).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(store.listConversations()).toHaveLength(2);
    expect(store.listMessages()).toHaveLength(1);

    await handoff.click();
    await dialog.getByText("发送到已有对话").click();
    await body.fill("返回草稿");
    await submit.click();
    await expect(dialog.getByRole("alert")).toContainText("重试");
    await body.fill("返回定稿");
    await submit.click();
    await expect(submit).toBeEnabled();
    await expect(dialog.getByRole("alert")).toContainText("重试");
    expect(attempts[3].requestId).not.toBe(attempts[2].requestId);
    await submit.click();
    await expect(page.locator(".messages")).toContainText("返回定稿");
    expect(attempts[4]).toEqual(attempts[3]);
    expect(attempts).toHaveLength(5);
    expect(store.listConversations()).toHaveLength(2);
    expect(store.listMessages()).toHaveLength(2);
  });
});

test("member settings preserve drafts and keyboard access through folds, edits, failures and tabs", async ({ page }) => {
  await withProject(page, async store => {
    let requests = 0;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/roles", async route => {
      if (++requests !== 1) return route.continue();
      await waiting;
      await route.fulfill({ status: 409, json: { error: "名字重复，请换个名称" } });
    });
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    const name = page.getByLabel("role-name", { exact: true });
    const toggle = page.locator('[aria-controls="new-project-member"]');
    const add = page.locator('#new-project-member button[type="submit"]');
    await expect(add).toHaveAccessibleName("添加成员");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(add).toBeInViewport();
    await name.fill("小林");
    await name.press("Tab");
    await expect(page.getByLabel("role-kind")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("role-agent")).toBeFocused();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(name).toBeHidden();
    await toggle.press("Enter");
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("小林");
    await add.click();
    try {
      await expect(add).toBeDisabled();
      await expect(name).toBeDisabled();
      await page.getByRole("tab", { name: "外观" }).click();
      await page.getByRole("tab", { name: "成员与模型" }).click();
      await expect(add).toBeDisabled();
      expect(requests).toBe(1);
    } finally { release(); }
    await expect(page.locator(".member-form").getByRole("alert")).toContainText("名字重复");
    await expect(name).toHaveValue("小林");
    await name.fill("小舟");
    await add.click();
    await expect(name).toBeHidden();
    const role = store.listRoles()[0]!;
    expect(role.name).toBe("小舟");
    await expect(page.getByTestId("member-row-" + role.id)).toContainText("未连接模型");
    await toggle.click();
    await name.fill("小周");
    await page.getByLabel("role-kind").selectOption("review");
    await add.click();
    await expect(name).toBeHidden();
    const reviewer = store.listRoles().find(r => r.name === "小周")!;
    const assignment = page.locator("summary", { hasText: "任务分工" });
    await assignment.press("Enter");
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("collab-impl-role")).toBeFocused();
    await page.getByLabel("collab-impl-role").selectOption(role.id);
    await page.getByLabel("collab-review-role").selectOption(reviewer.id);
    await assignment.click();
    await page.getByLabel("edit-role-" + role.id, { exact: true }).click();
    await page.getByLabel("edit-role-" + reviewer.id, { exact: true }).click();
    await page.route("**/api/roles/*/config", route =>
      route.fulfill({ status: 409, json: { error: "模型不可用，请重新选择" } }));
    await page.getByLabel("save-role-" + role.id).click();
    await expect(page.getByTestId("member-row-" + role.id).getByRole("alert")).toContainText("模型不可用");
    await expect(page.getByLabel("save-role-" + reviewer.id)).toBeVisible();
    await assignment.click();
    await expect(page.getByLabel("collab-impl-role")).toHaveValue(role.id);
    await expect(page.getByLabel("collab-review-role")).toHaveValue(reviewer.id);
    await expect(page.getByRole("button", { name: "保存并准备成员" })).toBeEnabled();
  });
});

test("member settings keep secret drafts separate and retire stale probes without model calls", async ({ page }) => {
  const models = [{ id: "fixture-local", verified: true, efforts: ["low", "high"], defaultEffort: "low" }];
  let status = "unchecked";
  let deepSeekConfigured = false;
  const backends = () => [
    { id: "codex-app-server", label: "Codex", available: true, statusKind: "ready", providers: [{ id: "local", models }] },
    { id: "agy", label: "AGY", available: false, statusKind: "auth_required", providers: [] },
    { id: "openai-api", label: "OpenAI", available: true, statusKind: status, credentialConfigured: status !== "unconfigured", providers: [{ id: "api", models }] },
    { id: "deepseek-api", label: "DeepSeek", available: true, statusKind: deepSeekConfigured ? "unchecked" : "unconfigured", credentialConfigured: deepSeekConfigured, providers: [] },
    { id: "deepseek-harness", label: "DeepSeek Harness", available: false, providers: [] },
  ];
  let probes = 0;
  await page.route("**/api/backends/capabilities", async route => route.fulfill({ json: { backends: backends() } }));
  await page.route("**/api/backends/credentials", async route => {
    if (route.request().method() === "POST") {
      if (route.request().postDataJSON().backend === "deepseek-api") deepSeekConfigured = true;
      else status = "unchecked";
      return route.fulfill({ json: { backends: backends() } });
    }
    const empty = { source: "none", configured: false, maskedKey: null, baseUrl: null };
    await route.fulfill({ json: { credentials: {
      "openai-api": { ...empty, configured: status !== "unconfigured" },
      "deepseek-api": { ...empty, configured: deepSeekConfigured },
    } } });
  });
  await page.route("**/api/backends/credentials/openai-api", async route => {
    status = "unconfigured";
    await route.fulfill({ json: { backends: backends() } });
  });
  await page.route("**/api/backends/probe", async route => {
    probes++;
    if (route.request().postDataJSON().backend === "deepseek-harness") {
      return route.fulfill({ json: { results: { "deepseek-harness": { ok: false, status: "auth_error" } } } });
    }
    status = "ready";
    await route.fulfill({ json: { backends: backends(), results: { "openai-api": { ok: true, status, latencyMs: 4 } } } });
  });
  await withProject(page, async () => {
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.getByLabel("role-name").fill("小舟");
    await page.getByLabel("role-agent").selectOption("codex-app-server");
    await expect(page.getByLabel("role-model")).toHaveValue("fixture-local");
    await page.getByLabel("role-effort").selectOption("high");
    const key = page.getByLabel("openai-api-api-key");
    const other = page.getByLabel("deepseek-api-api-key");
    const statusLabel = page.getByTestId("provider-status-openai-api");
    await expect(key).toBeHidden();
    await page.getByRole("button", { name: "管理模型连接" }).click();
    await expect(page.getByTestId("provider-status-agy")).toHaveText("需登录");
    await expect(page.getByTestId("provider-status-codex-app-server")).toHaveText("可用");
    await expect(statusLabel).toHaveText("已配置，未检测");
    await expect(page.getByTestId("provider-status-deepseek-api")).toHaveText("未配置");
    expect(probes).toBe(0);
    await page.getByLabel("probe-backend-openai-api").click();
    await expect(statusLabel).toHaveText("可用");
    await key.fill("fixture-key");
    await other.fill("other-draft");
    await page.getByTestId("credential-card-deepseek-api").getByText("自定义接口").click();
    const url = page.getByLabel("deepseek-api-base-url");
    await url.fill("https://fixture.invalid");
    await page.locator("summary", { hasText: "模型连接与密钥" }).click();
    await page.getByRole("tab", { name: "外观" }).click();
    await page.getByRole("tab", { name: "成员与模型" }).click();
    await expect(page.getByLabel("role-effort")).toHaveValue("high");
    await page.getByRole("button", { name: "管理模型连接" }).click();
    await expect(key).toHaveValue("fixture-key");
    await expect(key).toHaveAttribute("type", "password");
    await expect(page.getByLabel("probe-backend-openai-api")).toBeDisabled();
    await page.getByLabel("save-credential-openai-api").click();
    await expect(key).toHaveValue("");
    await expect(statusLabel).toHaveText("已配置，未检测");
    await expect(other).toHaveValue("other-draft");
    await expect(url).toHaveValue("https://fixture.invalid");
    await page.getByLabel("probe-backend-openai-api").click();
    await expect(statusLabel).toHaveText("可用");
    await page.getByLabel("clear-credential-openai-api", { exact: true }).click();
    await page.getByLabel("confirm-clear-credential-openai-api").click();
    await expect(statusLabel).toHaveText("未配置");
    await page.setViewportSize({ width: 320, height: 680 });
    await url.focus();
    await expect(url).toBeInViewport();
    expect(await page.locator(".settings-body").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.getByRole("button", { name: "管理模型连接" }).click();
    await expect(other).toHaveValue("");
    await other.fill("fixture-deepseek");
    await page.getByLabel("save-credential-deepseek-api").click();
    await expect(other).toHaveValue("");
    await expect(page.getByTestId("provider-status-deepseek-api")).toHaveText("已配置，未检测");
    expect(probes).toBe(2);
    const harness = page.getByTestId("provider-status-deepseek-harness");
    await page.getByLabel("probe-backend-deepseek-harness").click();
    await expect(harness).toHaveText("密钥无效");
    await other.fill("fixture-replacement");
    await page.getByLabel("save-credential-deepseek-api").click();
    await expect(other).toHaveValue("");
    await expect(harness).toHaveText("未检测");
    expect(probes).toBe(3);
  });
});

test("uninstalled DSH is optional and installation instructions are only shown on demand", async ({ page }) => {
  const backends = [{ id: "deepseek-harness", label: "DeepSeek Harness", available: false, statusKind: "not_installed",
    reason: "仅使用 DeepSeek API 时无需安装。", providers: [] }];
  await page.route("**/api/backends/capabilities", route => route.fulfill({ json: { backends } }));
  await withProject(page, async () => {
    await page.getByRole("button", { name: "应用设置", exact: true }).click();
    await page.getByRole("button", { name: "管理模型连接" }).click();
    await expect(page.getByTestId("provider-status-deepseek-harness")).toHaveText("未安装（可选）");
    const card = page.getByTestId("provider-card-deepseek-harness");
    const hint = card.getByTestId("provider-hint-deepseek-harness");
    await expect(hint).toBeHidden();
    await card.getByRole("button", { name: "安装方式" }).click();
    await expect(hint).toContainText("npm ci --prefix");
    await expect(card).toContainText("npm run dsh:install");
    await card.getByRole("button", { name: "收起" }).click();
    await expect(hint).toBeHidden();
  });
});

test("conversation mode failures restore the confirmed selection and preserve message drafts", async ({ page }) => {
  await withProject(page, async store => {
    const field = page.getByTestId("message-body");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const plan = page.getByRole("radio", { name: "讨论", exact: true });
    const build = page.getByRole("radio", { name: "快速修改", exact: true });
    const group = page.getByRole("radiogroup", { name: "工作模式切换" });
    const writes: object[] = [];
    await page.route("**/api/conversations/default", async route => {
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) return route.fulfill({ status: 503, json: { error: "暂时不可用" } });
      if (writes.length === 2) {
        await route.fetch();
        return route.abort();
      }
      return route.continue();
    });
    await field.fill("核对后再发送");
    await field.press("Control+.");
    await expect(page.locator(".composer-status-row")).toContainText("模式切换失败");
    await expect(plan).toBeChecked();
    await expect(field).toHaveValue("核对后再发送");
    await expect(send).toBeEnabled();
    expect(store.getConversation("default")?.mode).toBe("plan");
    await build.click();
    await expect(group).toHaveAttribute("aria-busy", "false");
    await expect(build).toBeChecked();
    await expect(page.locator(".composer-status-row").filter({ hasText: "模式切换失败" })).toHaveCount(0);
    expect(store.getConversation("default")?.mode).toBe("build");
    await field.press("Control+.");
    await expect(plan).toBeChecked();
    await expect(send).toBeEnabled();
    await expect(field).toHaveValue("核对后再发送");
    expect(store.getConversation("default")?.mode).toBe("plan");
    expect(writes).toEqual(["build", "build", "plan"].map(mode => ({
      mode, workspaceBinding: expect.objectContaining({ projectId: store.projectId, root: store.root }),
    })));
    expect(store.listMessages()).toHaveLength(0);
  });
});

test("conversation mode keeps sending locked if neither the save nor the verification can be confirmed", async ({ page }) => {
  await withProject(page, async store => {
    const field = page.getByTestId("message-body");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const plan = page.getByRole("radio", { name: "讨论", exact: true });
    await field.fill("恢复网络后再发");
    await page.route("**/api/workbench*", route => route.abort());
    await page.route("**/api/conversations/default", route => route.abort(), { times: 1 });
    await field.press("Control+.");
    await expect(page.getByRole("alert")).toContainText("暂时无法确认工作模式");
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await expect(field).toHaveValue("恢复网络后再发");
    await page.unroute("**/api/workbench*");
    await plan.click();
    await expect(send).toBeEnabled();
    await expect(page.getByText(/暂时无法确认工作模式/)).toHaveCount(0);
    expect(store.listMessages()).toHaveLength(0);
    expect(store.getConversation("default")?.mode).toBe("plan");
  });
});

test("conversation mode changes serialize across navigation and cancel an in-progress attachment send", async ({ page }) => {
  await withProject(page, async store => {
    const other = store.createConversation({ title: "另一条对话", mode: "plan" });
    await page.reload();
    const nav = page.getByLabel("对话列表", { exact: true });
    await nav.getByText("默认对话", { exact: true }).click();
    const field = page.getByTestId("message-body");
    const send = page.getByRole("button", { name: "发送", exact: true });
    const plan = page.getByRole("radio", { name: "讨论", exact: true });
    const build = page.getByRole("radio", { name: "快速修改", exact: true });
    const changes: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/conversations/default", async route => {
      changes.push(route.request().postDataJSON().mode);
      if (changes.length === 1) await pending;
      return route.continue();
    });
    try {
      await field.fill("A 的草稿");
      await page.getByLabel("attachment", { exact: true }).setInputFiles({
        name: "mode.txt", mimeType: "text/plain", buffer: Buffer.from("attachment"),
      });
      await page.evaluate(() => {
        const read = File.prototype.arrayBuffer;
        File.prototype.arrayBuffer = async function() {
          await new Promise<void>(resolve => window.addEventListener("resume-read", () => resolve(), { once: true }));
          return read.call(this);
        };
      });
      await send.click();
      await build.click();
      await expect.poll(() => changes).toEqual(["build"]);
      await field.press("Control+.");
      await expect(plan).toBeChecked();
      await expect(send).toBeDisabled();
      await page.evaluate(() => window.dispatchEvent(new Event("resume-read")));
      await expect(page.locator(".composer-status-row")).toContainText("原消息未发送");
      await field.fill("A 保存中继续修改");
      await field.press("Enter");
      await expect(field).toHaveValue("A 保存中继续修改");
      await expect(page.getByRole("button", { name: "移除附件 mode.txt" })).toBeVisible();
      await nav.getByText("另一条对话", { exact: true }).click();
      await field.fill("B 的草稿");
      await expect(send).toBeEnabled();
      expect(changes).toEqual(["build"]);
      release();
      await expect.poll(() => changes).toEqual(["build", "plan"]);
      await expect.poll(() => store.getConversation("default")?.mode).toBe("plan");
      await expect(plan).toBeChecked();
      await expect(field).toHaveValue("B 的草稿");
      await nav.getByText("默认对话", { exact: true }).click();
      await expect(field).toHaveValue("A 保存中继续修改");
      await expect(plan).toBeChecked();
      await expect(send).toBeEnabled();
      expect(store.getConversation(other.id)?.mode).toBe("plan");
      expect(store.listMessages()).toHaveLength(0);
    } finally { release(); }
  });
});

test("conversation rename and deletion carry the current workspace binding", async ({ page }) => {
  await withProject(page, async store => {
    const operations: { method: string; binding: unknown }[] = [];
    page.on("request", request => {
      if (request.url().endsWith("/api/conversations/default")) {
        operations.push({ method: request.method(), binding: request.postDataJSON()?.workspaceBinding });
      }
    });
    const row = page.locator(".nav-conv-row").first();
    await row.hover();
    await row.getByRole("button", { name: "重命名", exact: true }).click();
    await page.getByLabel("重命名对话标题").fill("更新后的标题");
    await page.getByLabel("重命名对话标题").press("Enter");
    await expect(row).toContainText("更新后的标题");
    await row.hover();
    await row.getByRole("button", { name: "删除", exact: true }).click();
    await row.getByRole("button", { name: "确认删除", exact: true }).click();
    await expect(row).not.toContainText("更新后的标题");
    expect(operations).toEqual(["PATCH", "DELETE"].map(method => ({
      method, binding: expect.objectContaining({ root: store.root, projectId: store.projectId }),
    })));
    expect(store.getConversation("default")).toBeNull();
  });
});
