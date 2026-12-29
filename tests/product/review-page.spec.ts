import { expect, test, type Page, type Route } from "@playwright/test";
import { resolve } from "node:path";
import type { DesktopReviewProgress } from "../../apps/web/src/platform.ts";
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

async function open(page: Page, data: ReviewSnapshot, params = "", readFile?: (route: Route, path: string) => Promise<void>) {
  await mount(page, data, params, readFile);
  await expect(page.getByRole("heading", { name: data.title })).toBeVisible();
}

async function mount(page: Page, data: ReviewSnapshot, params: string, readFile?: (route: Route, path: string) => Promise<void>) {
  page.on("pageerror", error => { throw error; });
  await page.route("http://localhost/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html",
      body: '<!doctype html><html lang="zh-CN"><body><div style="height:100dvh" id="root"></div></body></html>' });
    if (url.pathname === "/api/reviews/" + data.kind + "/" + data.id) {
      const file = url.searchParams.get("file");
      if (file && readFile) {
        expect(url.searchParams.get("viewerRoleId")).toBe("owner");
        expect(url.searchParams.get("digest")).toBe(data.digest);
        return readFile(route, file);
      }
      return route.fulfill({ json: data });
    }
    if (url.pathname.startsWith("/api/conversations/")) return route.fallback();
    return route.abort();
  });
  await page.goto("http://localhost/" + params);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ type: "module", content: js });
}

function completeFile(review: ReviewSnapshot, path: string) {
  const { kind, id, digest, candidateId } = review;
  const file = review.files.find(item => item.path === path)!;
  const first = path === review.files[0].path;
  const before = first ? 9 : 23;
  const lines = Array.from({ length: before }, (_, i) => " " + path + " · context " + (i + 1));
  const header = `@@ -1,${before + 3} +1,${before + (first ? 4 : 3)} @@`;
  const diff = file.diff.replace(/@@ .* @@/, [header, ...lines].join("\n"));
  return { kind, id, digest, candidateId, file: { ...file, diff } };
}

async function openLines(page: Page, entries: string[], count: number) {
  const data = snapshot();
  data.fullFileAvailable = true;
  const file = data.files[0];
  file.diff = ["--- a/" + file.path, "+++ b/" + file.path, "@@ -1," + count + " +1," + count + " @@", ...entries].join("\n");
  await open(page, data, "", async route => {
    const { kind, id, candidateId, digest } = data;
    await route.fulfill({ json: { kind, id, candidateId, digest, file } });
  });
  await expect(page.locator(".rv-split")).toBeVisible();
}

test("inline changes preserve syntax, graphemes and literal selection across review views", async ({ page }) => {
  const oldText = 'const label = "阅读 👩🏾‍💻 · 海边笔记 / 12 篇";';
  const nextText = 'const label = "阅读 👩🏾‍🔬 · 湖边笔记 / 18 篇";';
  await openLines(page, ["-" + oldText, "+" + nextText, " // margin", "-  indent", "+    indent", " // long",
    "-" + "x".repeat(3000), "+" + "y".repeat(3000), " // tide", "-潮位平稳", "+潮位持平"], 7);
  const row = page.locator(".rv-add").first();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const parts = row.locator(".rv-inline");
  expect(await parts.allTextContents()).toEqual(["👩🏾‍🔬", "湖", "8"]);
  expect(await page.locator(".rv-delete").first().locator(".rv-inline").allTextContents()).toEqual(["👩🏾‍💻", "海", "2"]);
  await expect(row.locator(".syntax-string .rv-inline")).toHaveCount(3);
  expect(await page.locator(".rv-add").nth(1).locator(".rv-inline").textContent()).toBe("  ");
  await expect(page.locator(".rv-add").nth(2).locator(".rv-inline")).toHaveCount(0);
  await expect(page.locator(".rv-delete").last().locator(".rv-inline")).toHaveText("平稳");
  await expect(page.locator(".rv-add").last().locator(".rv-inline")).toHaveText("持平");
  expect(await row.locator("code").evaluate(el => {
    const selection = document.getSelection()!;
    selection.selectAllChildren(el);
    return selection.toString();
  })).toBe(nextText);
  await page.keyboard.press("Control+f");
  const input = page.getByLabel("差异关键词");
  await input.fill("湖边笔记");
  await expect(row.locator("mark[aria-current]")).toHaveText("湖边笔记");
  await expect(parts).toHaveCount(0);
  await input.press("Escape");
  for (const mode of ["单栏", "只看改动", "并排"]) {
    await button(mode).click();
    await expect(parts).toHaveCount(3);
    expect(await row.locator("code").textContent()).toBe(nextText);
  }
});

test("F7 moves between visible review edits without intercepting note or search input", async ({ page }) => {
  const entries = Array.from({ length: 180 }, (_, i) => i === 6 || i === 130
    ? ["-const a = " + i + ";", "+const a = " + (i + 1) + ";"] : [" line " + i]).flat();
  await openLines(page, entries, 180);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const progress = page.locator(".rv-changes span");
  const destination = page.locator(".rv-line[data-destination]");
  await page.keyboard.press("F7");
  await expect(progress).toHaveText("2 / 2");
  await expect(destination).toBeFocused();
  await expect(destination).toContainText("const a = 130;");
  await expect(destination).toBeInViewport();
  await page.keyboard.press("Shift+F7");
  await expect(destination).toContainText("const a = 6;");
  await button("批注新文件第 7 行").click();
  const note = page.getByLabel("行批注");
  await note.fill("请确认");
  await note.press("F7");
  await expect(note).toBeFocused();
  await expect(progress).toHaveText("1 / 2");
  await note.press("Control+f");
  const find = page.getByLabel("差异关键词");
  await find.press("Shift+F7");
  await expect(find).toBeFocused();
  await expect(progress).toHaveText("1 / 2");
  await find.press("Escape");
  await expect(note).toHaveValue("请确认");
  await note.press("Escape");
  await button("只看改动").click();
  await page.keyboard.press("Shift+F7");
  await expect(destination).toContainText("const a = 130;");
  await expect(destination).toBeInViewport();
  await expect(button("提交返修 · 1")).toBeVisible();
});

async function verifyReadingLine(page: Page) {
  await page.setViewportSize({ width: 1430, height: 908 });
  const entries = Array.from({ length: 240 }, (_, n) => {
    const text = "line " + n + " " + (n % 4 === 0 ? "阅读代码 ".repeat(18) : "");
    return n % 9 === 0 ? ["-" + text + "1", "+" + text + "2"] : [" " + text];
  }).flat();
  await openLines(page, entries, 240);
  const pane = page.locator(".rv-scroll");
  const first = () => pane.evaluate(el => {
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>(".rv-line")].find(row => row.getBoundingClientRect().top >= top)!;
    return row.querySelector(".rv-num[data-anchor]")!.textContent;
  });
  await pane.evaluate(el => { el.scrollTop = 1370; });
  const start = await first();
  expect(Number(start)).toBeGreaterThan(10);
  const cycle = ["单栏", "并排", "自动换行", "单栏", "自动换行", "并排"];
  for (const name of [...cycle, ...cycle]) {
    await page.getByRole("button", { name, exact: true }).click();
    await expect.poll(first, { message: name }).toEqual(start);
  }
}

for (const deviceScaleFactor of [1, 1.5]) test.describe("display " + deviceScaleFactor, () => {
  test.use({ deviceScaleFactor });
  test("review keeps the reading line when columns and wrapping change", async ({ page }) => {
    await verifyReadingLine(page);
  });
});

