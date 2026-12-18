import { expect, test, type Page } from "@playwright/test";
import { resolve } from "node:path";
import type { ReviewSnapshot } from "../../packages/contracts/review.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });

let js = "", css = "";
test.beforeAll(async () => {
  // Mount the production review component with an isolated in-memory bundle. No workspace or provider is opened.
  const { build } = await import("vite");
  const output = await build({
    configFile: false, logLevel: "error", define: { "process.env.NODE_ENV": JSON.stringify("production") }, build: {
      write: false, copyPublicDir: false,
      lib: { entry: resolve("tests/product/fixtures/review-page.tsx"), formats: ["es"] },
    },
  });
  const result = Array.isArray(output) ? output[0] : output;
  if (!("output" in result)) throw new Error("Unexpected build watcher");
  for (const file of result.output) {
    if (file.type === "chunk" && file.isEntry) js = file.code;
    if (file.type === "asset" && file.fileName.endsWith(".css")) css = String(file.source);
  }
  expect(js && css).toBeTruthy();
});

function snapshot(): ReviewSnapshot {
  const input = "src/reader/Reading.tsx", style = "src/reader/Reading.css";
  return {
    id: "round-1", kind: "round", candidateId: "candidate-1", digest: "0123456789abcdef", targetRoot: "/demo",
    state: "verified", title: "游记阅读页改版", planVersion: 2, revision: 7, manifestHash: "manifest-a",
    canApply: true, canFeedback: true, feedback: [], applyHistory: null, conflicts: [],
    reviewVerdict: "approved",
    acceptance: [{ id: "A1", assertion: "[独立审查] 按日期分组" },
      { id: "A2", assertion: JSON.stringify({ argv: ["npm", "test"] }) }],
    checks: [{ id: "A2", argv: ["npm", "test"], cwd: ".", exitCode: 0, completedAt: "2026-12-18T07:00:00.000Z" }],
    files: [
      { path: input, status: "modified", binary: false, truncated: false,
        diff: ["--- a/" + input, "+++ b/" + input, "@@ -10,3 +10,4 @@", " function render(posts) {",
          "-  return posts.map(renderPost)", "+  const days = groupByDay(posts)", "+  return days.map(renderDay)", " }"].join("\n") },
      { path: style, status: "modified", binary: false, truncated: false,
        diff: ["--- a/" + style, "+++ b/" + style, "@@ -24,3 +24,3 @@", " @media (max-width: 640px) {",
          "-  .note { order: 0 }", "+  .note { order: 2 }", " }"].join("\n") },
    ],
  };
}

async function open(page: Page, data: ReviewSnapshot, params = "") {
  page.on("pageerror", error => { throw error; });
  await page.route("http://localhost/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html",
      body: '<!doctype html><html lang="zh-CN"><body><div style="height:100dvh" id="root"></div></body></html>' });
    if (url.pathname === "/api/reviews/" + data.kind + "/" + data.id) return route.fulfill({ json: data });
    return route.abort();
  });
  await page.goto("http://localhost/" + params);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ type: "module", content: js });
  await expect(page.getByRole("heading", { name: data.title })).toBeVisible();
}

