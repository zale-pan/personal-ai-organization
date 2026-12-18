import { expect, test, type Page } from "@playwright/test";
import { resolve } from "node:path";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });

let script = "", styles = "";
test.beforeAll(async () => {
  const { build } = await import("vite");
  const output = await build({
    configFile: false, logLevel: "error", define: { "process.env.NODE_ENV": '"production"' },
    build: {
      write: false, copyPublicDir: false,
      lib: { entry: resolve("tests/product/fixtures/message-reading.tsx"), formats: ["es"] },
    },
  });
  const result = Array.isArray(output) ? output[0] : output;
  if (!("output" in result)) throw new Error("Unexpected build watcher");
  for (const file of result.output) {
    if (file.type === "chunk" && file.isEntry) script = file.code;
    if (file.type === "asset" && file.fileName.endsWith(".css")) styles = String(file.source);
  }
  expect(script && styles).toBeTruthy();
});

async function open(page: Page, body: string) {
  await page.setContent('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>');
  await page.locator("#root").evaluate((el, text) => { el.dataset.markdown = text; }, body);
  await page.addStyleTag({ content: styles });
  await page.addScriptTag({ type: "module", content: script });
  await expect(page.locator(".md-reading")).toBeVisible();
}

test("Atelier renders nested lists, checkboxes and escaped table cells without HTML or automatic image requests", async ({ page }) => {
  const requests: string[] = [];
  await page.route("**/*", route => { requests.push(route.request().url()); return route.abort(); });
  await open(page, [
    "## 一起校对", "",
    "> 3. 第一版", ">    - [x] 完成 **重点**", ">      - [ ] 第二轮",
    "", "| 项目 | 数量 |", "| --- | ---: |", "| 甲\\|乙 | *42* |",
    "", "[说明](https://example.invalid/books?x=1&y=2)", "",
    "[禁用](javascript:alert(1)) [本地](file:///tmp/notes) [伪装](https://a@b.invalid/)",
    "", '<img src="https://example.invalid/tracker" onerror="document.title=1">',
    "", "<script>document.title=2</script>", "",
    "![封面](https://example.invalid/cover.png)",
  ].join("\n"));
  await expect(page.getByRole("heading", { name: "一起校对" })).toBeVisible();
  await expect(page.locator("blockquote ol")).toHaveAttribute("start", "3");
  await expect(page.locator("blockquote ol ul strong")).toHaveText("重点");
  await expect(page.locator("blockquote ol ul ul")).toContainText("第二轮");
  await expect(page.getByRole("img", { name: "已完成" })).toBeVisible();
  await expect(page.getByRole("img", { name: "未完成" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "甲|乙" })).toBeVisible();
  await expect(page.locator("td em")).toHaveText("42");
  await expect(page.locator("td").last()).toHaveCSS("text-align", "right");
  await expect(page.getByRole("link", { name: "说明" })).toHaveAttribute("rel", "noopener noreferrer");
  await expect(page.locator("#root a")).toHaveCount(2);
  await expect(page.locator("#root img, #root script, #root iframe")).toHaveCount(0);
  await expect(page.locator("#root")).toContainText("<script>document.title=2</script>");
  expect(requests).toEqual([]);
});

test("Atelier copies complete collapsed code, reports clipboard failure and wraps long diffs at 320px", async ({ page }) => {
  const lines = ["@@ -1 +1 @@", "-" + "a".repeat(600), "+" + "b".repeat(600), ...Array.from({ length: 25 }, (_, i) => " line " + i)];
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, [
    "~~~diff", ...lines, "~~~", "", "x".repeat(1200), "",
    "| 一 | 二 | 三 | 四 | 五 |", "| - | - | - | - | - |", "| a | b | c | d | e |",
  ].join("\n"));
  const pre = page.locator(".message-code pre");
  const wrap = page.getByRole("button", { name: "自动换行" });
  await expect(pre.locator(".diff-line")).toHaveCount(16);
  await expect(wrap).toHaveAttribute("aria-pressed", "true");
  expect(await pre.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await wrap.click();
  expect(await pre.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  const table = page.getByRole("region", { name: "消息表格" });
  expect(await table.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.locator("#root").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async () => { throw new Error("permission denied"); } },
    });
  });
  const copy = page.getByRole("button", { name: "复制", exact: true });
  await copy.click();
  await expect(page.getByRole("alert")).toContainText("复制失败");
  await expect(page.getByText("已复制", { exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
    });
  });
  await copy.click();
  await expect(page.getByText("已复制", { exact: true })).toBeVisible();
  expect(await page.locator("body").getAttribute("data-copied")).toBe(lines.join("\n"));
  await page.getByRole("button", { name: /展开剩余/ }).click();
  await expect(pre.locator(".diff-line")).toHaveCount(lines.length);
  await page.getByRole("button", { name: "收起" }).click();
  await expect(pre.locator(".diff-line")).toHaveCount(16);
});

test("Atelier offers copy instead of a blocked desktop popup and exposes the address if clipboard access fails", async ({ page }) => {
  await page.evaluate(() => {
    Object.defineProperty(window, "desktopAPI", { value: { bootstrap() {} } });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async () => { throw new Error("denied"); } },
    });
  });
  const address = "https://example.invalid/guide";
  await open(page, "[操作说明](" + address + ") [本地](file:///tmp/guide)");
  await expect(page.getByRole("link")).toHaveCount(0);
  await page.getByRole("button", { name: "复制链接", exact: true }).click();
  await expect(page.getByText(address, { exact: true })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
    });
  });
  await page.getByRole("button", { name: /复制失败/ }).click();
  await expect(page.getByText("链接已复制")).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-copied", address);
});