test("complete review loads one file, preserves notes and search across views, and locates a full-file line", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  const paths = data.files.map(file => file.path);
  const calls: string[] = [];
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await open(page, data, "", async (route, path) => {
    calls.push(path);
    await route.fulfill({ json: completeFile(data, path) });
  });
  const area = page.getByRole("region", { name: "文件差异" });
  await expect(area).toContainText("context 1");
  await expect(area.locator(".rv-split")).toBeVisible();
  expect(calls).toEqual([paths[0]]);
  await button("批注新文件第 2 行").click();
  await page.getByLabel("行批注").fill("补充说明");
  await button("完成批注").click();
  await page.keyboard.press("Control+f");
  const find = page.getByLabel("差异关键词");
  await find.fill("context 2");
  await button("单栏").click();
  await expect(area.locator(".rv-split")).toHaveCount(0);
  await expect(find).toHaveValue("context 2");
  await button("只看改动").click();
  await expect(area).not.toContainText("context 2");
  await expect(button("提交返修 · 1")).toBeVisible();
  await button("并排").click();
  await expect(find).toHaveValue("context 2");
  await expect(area.locator("mark[aria-current]")).toBeVisible();
  expect(calls).toHaveLength(1);
  await button("只看改动").click();
  await button(paths[1]).click();
  await expect(area).toContainText("order: 2");
  expect(calls).toHaveLength(1);
  await button("单栏").click();
  await expect(area).toContainText("context 23");
  await page.getByRole("region", { name: "待提交批注" }).getByRole("button").click();
  await expect(area.locator(".rv-line:focus")).toContainText("context 2");
  expect(calls).toEqual([paths[0], paths[1], paths[0]]);
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(button("并排")).toBeHidden();
  await expect(area).toContainText("context 2");
  expect(await page.locator(".rv-page,.rv-grid,.rv-meta").evaluateAll(nodes =>
    nodes.filter(n => n.scrollWidth > n.clientWidth + 1).length)).toBe(0);
});

test("loaded review files restore change and line, defer focus and respect a new keyboard target", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  data.files = Array.from({ length: 6 }, (_, i) => {
    const path = "src/section-" + i + ".ts";
    const lines = Array.from({ length: 162 }, (_, n) => n === 15 || n === 119 ? ["-old", "+new"] : [" context " + n]).flat();
    return { ...data.files[0], path, diff: ["--- a/" + path, "+++ b/" + path, "@@ -1,162 +1,162 @@", ...lines].join("\n") };
  });
  let gate = Promise.resolve(), release = () => {};
  const pause = () => { gate = new Promise<void>(done => { release = done; }); };
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const area = page.getByRole("region", { name: "文件差异" });
  await page.setViewportSize({ width: 1450, height: 840 });
  await open(page, data, "", async (route, path) => {
    const { id, kind, digest, candidateId } = data;
    await gate;
    await route.fulfill({ json: { id, kind, digest, candidateId, file: data.files.find(f => f.path === path) } });
  });
  await button("下一处改动").click();
  await button("批注新文件第 120 行").focus();
  await page.keyboard.press("ArrowDown");
  await expect(button("批注新文件第 121 行")).toBeFocused();
  const top = await area.evaluate(el => el.scrollTop);
  pause();
  await button("下一未看 →").press("Enter");
  await expect(page.locator(".rv-loading")).toBeVisible();
  release();
  await expect(area).toBeFocused();
  const filter = page.getByLabel("筛选文件路径");
  await filter.fill("section-0");
  await filter.press("Enter");
  await expect(area).toBeFocused();
  await expect(page.locator(".rv-changes span")).toHaveText("2 / 2");
  await expect.poll(() => area.evaluate(el => el.scrollTop)).toBe(top);
  await page.keyboard.press("Tab");
  await expect(button("批注新文件第 121 行")).toBeFocused();
  await page.setViewportSize({ width: 390, height: 675 });
  pause();
  await button("下一未看 →").press("Enter");
  await expect(page.locator(".rv-loading")).toBeVisible();
  await button("专注审查").focus();
  release();
  await expect(area).toBeVisible();
  await expect(button("专注审查")).toBeFocused();
  await button("下一未看 →").press("Enter");
  await expect(area).toBeFocused();
});