test("review focus keeps file marks local and explicit across files, return and reload, isolated by version", async ({ page }) => {
  const data = snapshot();
  data.files.push({ ...data.files[1], path: "src/latest/Reading.css" });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const writes: string[] = [];
  page.on("request", request => { if (request.method() !== "GET") writes.push(request.url()); });
  await open(page, data);
  await expect(page.getByText(data.digest)).toBeHidden();
  await expect(page.getByText(data.targetRoot)).toBeHidden();
  await page.getByText("项目与版本详情").click();
  await expect(page.getByText(data.digest)).toBeVisible();
  await expect(page.getByText(data.targetRoot)).toBeVisible();
  await button("专注审查").click();
  const picker = page.getByLabel("选择审查文件");
  await picker.selectOption(data.files[1].path);
  await expect(picker).toBeFocused();
  await expect(page.getByText("我已看 0 / 3")).toBeVisible();
  await button("标为已看").click();
  await expect(page.getByText("我已看 1 / 3")).toBeVisible();
  await button("下一未看 →").click();
  await expect(picker).toHaveValue(data.files[2].path);
  await expect(page.getByRole("region", { name: "文件差异" })).toBeFocused();
  await button("下一未看 →").click();
  await expect(picker).toHaveValue(data.files[0].path);
  await button("下一未看 →").click();
  await expect(picker).toHaveValue(data.files[2].path);
  await button("← 返回").click();
  await button("重新进入").click();
  await expect(button(data.files[2].path)).toHaveAttribute("aria-current", "true");
  await expect(button(data.files[1].path + " · 已看")).toBeVisible();
  await button("刷新审查").click();
  await expect(page.getByText("我已看 1 / 3")).toBeVisible();
  await page.reload();
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ type: "module", content: js });
  await expect(button(data.files[2].path)).toHaveAttribute("aria-current", "true");
  await expect(button(data.files[1].path + " · 已看")).toBeVisible();
  await button("标为已看").click();
  await button("下一未看 →").click();
  await button("标为已看").click();
  await expect(button("下一未看 →")).toBeDisabled();
  await button("已看").click();
  await expect(page.getByText("我已看 2 / 3")).toBeVisible();
  data.digest = "different-version";
  await button("刷新审查").click();
  await expect(page.getByText("我已看 0 / 3")).toBeVisible();
  await expect(button("采纳改动")).toBeEnabled();
  expect(writes).toEqual([]);
});

test("focus mode keeps the action bar visible, supports row and keyboard comments, and dismisses one layer at a time", async ({ page }) => {
  const data = snapshot();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await open(page, data);
  await button("专注审查").click();
  await button("验收记录").click();
  await expect(page.getByText("独立审查通过")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button("验收记录")).toBeFocused();
  await button("采纳改动").click();
  await expect(page.getByRole("dialog")).toContainText(data.targetRoot);
  for (const file of data.files) await expect(page.getByRole("dialog")).toContainText(file.path);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(button("退出专注")).toBeVisible();
  await button("添加批注").click();
  await expect(button("批注原文件第 10 行")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button("添加批注")).toBeFocused();
  await button("添加批注").click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("行批注")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button("批注新文件第 10 行")).toBeFocused();
  await expect(button("退出专注")).toBeVisible();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => document.documentElement.dataset.theme = "dark");
  await button("添加批注").click();
  await page.getByText("const days = groupByDay", { exact: false }).click();
  await page.getByLabel("行批注").fill("只核对日期分组。");
  await expect(page.getByLabel("批注结束行")).toHaveValue("11");
  await expect(button("完成批注")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(button("批注新文件第 11 行")).toBeFocused();
  await expect(button("采纳改动")).toBeDisabled();
  await expect(button("提交返修 · 1")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath("review-focus-dark-mobile.png") });
  for (const width of [320, 375, 510, 710, 970, 1360]) {
    await page.setViewportSize({ width, height: 640 });
    const dimensions = await page.locator(".rv-page").evaluate(page => {
      const area = page.querySelector(".rv-scroll")!.getBoundingClientRect();
      const foot = page.querySelector(".rv-foot")!.getBoundingClientRect();
      return { ratio: area.width / innerWidth, overlaps: area.bottom > foot.top,
        overflow: page.scrollWidth - page.clientWidth, height: foot.bottom };
    });
    expect(dimensions.ratio).toBeGreaterThan(0.7);
    expect(dimensions.overlaps).toBe(false);
    expect(dimensions.height).toBeLessThanOrEqual(640);
    expect(dimensions.overflow).toBeLessThanOrEqual(1);
  }
  await page.keyboard.press("Escape");
  await expect(button("专注审查")).toBeFocused();
  await expect(button("提交返修 · 1")).toBeVisible();
});

test("Atelier groups line feedback from two files, links evidence and preserves drafts by candidate", async ({ page }) => {
  const data = snapshot();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await open(page, data);
  await expect(page.getByText("独立审查通过")).toBeVisible();
  await page.getByText("npm test").click();
  await expect(page.getByText("退出码")).toBeVisible();
  await button("批注新文件第 11 行").click();
  await page.getByLabel("批注结束行").selectOption("12");
  await page.getByLabel("行批注").fill("请覆盖跨时区日期。");
  await page.getByLabel("关联验收条件").selectOption("A1");
  await button("完成批注").click();
  await button(data.files[1].path).click();
  await button("批注原文件第 25 行").click();
  await page.getByLabel("行批注").fill("平板也使用单栏。");
  await button("← 返回").click();
  await button("重新进入").click();
  await expect(page.getByText("平板也使用单栏。")).toBeVisible();
  await expect(button("采纳改动")).toBeDisabled();
  let calls = 0;
  await page.route("**/review*/round/round-1/feedback", async route => {
    calls++;
    const payload = route.request().postDataJSON();
    expect(payload).toMatchObject({ viewerRoleId: "owner", digest: data.digest, workspaceBinding: { root: "/demo" },
      comments: [
        { side: "new", line: 11, endLine: 12, path: data.files[0].path, text: "请覆盖跨时区日期。", acceptanceId: "A1" },
        { side: "old", line: 25, path: data.files[1].path, text: "平板也使用单栏。" },
      ] });
    await route.fulfill({ json: { ...payload, draft: { title: "新的返修方案" } } });
  });
  await button("提交返修 · 2").click();
  await expect(page).toHaveTitle("新的返修方案");
  expect(calls).toBe(1);
  await expect(button("提交返修 · 2")).toHaveCount(0);
  data.supersededByPlanId = "new-plan";
  data.canApply = false;
  data.canFeedback = false;
  await button("刷新审查").click();
  await expect(page.getByText("已转入返修")).toBeVisible();
  await expect(button("采纳改动")).toHaveCount(0);
  await expect(button("打开返修草稿")).toHaveCount(0);
});

test("Atelier never carries unsent comments to another version of the same candidate", async ({ page }) => {
  const data = snapshot();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await open(page, data);
  await button("批注新文件第 12 行").click();
  await page.getByLabel("行批注").fill("只给当前版本的意见");
  await button("完成批注").click();
  await expect(button("提交返修 · 1")).toBeVisible();
  const first = data.digest;
  data.digest = "updated-version";
  await button("刷新审查").click();
  await expect(button("提交返修 · 1")).toHaveCount(0);
  await expect(page.getByText("只给当前版本的意见")).toHaveCount(0);
  data.digest = first;
  await button("刷新审查").click();
  await expect(page.getByText("只给当前版本的意见")).toBeVisible();
});