test("review checkpoints the visible file before a scroll event and keeps its position across previews", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  const { kind, id, digest, candidateId } = data;
  const file = data.files[0];
  const key = file.path + "\0full";
  const scope = { kind, id, digest, candidateId, workspaceRoot: data.targetRoot, projectId: "demo", viewer: "owner" };
  const saved = () => page.evaluate(async scope => (await window.desktopAPI!.reviewProgress!(scope)).progress?.positions, scope);
  await page.addInitScript(() => {
    let saved: DesktopReviewProgress | undefined;
    Object.defineProperty(window, "desktopAPI", { value: {
      reviewProgress({ progress }: { progress?: DesktopReviewProgress }) {
        if (progress) saved = progress;
        return Promise.resolve({ ok: true, progress: saved });
      },
    } });
    // Chromium can dispatch scroll after the desktop has already requested its exit checkpoint.
    document.addEventListener("scroll", event => {
      if (event.target instanceof Element && event.target.matches(".rv-scroll")) event.stopImmediatePropagation();
    }, true);
  });
  const lines = Array.from({ length: 150 }, (_, i) => i === 3 ? ["-old", "+new"] : [" context " + i]).flat();
  const diff = ["--- a/" + file.path, "+++ b/" + file.path, "@@ -1,150 +1,150 @@", ...lines].join("\n");
  await open(page, data, "", async route => {
    await route.fulfill({ json: { kind, id, digest, candidateId, file: { ...file, diff } } });
  });
  const area = page.locator(".rv-scroll");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect(area).toContainText("context 149");
  await expect.poll(saved).toBeDefined(); // Initial autosave has finished, no dirty draft.
  const top = await area.evaluate(el => {
    el.scrollTop = 1300;
    window.dispatchEvent(new Event("beforeunload"));
    return el.scrollTop;
  });
  expect(top).toBeGreaterThan(0);
  await expect.poll(saved).toContainEqual([key, top]);
  const next = await area.evaluate(el => { el.scrollTop = 850; return el.scrollTop; });
  await button("只看改动").click();
  await expect(area).not.toContainText("context 149");
  await button("标为已看").click();
  await expect.poll(saved).toContainEqual([key, next]);
  await button("并排").click();
  await expect.poll(() => area.evaluate(el => el.scrollTop)).toBe(next);
  const refreshed = page.waitForResponse(r => r.url().includes("file="));
  await button("刷新审查").press("Enter");
  await refreshed;
  await expect(area).toContainText("context 149");
  await expect(button("刷新审查")).toBeFocused();
  await expect.poll(() => area.evaluate(el => el.scrollTop)).toBe(next);
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/api/reviews/**", async route => { await waiting; await route.fallback(); }, { times: 1 });
  await button("刷新审查").press("Enter");
  await expect(button("刷新审查")).toBeDisabled();
  await button("专注审查").focus();
  resume();
  await expect(button("刷新审查")).toBeEnabled();
  await expect(button("专注审查")).toBeFocused();
  await expect.poll(() => area.evaluate(el => el.scrollTop)).toBe(next);
});

test("complete review defers Ctrl+F until the full file is mounted in a narrow window", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  await page.setViewportSize({ width: 375, height: 740 });
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  await open(page, data, "", async (route, path) => {
    await waiting;
    await route.fulfill({ json: completeFile(data, path) });
  });
  await expect(page.getByText("正在读取完整文件…")).toBeVisible();
  await expect(page.locator(".rv-lines")).toHaveCount(0);
  await page.keyboard.press("Control+f");
  resume();
  await expect(page.getByLabel("差异关键词")).toBeFocused();
  await expect(page.getByRole("button", { name: "单栏" })).toHaveAttribute("aria-pressed", "true");
  await page.getByLabel("差异关键词").fill("context 8");
  await expect(page.locator("mark[aria-current]")).toBeVisible();
  await expect(page.locator(".rv-split")).toHaveCount(0);
});

test("complete review ignores late reads and blocks decisions on a mismatched version until refresh", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  let calls = 0;
  let mismatch = true;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await open(page, data, "", async (route, path) => {
    const result = completeFile(data, path);
    if (++calls === 1) await waiting;
    else if (mismatch) result.digest = "stale";
    await route.fulfill({ json: result });
  });
  await expect.poll(() => calls).toBe(1);
  await expect(page.getByText("正在读取完整文件…")).toBeVisible();
  await expect(button("采纳改动")).toBeDisabled();
  await button(data.files[1].path).click();
  await expect(page.getByRole("alert")).toContainText("审查版本不一致");
  resume();
  await expect(page.locator(".rv-scroll")).not.toContainText("context");
  await expect(button("采纳改动")).toHaveCount(0);
  await button(data.files[0].path).click();
  await expect(button("采纳改动")).toHaveCount(0);
  mismatch = false;
  await button("刷新审查").click();
  await expect(page.locator(".rv-scroll")).toContainText("context 1");
  await expect(button("采纳改动")).toBeEnabled();
});

test("a known baseline conflict takes precedence over a stale file without losing write history", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  const file = data.files[0];
  const reason = "项目中的原文件已变化，无法核对原始差异。";
  file.unavailableReason = reason;
  file.diff = "";
  data.conflicts = [file.path];
  const status = page.locator(".rv-status");
  const alert = page.getByRole("alert");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await open(page, data, "", async (route, path) => {
    await route.fulfill({ json: { ...completeFile(data, path), digest: "stale" } });
  });
  await expect(page.locator(".rv-scroll")).toContainText(reason);
  await expect(status).toHaveText("存在冲突");
  await expect(alert).toHaveCount(1);
  await expect(alert.getByRole("listitem")).toHaveText(file.path);
  await expect(alert).not.toContainText("刷新审查");
  await expect(button("标为已看")).toBeDisabled();
  await expect(button("采纳改动")).toHaveCount(0);
  await expect(button("添加批注")).toHaveCount(0);
  for (const [phase, label] of [["partial", "部分文件已写入"], ["available", "已采纳"], ["reverted", "已回退"]] as const) {
    data.applyHistory = { status: phase, paths: [file.path] };
    await button("刷新审查").click();
    await expect(status).toHaveText(label);
    await expect(page.locator(".rv-scroll")).toContainText(reason);
    await expect(status).toHaveText(label);
    await expect(alert).toHaveCount(1);
  }
  data.applyHistory = null;
  data.conflicts = [];
  await button("刷新审查").click();
  await expect(status).toHaveText("待刷新");
  await expect(alert).toContainText("审查版本不一致");
  await expect(button("采纳改动")).toHaveCount(0);
});

test("an unreadable conflict only blocks new marks on its own file", async ({ page }) => {
  const data = snapshot();
  const [changed, unaffected] = data.files;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const progress = page.locator(".rv-progress");
  await page.setViewportSize({ width: 1300, height: 780 });
  await open(page, data);
  await button("标为已看").press("Enter");
  await expect(progress).toHaveText("我已看 1 / 2");
  changed.diff = "";
  changed.unavailableReason = "项目中的原文件已变化，无法核对原始差异。";
  data.conflicts = [changed.path];
  await button("刷新审查").click();
  await expect(page.locator(".rv-status")).toHaveText("存在冲突");
  await button("已看").press("Space");
  await expect(button("标为已看")).toBeDisabled();
  await expect(progress).toHaveText("我已看 0 / 2");
  await button("下一未看 →").press("Enter");
  await expect(button(unaffected.path)).toHaveAttribute("aria-current", "true");
  await button("标为已看").press("Enter");
  await expect(progress).toHaveText("我已看 1 / 2");
  await page.getByRole("navigation", { name: "变更文件" }).getByRole("button", { name: changed.path }).click();
  await expect(button("标为已看")).toBeDisabled();
  await expect(progress).toHaveText("我已看 1 / 2");
});

test("complete review keeps the preview for oversized files and retries failed reads", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  let attempts = 0;
  await open(page, data, "", async (route, path) => {
    if (++attempts === 1) return route.abort();
    const result = completeFile(data, path);
    if (path === data.files[1].path) {
      result.file.truncated = true;
      result.file.unavailableReason = "too large";
    }
    await route.fulfill({ json: result });
  });
  await expect(page.getByText(/完整文件加载失败/)).toBeVisible();
  await expect(page.locator(".rv-scroll")).toContainText("groupByDay");
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.locator(".rv-scroll")).toContainText("context 1");
  await page.getByRole("button", { name: data.files[1].path }).click();
  await expect(page.getByText(/文件过大/)).toBeVisible();
  await expect(page.locator(".rv-scroll")).toContainText("order: 2");
  await expect(page.locator(".rv-scroll")).not.toContainText("context");
});

test("parallel review preserves code space and jumps to this version's pending annotations", async ({ page }) => {
  const data = snapshot();
  await open(page, data);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const diff = page.getByRole("region", { name: "文件差异" });
  const initial = await diff.evaluate(node => node.clientWidth);
  expect(initial).toBeGreaterThan(page.viewportSize()!.width * 0.65);
  await button("批注新文件第 11 行").click();
  await page.getByLabel("行批注").fill("检查分组");
  await button("完成批注").click();
  await button("收起审阅栏").click();
  await expect(page.getByLabel("验收详情")).toBeHidden();
  expect(await diff.evaluate(node => node.clientWidth)).toBeGreaterThan(initial);
  await button(data.files[1].path).click();
  await button("展开审阅栏").click();
  await page.getByRole("region", { name: "待提交批注" }).getByRole("button").click();
  await expect(page.locator(".rv-line:focus")).toContainText("groupByDay");
  await expect(button("提交返修 · 1")).toBeVisible();
  await expect(button("采纳改动")).toBeDisabled();
  await page.screenshot({ path: test.info().outputPath("review-parallel.png") });
});

test("review puts verdict and checks before linked conversation and expands long Markdown safely", async ({ page }) => {
  const data = snapshot();
  const body = "**目标**\n\n" + "展示未读数字。".repeat(45) + "\n\n<script>alert('unsafe')</script>";
  const context = {
    id: "default", roles: [{ id: "r", name: "明鉴" }],
    messages: [
      { id: "p", author: "明鉴", roleId: "r", body },
      { id: "r", author: "明鉴", roleId: "r", body: "REVIEW APPROVED", source: { sessionId: "review" } },
    ],
    rounds: [{ id: data.id, candidateId: data.candidateId, projectId: "demo", planId: "p", planVersion: 2,
      reviewSessionId: "review", reviewResultMessageId: "r" }],
    plans: [{ projectId: "demo", planId: "p", version: 2, reviewResultMessageId: "p" }],
  };
  await open(page, data, "?conversation=" + encodeURIComponent(JSON.stringify(context)));
  const chat = page.getByRole("region", { name: "相关对话" });
  await expect(chat).toContainText("这次修改已通过审核。");
  await expect(chat).not.toContainText("展示未读数字");
  expect(await chat.evaluate(el => {
    const check = el.parentElement?.querySelector(".rv-check");
    return !!check && Boolean(check.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  await chat.locator("summary", { hasText: "方案审核" }).press("Enter");
  await expect(chat.locator(".message-rich-text strong")).toHaveText("目标");
  await expect(chat.locator("script")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(chat).not.toContainText("展示未读数字");
});

test("direct review outside the active chat resolves the snapshot source without a local build card", async ({ page }) => {
  const data = snapshot();
  data.kind = "direct";
  data.conversationId = "other";
  data.sourceMessageId = "original";
  const context = { id: "active", messages: [], directBuilds: [] };
  await page.route("**/api/conversations/other/messages?around=original&limit=1", route => route.fulfill({ json: {
    conversationId: "other",
    workspaceBinding: { root: "/demo", instanceId: "fixture", projectId: "demo", epoch: 1, workspaceMode: "read-write" },
    messages: [{ id: "original", body: "按天分组显示游记", author: "user", conversationId: "other" }],
  } }));
  await open(page, data, "?direct&conversation=" + encodeURIComponent(JSON.stringify(context)));
  await expect(page.getByRole("region", { name: "相关对话" })).toContainText("按天分组显示游记");
});

test("review reads only linked messages and rejects stale workspaces, chats and owner responses", async ({ page }) => {
  const data = snapshot();
  data.kind = "direct";
  const params = (chat: string) => "?direct&conversation=" + encodeURIComponent(JSON.stringify({
    id: "active", messages: [], directBuilds: [{ id: data.id, projectId: "demo", candidateId: data.candidateId,
      conversationId: chat, messageId: "request", summaryMessageId: "answer" }],
  }));
  const binding = { root: "/demo", instanceId: "fixture", projectId: "demo", epoch: 1, workspaceMode: "read-write" };
  const reads: string[] = [];
  let resume!: () => void;
  const deferred = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/api/conversations/**", async route => {
    const url = new URL(route.request().url());
    const conversationId = url.pathname.split("/")[3], id = url.searchParams.get("around");
    expect(url.searchParams.get("limit")).toBe("1");
    reads.push(conversationId + "/" + id);
    if (conversationId === "first" && id === "answer") await deferred;
    const stale = conversationId === "second";
    await route.fulfill({ json: {
      conversationId, workspaceBinding: stale && id === "answer" ? { ...binding, epoch: 2 } : binding,
      messages: [{ id, body: conversationId + "/" + id, author: "user",
        conversationId: stale && id === "request" ? "unrelated" : conversationId }],
    } }).catch(() => {});
  });
  await open(page, data, params("first"));
  const chat = page.getByRole("region", { name: "相关对话" });
  await expect(chat).toContainText("first/request");
  const navigate = (params: string) => page.evaluate(query => {
    history.pushState({}, "", "/" + query);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, params);
  const stale = Promise.all(["request", "answer"].map(id =>
    page.waitForResponse(response => response.url().includes("/second/messages?around=" + id))));
  await navigate(params("second"));
  await expect(chat).toHaveCount(0);
  await stale;
  resume();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(chat).toHaveCount(0);
  await navigate(params("third") + "&viewer=member");
  await expect(page.getByText("当前视角只读")).toBeVisible();
  await expect(chat).toHaveCount(0);
  expect(reads.sort()).toEqual(["first/answer", "first/request", "second/answer", "second/request"]);
});

test("review finds literal matches in displayed code only, without changing comments, marks or shortcuts", async ({ page }) => {
  const data = snapshot();
  const literal = "湖.[x]+$";
  const row = "İ " + literal + " " + literal;
  data.files[0].diff += "\n+" + row + "\n" + "+more\n".repeat(80) + "-" + literal + "\n... (diff truncated)";
  data.files[0].truncated = true;
  await open(page, data);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("差异关键词");
  const current = page.locator(".rv-line mark[aria-current]");
  const find = page.getByRole("search", { name: "查找当前文件已显示的差异" });
  const note = page.getByLabel("行批注");
  const codes = page.locator(".rv-line code");
  const original = await codes.allTextContents();
  await expect(page.getByLabel("筛选文件路径")).toHaveCount(0);
  await button("专注审查").click();
  await button("批注新文件第 11 行").click();
  await note.fill("批注 " + literal);
  await note.press("Control+f");
  await expect(input).toBeFocused();
  for (const value of ["@@", "批注", "Reading.tsx", "diff truncated"]) {
    await input.fill(value);
    await expect(find).toContainText("未找到");
    await expect(button("下一处匹配")).toBeDisabled();
  }
  await input.fill(literal);
  await expect(find).toContainText("1 / 3");
  await expect(current).toHaveText(literal);
  await expect(page.locator(".rv-line mark")).toHaveCount(3);
  expect(await codes.allTextContents()).toEqual(original);
  expect(await current.evaluate(mark => {
    const selection = document.getSelection()!;
    selection.selectAllChildren(mark.closest("code")!);
    return selection.toString();
  })).toBe(row);
  for (const key of ["Escape", "Enter"]) await input.dispatchEvent("keydown", { key, isComposing: true });
  await expect(find).toContainText("1 / 3");
  await input.press("Enter");
  await expect(find).toContainText("2 / 3");
  await button("下一处匹配").click();
  await expect(find).toContainText("3 / 3");
  await expect(current).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".rv-delete mark[aria-current]")).toHaveCount(1);
  await button("下一处匹配").click();
  await expect(find).toContainText("1 / 3");
  await input.press("Shift+Enter");
  await expect(find).toContainText("3 / 3");
  await input.press("Escape");
  await expect(find).toHaveCount(0);
  await expect(note).toBeFocused();
  await expect(note).toHaveValue("批注 " + literal);
  await note.press("Escape");
  await expect(button("退出专注")).toBeVisible();
  await expect(button("采纳改动")).toBeDisabled();
  await button("标为已看").click();
  await page.keyboard.press("Meta+f");
  await expect(input).toBeFocused();
  await input.fill("POSTS");
  await expect(find).toContainText("1 / 3");
  await button("下一未看 →").click();
  await expect(find).toHaveCount(0);
  await expect(page.getByText("我已看 1 / 2")).toBeVisible();
  await expect(button("提交返修 · 1")).toBeVisible();
  await button("查找差异").click();
  await expect(input).toHaveValue("");
  await input.press("Escape");
  await expect(button("查找差异")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button("专注审查")).toBeFocused();
});

test("review search preserves text selection and bounds dense matches, handles long input, modal and narrow code", async ({ page }) => {
  const data = snapshot();
  data.files[0].diff += "\n+" + "x".repeat(1500) + " lakeView";
  data.files[1].binary = true;
  data.files[1].diff = "";
  await open(page, data);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const input = page.getByLabel("差异关键词");
  const find = page.getByRole("search", { name: "查找当前文件已显示的差异" });
  const code = page.locator(".rv-line code").last();
  const active = page.locator(".rv-line mark[aria-current]");
  await button("自动换行").click();
  await code.evaluate(code => {
    document.getSelection()!.setBaseAndExtent(code.firstChild!, 1501, code.firstChild!, 1509);
  });
  await page.keyboard.press("Control+f");
  await expect(input).toHaveValue("lakeView");
  await expect(active).toBeInViewport({ ratio: 1 });
  await input.fill("x".repeat(257));
  await expect(find).toContainText("最多 256 字");
  await expect(button("上一处匹配")).toBeDisabled();
  await input.fill("🌱".repeat(256));
  await expect(find).toContainText("未找到");
  await input.fill("x");
  await expect(find).toContainText("1 / 1500");
  await expect(page.locator("mark")).toHaveCount(1);
  await input.press("Shift+Enter");
  await expect(find).toContainText("1500 / 1500");
  await expect(active).toBeInViewport({ ratio: 1 });
  await button("自动换行").click();
  await expect(active).toBeInViewport();
  await button("采纳改动").click();
  await page.keyboard.press("Control+f");
  await expect(page.getByRole("dialog").getByRole("button", { name: "取消" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(find).toBeVisible();
  for (const width of [320, 490, 532, 704, 890, 1050, 1260]) {
    await page.setViewportSize({ width, height: 680 });
    const overflow = await page.locator(".rv-page,.rv-grid,.rv-file-head,.rv-find,.rv-scroll").evaluateAll(nodes =>
      nodes.filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.className));
    expect(overflow, "width=" + width).toEqual([]);
    await expect(button("采纳改动")).toBeInViewport({ ratio: 1 });
  }
  await button(data.files[1].path).click();
  await expect(button("查找差异")).toHaveCount(0);
  await page.keyboard.press("Control+f");
  await expect(find).toHaveCount(0);
});

test("review file filter keeps evidence and comments scoped on desktop, narrow and focused layouts", async ({ page }) => {
  const data = snapshot();
  for (let i = 1; i <= 14; i++) data.files.push({ ...data.files[0], path: "app/游记/湖边" + i + ".tsx" });
  await open(page, data);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const filter = page.getByRole("searchbox", { name: "筛选文件路径" });
  const path = data.files.at(-1)!.path;
  await button("标为已看").click();
  await filter.fill("lake");
  await expect(page.getByText("没有匹配的文件")).toBeVisible();
  await filter.press("Escape");
  await expect(filter).toHaveValue("");
  await filter.fill("APP\\游记\\湖边14");
  await expect(page.getByRole("navigation").getByRole("button")).toHaveCount(1);
  await filter.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await expect(filter).toBeFocused();
  await filter.press("ArrowDown");
  await expect(button(path)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(button(path)).toHaveAttribute("aria-current", "true");
  await expect(button(path)).toBeInViewport();
  await expect(filter).toHaveValue("");
  await filter.fill("reader/");
  await filter.press("Enter");
  await expect(page.getByRole("region", { name: "文件差异" })).toBeFocused();
  await expect(button(data.files[0].path + " · 已看")).toHaveAttribute("aria-current", "true");
  await button("批注新文件第 11 行").click();
  await page.getByLabel("行批注").fill("增加分组的用例");
  await button("完成批注").click();
  await button("查找差异").click();
  await page.getByLabel("差异关键词").fill("posts");
  await page.screenshot({ path: test.info().outputPath("review-find.png") });
  await button("专注审查").click();
  await button("选择审查文件").click();
  await expect(filter).toBeFocused();
  await filter.fill("湖边");
  await filter.press("Escape");
  await expect(filter).toBeFocused();
  await expect(filter).toHaveValue("");
  await filter.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(button("选择审查文件")).toBeFocused();
  await expect(button("退出专注")).toBeVisible();
  await expect(page.getByLabel("差异关键词")).toHaveValue("posts");
  await button("退出专注").click();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => document.documentElement.dataset.theme = "dark");
  await page.screenshot({ path: test.info().outputPath("review-find-mobile.png") });
  await button("选择审查文件").click();
  await filter.fill("14.tsx");
  await expect(button(path)).toBeVisible();
  await expect(button(path)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath("review-files-mobile.png") });
  await filter.press("Enter");
  await expect(button("选择审查文件")).toBeFocused();
  await expect(button("选择审查文件")).toContainText(path);
  await expect(page.getByLabel("差异关键词")).toHaveCount(0);
  await expect(button("提交返修 · 1")).toBeInViewport();
  await button("选择审查文件").click();
  await button(data.files[0].path + " · 1 条批注 · 已看").click();
  await expect(page.getByText("增加分组的用例")).toBeVisible();
  await expect(page.getByText("我已看 1 / 16")).toBeVisible();
});

test("narrow review folds evidence without losing risks, keyboard focus, search, position or notes", async ({ page }) => {
  const data = snapshot();
  data.files[0].diff += "\n" + "+  renderPost(item)\n".repeat(56) + "+  renderEmpty()";
  data.files[0].truncated = true;
  await page.setViewportSize({ width: 824, height: 724 });
  await open(page, data);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const diff = page.getByRole("region", { name: "文件差异" });
  const evidence = page.getByLabel("验收详情");
  const current = page.locator("mark[aria-current]");
  await expect(evidence).toBeHidden();
  await expect(button("验收记录")).toBeVisible();
  await expect(page.getByLabel("选择审查文件")).toContainText("预览已截断");
  expect(await diff.evaluate(node => node.clientWidth / innerWidth)).toBeGreaterThan(0.94);
  await page.keyboard.press("Control+f");
  await page.getByLabel("差异关键词").fill("renderEmpty");
  await expect(current).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath("review-824.png") });
  await button("验收记录").click();
  await expect(evidence).toBeVisible();
  await expect(diff).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(button("验收记录")).toBeFocused();
  await expect(current).toBeInViewport();
  await button("添加批注").click();
  await page.keyboard.press("Escape");
  await expect(button("添加批注")).toBeFocused();
  await expect(current).toBeInViewport();
  await button("添加批注").click();
  await current.click();
  await page.getByLabel("行批注").fill("别忘记空状态");
  await button("完成批注").click();
  await button("验收记录").click();
  await expect(button("采纳改动")).toBeDisabled();
  await button("文件差异").click();
  await expect(page.getByText("别忘记空状态")).toBeVisible();
  await expect(button("提交返修 · 1")).toBeInViewport();
  await page.setViewportSize({ width: 1120, height: 720 });
  await expect(evidence).toBeVisible();
  await expect(diff).toBeVisible();
  await expect(page.getByRole("navigation", { name: "变更文件" })).toBeVisible();
  data.conflicts = ["文件已有其他修改"];
  await page.setViewportSize({ width: 824, height: 724 });
  await button("刷新审查").click();
  await expect(page.getByRole("alert")).toContainText(data.conflicts[0]);
  await expect(button("采纳改动")).toHaveCount(0);
});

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

test("review separates manual requirements from automation and shows only actual check results", async ({ page }) => {
  const data = snapshot();
  const prose = '{"argv":["original example"]}';
  data.acceptance.push(
    { id: "A3", assertion: "[独立审查] " + prose },
    { id: "A4", assertion: JSON.stringify({ argv: ["node", "run check.cjs"], cwd: "apps/web" }) },
    { id: "A5", assertion: '{"usage":"JSON example","argv":["literal"]}' },
  );
  await open(page, data);
  const evidence = page.getByRole("complementary", { name: "验收详情" });
  await expect(evidence).toContainText("验收条件 · 3");
  await expect(evidence).toContainText(prose);
  await expect(evidence).toContainText(data.acceptance[4].assertion);
  await expect(evidence).toContainText("自动化检查 · 2");
  await expect(evidence.locator(".rv-check")).toHaveCount(1);
  await expect(evidence.locator(".rv-check")).toContainText("npm test · 项目根目录");
  await expect(evidence).toContainText('无执行记录 · node "run check.cjs" · 目录 apps/web');
  await expect(evidence).toContainText("有 1 项自动化检查没有执行记录");
  await expect(evidence).not.toContainText(data.acceptance[3].assertion);
});

const twoReviews = "?review=round-1&review=round-2";

test("review position shows its task label only when adjacent actions lack text", async ({ page }) => {
  const position = page.getByRole("group", { name: "连续审查" }).getByRole("status");
  await open(page, snapshot(), twoReviews + "&ordinal=2&size=3&pending=2");
  for (const width of [1380, 940, 941]) {
    await page.setViewportSize({ width, height: 760 });
    await expect(position).toHaveAccessibleName("任务 2 / 3");
    await expect(position).toHaveText(width > 940 ? "2 / 3" : "任务 2 / 3", { useInnerText: true });
  }
  await page.evaluate(() => {
    history.replaceState(null, "", "?review=round-1&ordinal=2&size=3&pending=1");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(position).toHaveText("任务 2 / 3", { useInnerText: true });
});

test("continuous review keeps the original position and waits for the verified last decision", async ({ page }) => {
  const data = snapshot();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const queue = page.getByRole("group", { name: "连续审查" });
  const finish = button("返回列表");
  const setPending = (count: number) => page.evaluate(count => {
    history.replaceState(null, "", "?review=round-1&ordinal=2&size=3&pending=" + count);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, count);
  await page.setViewportSize({ width: 320, height: 740 });
  await open(page, data, twoReviews + "&ordinal=2&size=3&pending=2");
  await expect(queue.getByRole("status")).toHaveText("任务 2 / 3");
  await button("专注审查").press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-focused", "true");
  await expect(button("退出专注")).toBeFocused();
  await setPending(1);
  await expect(queue.getByRole("button")).toHaveCount(0);
  await expect(queue.getByRole("status")).toHaveAccessibleName("任务 2 / 3");
  await expect(finish).toHaveCount(0);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let offline = true;
  let writes = 0;
  await page.route("**/api/reviews/round/round-1?*", route => offline
    ? route.fulfill({ status: 503, json: { error: "暂时断网" } }) : route.fallback());
  await page.route("**/api/development/rounds/round-1/apply", async route => {
    writes++;
    await wait;
    data.state = "applied";
    data.canApply = data.canFeedback = false;
    data.applyHistory = { paths: data.files.map(file => file.path), status: "available" };
    await route.fulfill({ json: { id: data.id, candidateId: data.candidateId, state: data.state } });
  });
  await button("采纳改动").click();
  await button("确认采纳").click();
  await expect(page.locator(".rv-status")).toHaveText("采纳中");
  // The work list may change before the POST and the authoritative read finish.
  await setPending(0);
  await expect(finish).toHaveCount(0);
  release();
  await expect(page.getByRole("alert")).toContainText("暂时断网");
  await expect(finish).toHaveCount(0);
  await expect(page.getByText("本次已无待审任务")).toHaveCount(0);
  offline = false;
  await button("刷新审查").press("Enter");
  await expect(page.getByText("本次已无待审任务")).toBeVisible();
  await expect(queue.getByRole("status")).toHaveText("任务 2 / 3");
  await expect(finish).toBeInViewport({ ratio: 1 });
  await expect(button("回退本次采纳")).toBeVisible();
  await expect(button("← 返回")).toBeVisible();
  expect(await page.locator(".rv-page, .rv-foot").evaluateAll(list => list.some(el => el.scrollWidth > el.clientWidth + 1))).toBe(false);
  await finish.press("Enter");
  await expect(button("重新进入")).toBeVisible();
  expect(writes).toBe(1);
});