test("a revision keeps previous feedback read-only, links by path and never claims an old line is current", async ({ page }) => {
  const data = snapshot();
  data.followUp = {
    kind: "round", id: "previous", requestId: "original-request", candidateId: "previous-candidate",
    digest: "fedcba9876543210", createdAt: "2026-12-18T06:00:00.000Z",
    comments: [
      { path: data.files[1].path, side: "old", line: 288, endLine: 291, text: "平板也使用单栏。",
        acceptanceId: "A1", assertion: "[独立审查] 兼容平板" },
      { path: "src/old.ts", side: "new", line: 12, text: "检查缺失文件。" },
    ],
  };
  await open(page, data);
  const prior = page.getByRole("region", { name: "上轮批注" });
  await expect(prior).toContainText("上轮原文件第 288–291 行");
  await expect(prior).toContainText("上轮验收 · A1 · 兼容平板");
  await expect(prior).not.toContainText("按日期分组");
  await expect(prior).not.toContainText("已修复");
  await expect(prior).toContainText("本轮差异未包含此文件");
  await expect(prior.getByRole("button")).toHaveCount(1);
  await prior.locator("summary").click();
  await expect(prior.getByText("previous-candidate")).toBeVisible();
  await expect(prior.getByText("original-request")).toBeVisible();
  await prior.getByRole("button").click();
  await expect(page.getByRole("region", { name: "文件差异" })).toBeFocused();
  await expect(page.locator(".rv-file-head")).toContainText(data.files[1].path);
  await expect(page.getByLabel("行批注")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "采纳改动" })).toBeEnabled();
  await page.getByRole("button", { name: "采纳改动" }).click();
  await expect(page.getByRole("dialog")).toContainText("上轮的 2 条批注需自行复核");
  await page.getByRole("button", { name: "取消" }).click();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => document.documentElement.dataset.theme = "dark");
  await page.getByLabel("选择审查文件").selectOption(data.files[0].path);
  await page.getByRole("button", { name: "验收与批注 · 2" }).click();
  await prior.getByRole("button").click();
  await expect(page.getByText("平板也使用单栏。", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByLabel("选择审查文件")).toHaveValue(data.files[1].path);
  await expect(page.getByRole("region", { name: "文件差异" })).toBeInViewport();
  await page.getByRole("button", { name: "批注新文件第 25 行" }).click();
  await page.getByLabel("行批注").fill("新文件的第 25 行建议");
  await expect(page.getByRole("button", { name: "完成批注" })).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 560, height: 320 });
  const bottom = await page.locator(".rv-scroll").evaluate(el => el.getBoundingClientRect().bottom);
  const footer = await page.locator(".rv-foot").evaluate(el => el.getBoundingClientRect().top);
  expect(bottom).toBeLessThanOrEqual(footer);
  await page.getByRole("button", { name: "完成批注" }).click();
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(page.getByRole("button", { name: "提交返修 · 1" })).toBeVisible();
  await expect(page.locator(".rv-annotation")).toHaveCount(1);
  await page.getByRole("button", { name: "验收与批注 · 2" }).click();
  await expect(prior).toContainText("平板也使用单栏。");
  await expect(prior).not.toContainText("新文件的第 25 行建议");
  const overflow = await page.locator(".rv-page,.rv-grid,.rv-evidence").evaluateAll(nodes =>
    nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
  expect(overflow).toEqual([]);
});

test("Atelier adoption asks for confirmation and surfaces stale versions and baseline conflicts", async ({ page }) => {
  const data = snapshot();
  await open(page, data);
  await expect(page.getByRole("button", { name: "放弃本次修改" })).toHaveCount(0);
  let count = 0;
  await page.route("**/api/development/rounds/round-1/apply", async route => {
    count++;
    expect(route.request().postDataJSON()).toMatchObject({
      reviewDigest: data.digest, expectedRevision: 7, manifestHash: "manifest-a", confirmed: true, closeAfterApply: true,
    });
    data.conflicts = ["src/reader/Reading.tsx"];
    data.canApply = false;
    data.canFeedback = false;
    await route.fulfill({ status: 409, json: { error: "候选版本已变化" } });
  });
  const apply = page.getByRole("button", { name: "采纳改动" });
  await apply.click();
  await expect(page.getByRole("dialog")).toContainText("/demo");
  await page.getByRole("button", { name: "取消" }).click();
  expect(count).toBe(0);
  await apply.click();
  await page.getByRole("button", { name: "确认采纳" }).click();
  await expect(page.getByText("候选版本已变化")).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "检测到冲突" })).toContainText("Reading.tsx");
  await expect(apply).toHaveCount(0);
  expect(count).toBe(1);
});