test("an unreadable review does not consume a queue visit or report a decision", async ({ page }) => {
  const data = snapshot();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const html = page.locator("html");
  data.targetRoot = "/unexpected";
  await mount(page, data, "?review=round-1&ordinal=3&size=3&pending=0");
  await expect(page.getByRole("alert")).toContainText("项目或审查版本不一致");
  await expect(html).not.toHaveAttribute("data-opened");
  await expect(button("返回列表")).toHaveCount(0);
  data.targetRoot = "/demo";
  data.canApply = data.canFeedback = false;
  data.conflicts = [data.files[0].path];
  await button("刷新审查").click();
  await expect(html).toHaveAttribute("data-opened", "1");
  await expect(page.locator(".rv-status")).toHaveText("存在冲突");
  await expect(page.getByText("本次已无待审任务")).toHaveCount(0);
  await expect(page.getByText("暂无其他待审任务")).toBeVisible();
  await expect(button("返回列表")).toBeVisible();
  data.conflicts = [];
  data.state = "unknown";
  await button("刷新审查").click();
  await expect(page.locator(".rv-status")).toHaveText("状态未知");
  await expect(page.getByText("本次已无待审任务")).toHaveCount(0);
  await expect(html).toHaveAttribute("data-opened", "1");
  await button("← 返回").press("Enter");
  await expect(button("重新进入")).toBeVisible();
});

test("continuous review waits for the draft, rejects a changed neighbor and cancels a late redirect", async ({ page }) => {
  const data = snapshot();
  const writes: DesktopReviewProgress[] = [];
  let result = Promise.resolve(false);
  let release!: (ok: boolean) => void;
  const hold = () => { result = new Promise<boolean>(done => { release = done; }); };
  await page.exposeFunction("saveReview", async ({ progress }: { progress?: DesktopReviewProgress }) => {
    if (!progress) return { ok: true };
    writes.push(progress);
    return { ok: await result };
  });
  await page.addInitScript(() => Object.defineProperty(window, "desktopAPI", { value: {
    reviewProgress: (value: unknown) => Reflect.get(window, "saveReview")(value),
  } }));
  await open(page, data, twoReviews);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const next = button("下一个任务：审阅 round-2");
  const editor = page.getByLabel("行批注");
  await button("批注新文件第 11 行").click();
  await editor.fill("保存失败不能跳走");
  await next.press("Enter");
  await expect(page.getByRole("alert")).toContainText("未能在本机保存审阅批注");
  await expect(next).toBeFocused();
  await expect(editor).toHaveValue("保存失败不能跳走");
  expect(writes.at(-1)?.comments[0].text).toBe("保存失败不能跳走");

  hold();
  await next.press("Enter");
  await expect(next).toBeDisabled();
  await page.evaluate(() => {
    history.replaceState(null, "", "?review=round-1&review=round-3");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  const changed = button("下一个任务：审阅 round-3");
  await expect(changed).toBeDisabled();
  release(true);
  await expect(changed).toBeEnabled();
  await expect(editor).toHaveValue("保存失败不能跳走");
  await expect(page).not.toHaveURL(/id=round/);

  hold();
  await editor.fill("等写入期间我又回来了");
  await changed.press("Enter");
  await expect(changed).toBeDisabled();
  await button("专注审查").focus();
  release(true);
  await expect(changed).toBeEnabled();
  await expect(button("专注审查")).toBeFocused();
  await expect(editor).toHaveValue("等写入期间我又回来了");
  await expect(page).not.toHaveURL(/id=round/);
});

test("continuous review keeps the task title and keyboard route at 320px in both themes", async ({ page }) => {
  const data = snapshot();
  data.title = "阅读列表 · " + "LongFileNameWithoutSpaces".repeat(10);
  await page.setViewportSize({ width: 320, height: 740 });
  await open(page, data, twoReviews);
  await page.route("**/api/reviews/round/round-2?*", route => route.fulfill({ json: {
    ...data, id: "round-2", title: "另一个任务", candidateId: "candidate-2",
  } }));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const queue = page.getByRole("group", { name: "连续审查" });
  const heading = page.locator(".rv-head h2");
  const next = button("下一个任务：审阅 round-2");
  await expect(next).toBeEnabled();
  await expect(next).toHaveAttribute("title", "下一个任务：审阅 round-2");
  await expect(button("上一个任务")).toBeDisabled();
  await expect(queue.getByRole("status")).toHaveAccessibleName("任务 1 / 2");
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await expect(heading).toBeInViewport();
    await expect(next).toBeInViewport();
    await expect(queue.getByRole("status")).toBeInViewport({ ratio: 1 });
    expect(await page.locator(".rv-page, .rv-head, .rv-queue, .rv-queue > span").evaluateAll(elements =>
      elements.filter(el => el.scrollWidth > el.clientWidth + 1).length)).toBe(0);
  }
  await button("专注审查").click();
  await button("采纳改动").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await next.evaluate(button => (button as HTMLButtonElement).click());
  await expect(page).not.toHaveURL(/id=round/);
  await page.keyboard.press("Escape");
  await next.press("Enter");
  await expect(heading).toHaveText("另一个任务");
  await expect(heading).toBeFocused();
  await expect(button("退出专注")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(button("上一个任务：审阅 round-1")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(heading).toHaveText(data.title);
  await expect(heading).toBeFocused();
  await page.evaluate(() => {
    const entries = Array.from({ length: 150 }, (_, i) => "review=" + (i === 120 ? "round-1" : "other-" + i));
    history.replaceState(null, "", "?" + entries.join("&"));
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(queue.getByRole("status")).toHaveAccessibleName("任务 121 / 150");
  await expect(queue.getByRole("status")).toBeInViewport({ ratio: 1 });
  const refreshTop = await button("刷新审查").evaluate(el => el.getBoundingClientRect().top);
  expect(refreshTop).toBeLessThan(await queue.evaluate(el => el.getBoundingClientRect().bottom));
  await page.evaluate(() => {
    history.replaceState(null, "", "?review=round-1");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(queue).toHaveCount(0);
  await expect(button("← 返回")).toBeVisible();
});

test("continuous review jumps by ordinal with focus and unsent comments intact", async ({ page }) => {
  const data = snapshot();
  const entries = Array.from({ length: 14 }, (_, i) => "review=round-" + (i + 1));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.setViewportSize({ width: 1260, height: 785 });
  await open(page, data, "?" + entries.join("&"));
  await page.route("**/api/reviews/round/round-14?*", route => route.fulfill({
    json: { ...data, id: "round-14", title: "尾章" },
  }));
  await button("批注新文件第 11 行").click();
  await page.getByLabel("行批注").fill("还没有决定");
  await button("完成批注").click();
  await button("专注审查").click();
  const picker = button("切换待审任务");
  await picker.press("Enter");
  const dialog = page.getByRole("dialog", { name: "切换待审任务" });
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("button", { name: /审阅 round-2/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();
  await expect(button("退出专注")).toBeVisible();
  await picker.click();
  await page.setViewportSize({ width: 320, height: 652 });
  await dialog.getByRole("searchbox").fill("14");
  await expect(dialog.getByRole("button", { name: /审阅/ })).toHaveCount(1);
  expect(await dialog.evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page.locator(".rv-head h2")).toHaveText("尾章");
  await expect(page.locator(".rv-head h2")).toBeFocused();
  await expect(button("退出专注")).toBeVisible();
  await picker.click();
  await dialog.getByRole("searchbox").fill("round-1");
  await dialog.getByRole("button", { name: /审阅 round-1 / }).click();
  await expect(page.locator(".rv-head h2")).toHaveText(data.title);
  await expect(button("提交返修 · 1")).toBeVisible();
});

test("continuous review clears submitted notes only after a lost response is verified", async ({ page }) => {
  const data = snapshot();
  await open(page, data, twoReviews);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const next = button("下一个任务：审阅 round-2");
  const pending = page.getByRole("region", { name: "待提交批注" });
  let writes = 0;
  let request = "";
  await page.route("**/api/reviews/round/round-1/feedback", async route => {
    writes++;
    const body = route.request().postDataJSON();
    request = body.requestId;
    data.feedback = [{ ...body, requestId: "unrelated", draft: { title: "此前意见" } }];
    await route.abort();
  });
  await button("批注新文件第 11 行").click();
  await page.getByLabel("行批注").fill("只提交一次");
  await button("提交返修 · 1").click();
  await expect(page.locator(".rv-status")).toHaveText("结果待核对");
  await expect(pending.getByRole("button")).toHaveAttribute("title", "只提交一次");
  await expect(next).toBeDisabled();
  data.feedback[0].requestId = request;
  await button("刷新审查").click();
  await expect(next).toBeEnabled();
  await expect(pending).toHaveCount(0);
  await expect(button("提交返修 · 1")).toHaveCount(0);
  await expect(page.getByText("返修记录 · 1")).toBeVisible();
  await button("← 返回").click();
  await button("重新进入").click();
  await expect(next).toBeEnabled();
  await expect(pending).toHaveCount(0);
  expect(writes).toBe(1);
});

test("conflict recovery restores desktop notes after switching tasks and restarting, even with a lost receipt", async ({ page }) => {
  const data = snapshot();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const file = data.files[0];
  const progress = new Map<string, DesktopReviewProgress>();
  await page.exposeFunction("reviewState", ({ candidateId, progress: value }: { candidateId: string; progress?: DesktopReviewProgress | null }) => {
    if (value) progress.set(candidateId, value);
    else if (value === null) progress.delete(candidateId);
    return { ok: true, progress: progress.get(candidateId) };
  });
  await page.addInitScript(() => Object.defineProperty(window, "desktopAPI", { value: {
    reviewProgress: (payload: unknown) => Reflect.get(window, "reviewState")(payload),
  } }));
  const comparison = completeFile(data, file.path);
  data.fullFileAvailable = true;
  await open(page, data, twoReviews, async (route, path) => {
    const token = new URL(route.request().url()).searchParams.get("recoveryToken");
    expect(token).toBe(data.recovery?.paths.includes(path) ? data.recovery.token : null);
    if (!token) return route.fulfill({ json: completeFile(data, path) });
    await route.fulfill({ json: { ...comparison, recoveryToken: token, file: { ...comparison.file,
      diff: comparison.file.diff.replace("return posts.map(renderPost)", "return projectNow()") } } });
  });
  await page.route("**/api/reviews/round/round-2?*", route => route.fulfill({
    json: { ...snapshot(), id: "round-2", title: "目录", candidateId: "candidate-2" },
  }));
  await button("批注新文件第 11 行").click();
  await page.getByLabel("行批注").fill("保留我的时区设置");
  await button("下一个任务：审阅 round-2").click();
  await expect(page.locator(".rv-head h2")).toHaveText("目录");
  expect(progress.get(data.candidateId)?.comments[0].text).toBe("保留我的时区设置");
  data.canApply = data.canFeedback = false;
  data.conflicts = [file.path];
  data.recovery = { token: "first", paths: [file.path] };
  file.unavailableReason = "项目中的原文件已变化，无法核对原始差异。";
  file.diff = "";
  await page.goto("http://localhost/" + twoReviews);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ type: "module", content: js });
  await expect(page.locator(".rv-conflict-head")).toHaveText("项目当前上次 AI 副本");
  await expect(page.locator(".rv-scroll [data-side=old].rv-delete")).toContainText("return projectNow()");
  await expect(page.locator(".rv-scroll [data-side=new].rv-add").first()).toContainText("const days");
  await expect(page.locator(".rv-scroll .rv-anchor, .rv-scroll .rv-annotation")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "待提交批注" })).toContainText("保留我的时区设置");
  await expect(button("采纳改动")).toHaveCount(0);
  await button("刷新审查").click();
  const resolve = button("按最新版重做");
  await expect(resolve).toBeEnabled();
  let writes = 0;
  await page.route("**/round-1/resolve", async route => {
    writes++;
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ digest: data.digest, token: "first", viewerRoleId: "owner",
      comments: [{ text: "保留我的时区设置", path: file.path, side: "new", line: 11 }] });
    data.feedback = [{ ...body, draft: { title: "按最新目录重做", reviewSource: {
      kind: data.kind, id: data.id, digest: data.digest, requestId: body.requestId, recoveryToken: body.token,
    } } }];
    await route.abort();
  });
  await resolve.evaluate(node => { (node as HTMLButtonElement).click(); (node as HTMLButtonElement).click(); });
  await expect(page).toHaveTitle("按最新目录重做");
  await expect(page.getByRole("region", { name: "待提交批注" })).toHaveCount(0);
  await expect.poll(() => progress.has(data.candidateId)).toBe(false);
  await button("← 返回").click();
  await button("重新进入").click();
  await page.evaluate(() => { document.title = ""; });
  await button("继续重做").press("Enter");
  await expect(page).toHaveTitle("按最新目录重做");
  expect(writes).toBe(1);
  data.recovery.token = "changed";
  await button("刷新审查").click();
  await expect(resolve).toBeEnabled();
  await expect(button("继续重做")).toHaveCount(0);
  await expect(button("打开返修草稿")).toHaveCount(0);
});

test("conflict recovery rejects mixed versions and shows no empty comment records at 320px", async ({ page }) => {
  const data = snapshot();
  data.fullFileAvailable = true;
  data.canApply = data.canFeedback = false;
  data.conflicts = [data.files[0].path];
  data.recovery = { token: "current", paths: data.conflicts };
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  let token = "wrong";
  await page.setViewportSize({ width: 320, height: 692 });
  await open(page, data, twoReviews, async (route, path) => {
    await route.fulfill({ json: { ...completeFile(data, path), recoveryToken: token } });
  });
  await expect(button("刷新后查看")).toBeVisible();
  const resolve = button("按最新版重做");
  await expect(resolve).toHaveCount(0);
  token = "current";
  await button("刷新后查看").click();
  await expect(page.locator(".rv-conflict-head")).toHaveText("− 项目当前+ 上次 AI 副本");
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await expect(resolve).toBeInViewport({ ratio: 1 });
    expect(await page.locator(".rv-page").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  const ids = new Set<string>();
  await page.route("**/round-1/resolve", async route => {
    const body = route.request().postDataJSON();
    expect(body.comments).toEqual([]);
    expect(ids.has(body.requestId)).toBe(false);
    ids.add(body.requestId);
    if (ids.size === 1) {
      data.recovery!.token = token = "newest";
      return route.fulfill({ status: 409, json: { error: "文件已变化，请刷新审查。" } });
    }
    expect(body.token).toBe("newest");
    data.feedback = [{ ...body, draft: { title: "按当前文件重做", reviewSource: {
      kind: data.kind, id: data.id, digest: data.digest, requestId: body.requestId, recoveryToken: token,
    } } }];
    await route.fulfill({ json: data.feedback[0] });
  });
  await resolve.press("Enter");
  await expect(page.getByText("文件已变化，请刷新审查。")).toBeVisible();
  await expect(resolve).toBeEnabled();
  await resolve.press("Enter");
  await expect(page).toHaveTitle("按当前文件重做");
  await button("验收记录").click();
  await expect(page.locator(".rv-evidence")).not.toContainText("0 条批注");
  await expect(button("继续重做")).toBeEnabled();
  expect(ids.size).toBe(2);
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

test("compare proposed revisions on demand, stay read-only and reject mismatched versions", async ({ page }) => {
  const data = snapshot();
  const file = data.files[1];
  const origin = { kind: "round" as const, id: "previous", requestId: "original-request",
    candidateId: "previous-candidate", digest: "fedcba9876543210" };
  data.followUp = {
    ...origin, createdAt: "2026-12-18T06:00:00.000Z",
    comments: [{ path: file.path, side: "new", line: 288, text: "平板也使用单栏。" }],
  };
  let mode = "normal", calls = 0;
  await open(page, data, "", async (route, path) => {
    calls++;
    const params = new URL(route.request().url()).searchParams;
    expect(path).toBe(file.path);
    expect(params.get("previousDigest")).toBe(origin.digest);
    expect(params.get("feedbackId")).toBe(origin.requestId);
    const long = mode === "long";
    const diff = "--- a/file\n+++ b/file\n" + (long ? "@@ -1,201 +1,201 @@\n" : "@@ -1,2 +1,2 @@\n") +
      " unchanged line\n".repeat(long ? 200 : 1) + "-last proposal\n+new proposal";
    await route.fulfill({ json: {
      id: data.id, kind: data.kind, candidateId: data.candidateId, digest: mode === "current" ? "stale" : data.digest,
      previous: { ...origin, digest: mode === "previous" ? "stale" : origin.digest },
      file: { ...file, diff, binary: mode === "binary", truncated: mode === "large" }, unchanged: mode === "same",
    } });
  });
  const compare = page.getByRole("button", { name: /对比返修前后/ });
  const dialog = page.getByRole("dialog", { name: "返修前后" });
  await expect(compare).toBeVisible();
  expect(calls).toBe(0);
  await compare.click();
  await expect(dialog).toContainText("上轮新文件第 288 行");
  await expect(dialog.locator(".rv-split-head")).toContainText("返修前返修后");
  await expect(dialog).toContainText("last proposal");
  await expect(dialog).toContainText("new proposal");
  await expect(dialog).toContainText("unchanged line");
  expect(await dialog.evaluate(el => el.clientHeight / window.innerHeight)).toBeLessThan(0.65);
  await expect(dialog.locator("button.rv-anchor")).toHaveCount(0);
  await dialog.getByRole("button", { name: "单栏" }).click();
  await expect(dialog.locator(".rv-split")).toHaveCount(0);
  await page.keyboard.press("Control+f");
  await dialog.getByLabel("差异关键词").fill("proposal");
  await expect(dialog.locator("mark[aria-current]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(compare).toBeFocused();
  await expect(page.locator(".rv-file-head")).toContainText(data.files[0].path);
  for (const [scenario, message] of [["previous", "请刷新审查"], ["current", "请刷新审查"],
    ["binary", "二进制文件"], ["large", "文件过大"], ["same", "两版文件内容相同"]]) {
    mode = scenario;
    await compare.click();
    await expect(dialog).toContainText(message);
    await expect(dialog).not.toContainText("proposal");
    await dialog.getByRole("button", { name: "关闭返修对比" }).click();
  }
  mode = "long";
  await compare.click();
  await expect(dialog).toContainText("new proposal");
  expect(await dialog.evaluate(el => el.clientHeight / window.innerHeight)).toBeGreaterThan(0.78);
  await expect(dialog.locator(".rv-scroll")).toBeVisible();
  await page.setViewportSize({ width: 788, height: 692 });
  await page.keyboard.press("Escape");
  await expect(compare).toBeFocused();
  await expect(compare).toBeInViewport();
  mode = "normal";
  await page.setViewportSize({ width: 320, height: 640 });
  await compare.click();
  await expect(dialog.locator(".rv-file-head > code")).toBeVisible();
  await expect(dialog).toContainText("new proposal");
  await expect(dialog.locator(".rv-split")).toHaveCount(0);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(compare).toBeFocused();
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
  await expect(prior.getByRole("button", { name: /对比返修前后/ })).toHaveCount(1);
  const inspect = prior.getByRole("button", { name: /查看本轮差异/ });
  await expect(inspect).toHaveCount(1);
  await prior.locator("summary").click();
  await expect(prior.getByText("previous-candidate")).toBeVisible();
  await expect(prior.getByText("original-request")).toBeVisible();
  await inspect.click();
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
  await inspect.click();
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

test("a confirmed adoption stays confirmed through failed reads, and an unknown rollback is never resent", async ({ page }) => {
  const data = snapshot();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const status = page.locator(".rv-status");
  await page.setViewportSize({ width: 390, height: 675 });
  await open(page, data);
  let writes = 0, failReads = true;
  await page.route("**/api/reviews/round/round-1?*", route => failReads ?
    route.fulfill({ status: 503, json: { error: "暂时无法查看记录" } }) : route.fallback());
  let finish!: () => void;
  const gate = new Promise<void>(done => { finish = done; });
  await page.route("**/api/development/rounds/round-1/apply", async route => {
    writes++;
    await gate;
    await route.fulfill({ json: { id: data.id, state: "applied", candidateId: data.candidateId } });
  });
  await button("采纳改动").click();
  await button("确认采纳").click();
  await expect(status).toHaveText("采纳中");
  await expect(button("刷新审查")).toBeDisabled();
  finish();
  await expect(page.getByRole("alert")).toContainText("暂时无法查看记录");
  await expect(status).toHaveText("已采纳");
  await expect(button("采纳改动")).toHaveCount(0);
  failReads = false;
  await button("刷新审查").click();
  await expect(page.getByRole("alert")).toContainText("尚未更新");
  await expect(button("采纳改动")).toHaveCount(0);
  data.applyHistory = { paths: data.files.map(f => f.path), status: "available" };
  data.canApply = data.canFeedback = false;
  data.state = "applied";
  await button("刷新审查").click();
  await button("回退本次采纳").click();
  expect(writes).toBe(1);
  failReads = true;
  await page.route("**/api/development/rounds/round-1/rollback", async route => { writes++; await route.abort(); });
  await button("确认回退").click();
  await expect(status).toHaveText("结果待核对");
  await expect(button("回退本次采纳")).toHaveCount(0);
  await expect(button("刷新审查")).toBeInViewport();
  failReads = false;
  data.applyHistory.status = "reverted";
  await button("刷新审查").click();
  await expect(status).toHaveText("已回退");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(writes).toBe(2);
});

for (const [phase, conflict] of [["partial", false], ["partial", true], ["available", true]] as const) {
  test(`unknown rollback stays locked after an unchanged ${phase} snapshot (conflict: ${conflict})`, async ({ page }) => {
    const data = snapshot();
    data.kind = "direct";
    data.state = phase === "partial" ? "ready" : "applied";
    data.canApply = data.canFeedback = false;
    data.applyHistory = { status: phase, paths: data.files.slice(0, phase === "partial" ? 1 : 2).map(f => f.path) };
    if (conflict) data.conflicts = [data.files[1].path];
    await open(page, data, "?direct");
    let writes = 0;
    await page.route("**/api/development/direct-builds/round-1/rollback", async route => {
      writes++;
      expect(route.request().postDataJSON().paths).toEqual(data.applyHistory!.paths);
      await route.abort("connectionreset");
    });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const rollback = button(phase === "partial" ? "回退已写入的文件" : "回退本次采纳");
    await rollback.click();
    // The first automatic read succeeds but returns the pre-rollback state.
    await Promise.all([
      page.waitForResponse(r => r.url().includes("/api/reviews/direct/round-1?")),
      button("确认回退").click(),
    ]);
    await expect(page.getByText("请刷新审查以核对结果。")).toBeVisible();
    await expect(page.locator(".rv-status")).toHaveText("结果待核对");
    await expect(rollback).toHaveCount(0);
    data.applyHistory.status = "reverted";
    await button("刷新审查").click();
    await expect(page.locator(".rv-status")).toHaveText("已回退");
    await expect(rollback).toHaveCount(0);
    expect(writes).toBe(1);
  });
}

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