test("a stale, conflicted, partially written or non-owner direct review cannot be discarded", async ({ page }) => {
  const data = snapshot();
  data.kind = "direct";
  data.state = "ready";
  await open(page, data, "?direct");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const discard = button("放弃本次修改");
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(discard).toBeInViewport({ ratio: 1 });
  await expect(button("采纳改动")).toBeInViewport({ ratio: 1 });
  let requests = 0;
  await page.route("**/api/reviews/direct/round-1/discard", async route => {
    requests++;
    expect(route.request().postDataJSON()).toMatchObject({ digest: data.digest, confirmed: true });
    data.conflicts = ["src/reader/Reading.tsx"];
    await route.fulfill({ status: 409, json: { error: "修改内容已变化，请重新审查" } });
  });
  await discard.click();
  await button("确认放弃").click();
  await expect(page.getByText("修改内容已变化，请重新审查")).toBeVisible();
  await expect(discard).toHaveCount(0);
  data.conflicts = [];
  data.applyHistory = { status: "partial", paths: [data.files[0].path] };
  await button("刷新审查").click();
  await expect(button("回退已写入的文件")).toBeVisible();
  await expect(discard).toHaveCount(0);
  data.applyHistory = null;
  for (const param of ["readOnly", "viewer=member"]) {
    await page.evaluate(query => {
      history.pushState({}, "", "/?direct&" + query);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, param);
    await expect(page.getByText("当前视角只读")).toBeVisible();
    await expect(discard).toHaveCount(0);
  }
  expect(requests).toBe(1);
});

test("Atelier fast changes stay unverified, warn about partial previews and preserve rollback scope", async ({ page }) => {
  const data = snapshot();
  Object.assign(data, { kind: "direct", state: "ready", acceptance: [], checks: [], reviewVerdict: null });
  data.files[1].binary = true; data.files[1].diff = "";
  data.files[0].truncated = true;
  await open(page, data, "?direct");
  await expect(page.getByText("快速修改 · 未经独立验收")).toBeVisible();
  await page.getByRole("button", { name: data.files[1].path }).click();
  await expect(page.getByText("二进制文件，无法预览文本差异。")).toBeVisible();
  await page.route("**/api/direct-builds/round-1/apply", async route => {
    expect(route.request().postDataJSON()).toMatchObject({ reviewDigest: data.digest, confirmed: true });
    data.state = "applied";
    data.canApply = data.canFeedback = false;
    data.applyHistory = { status: "available", paths: data.files.map(file => file.path) };
    await route.fulfill({ json: {} });
  });
  await page.getByRole("button", { name: "采纳改动" }).click();
  await expect(page.getByRole("dialog")).toContainText("预览已截断");
  await expect(page.getByRole("dialog")).toContainText("快速修改未经独立验收");
  await page.getByRole("button", { name: "确认采纳" }).click();
  await page.getByRole("button", { name: "专注审查" }).click();
  await page.getByRole("button", { name: "回退本次采纳" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "回退本次采纳" })).toBeFocused();
  await expect(page.getByRole("button", { name: "退出专注" })).toBeVisible();
  await page.getByRole("button", { name: "回退本次采纳" }).click();
  await page.route("**/api/development/direct-builds/round-1/rollback", async route => {
    expect(route.request().postDataJSON()).toMatchObject({ confirmed: true, paths: data.applyHistory!.paths });
    data.applyHistory!.status = "reverted";
    await route.fulfill({ json: {} });
  });
  await page.getByRole("button", { name: "确认回退" }).click();
  await expect(page.getByText("已回退 · 2 个文件")).toBeVisible();
});

test("Atelier review adapts to narrow screens and isolates read-only history", async ({ page }) => {
  const data = snapshot();
  data.files[0].path = "src/" + "超长文件".repeat(36) + ".ts";
  data.files[0].diff += "\n+" + "x".repeat(1000);
  await open(page, data, "?readOnly");
  await expect(page.getByRole("button", { name: "采纳改动" })).toHaveCount(0);
  await expect(page.locator(".rv-anchor")).toHaveCount(0);
  for (const width of [1366, 960, 820, 375, 320]) {
    await page.setViewportSize({ width, height: 730 });
    await page.evaluate(w => document.documentElement.dataset.theme = w <= 375 ? "dark" : "light", width);
    const overflow = await page.locator(".rv-page,.rv-grid,.rv-scroll").evaluateAll(nodes =>
      nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
    expect(overflow, "width=" + width).toEqual([]);
  }
  await page.getByRole("button", { name: "验收记录" }).click();
  await expect(page.getByText("独立审查通过")).toBeVisible();
});
