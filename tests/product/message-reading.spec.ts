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

test("syntax colors preserve source, selection and literal markup and bound work on generated code", async ({ page }) => {
  const samples = [
    ["js", "const n = show('<img src=\"/x\">'); // note"],
    ["TS", "function round(n: number) { return n + 2; }"],
    ["python", "def read(n):\n    '''first\n    second'''\n    return True  # end"],
    ["json", '{"line": 123, "label": "hello \\"world\\"", "active": false}'],
    ["py", "x = '''unfinished\n" + "'a".repeat(100)],
    ["text", "const x = 3"],
    ["ts", "const n = 1; ".repeat(2000)],
    ["js", "const lone = 1; // " + "x".repeat(50_000)],
  ];
  await open(page, samples.map(([lang, text]) => "~~~" + lang + "\n" + text + "\n~~~").join("\n\n"));
  const blocks = page.locator("pre code");
  for (const [i, [, source]] of samples.entries()) {
    expect(await blocks.nth(i).textContent()).toBe(source);
    expect(await blocks.nth(i).evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    })).toBe(source);
    if (i >= 5) await expect(blocks.nth(i).locator("span")).toHaveCount(0);
  }
  await expect(page.locator("pre img")).toHaveCount(0);
  await expect(blocks.nth(0).locator(".syntax-keyword")).toHaveText("const");
  await expect(blocks.nth(0).locator(".syntax-call")).toHaveText("show");
  await expect(blocks.nth(1).locator(".syntax-keyword")).toHaveText(["function", "number", "return"]);
  await expect(blocks.nth(2).locator(".syntax-comment")).toHaveText("# end");
  await expect(blocks.nth(2).locator(".syntax-value")).toHaveText("True");
  await expect(blocks.nth(3).locator(".syntax-key")).toHaveText(['"line"', '"label"', '"active"']);
  await expect(blocks.nth(3).locator(".syntax-value")).toHaveText(["123", "false"]);
  await expect(blocks.nth(4).locator(".syntax-string")).toHaveCount(1);
  const colors = () => blocks.first().locator("span").evaluateAll(nodes => nodes.map(n => getComputedStyle(n).color));
  const light = await colors();
  expect(new Set(light).size).toBe(4);
  await page.locator("html").evaluate(el => { el.dataset.theme = "dark"; });
  await expect.poll(colors).not.toEqual(light);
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

test("code reader searches across syntax colours and restores the original preview and focus", async ({ page }, info) => {
  await page.setViewportSize({ width: 1152, height: 720 });
  const code = [
    "/* 返回当前阅读位置", "   保留批注。 */", "", 'const anchor = locate("前言");',
    ...Array.from({ length: 86 }, (_, i) => "const chapter" + i + " = " + i + ";"),
    'const anchor = locate("附录");', '// <img src="/hidden">',
  ].join("\n");
  await open(page, "~~~ts\n" + code + "\n~~~");
  const openReader = page.getByRole("button", { name: "放大阅读" });
  const dialog = page.getByRole("dialog", { name: "代码阅读" });
  const preview = page.locator(".message-code pre");
  const input = dialog.getByRole("textbox", { name: "查找代码" });
  const pre = dialog.locator("pre");
  await openReader.focus();
  await page.keyboard.press("Enter");
  await expect(pre).toBeFocused();
  await expect(dialog.locator("[data-line]")).toHaveCount(92);
  await expect(dialog.locator("[data-line='2'] .syntax-comment")).toHaveText("   保留批注。 */");
  await expect(dialog.locator("img")).toHaveCount(0);
  expect(await pre.textContent()).toBe(code);
  expect(await pre.evaluate(el => el.clientHeight)).toBeGreaterThan(500);
  expect(await pre.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el.querySelector("code")!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  })).toBe(code);
  await page.keyboard.press("Control+f");
  await expect(input).toBeFocused();
  await input.fill("ANCHOR = locate(");
  await expect(dialog.getByRole("status")).toHaveText("1 / 2");
  await input.press("Enter");
  await expect(dialog.getByRole("status")).toHaveText("2 / 2");
  const activeHit = () => page.evaluate(() =>
    [...CSS.highlights.get("atelier-code-match")!].map(r => r.toString()).join(""));
  await expect.poll(activeHit).toBe("anchor = locate(");
  await expect.poll(() => pre.evaluate(el => el.scrollTop)).toBeGreaterThan(1000);
  await page.screenshot({ path: info.outputPath("reader-light.png") });
  await input.press("Shift+Enter");
  await expect.poll(() => pre.evaluate(el => el.scrollTop)).toBe(0);
  await input.fill(".+");
  await expect(dialog.getByRole("status")).toHaveText("未找到");
  await expect(dialog.getByRole("button", { name: "下一个匹配" })).toBeDisabled();
  await input.fill("附录");
  await input.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(openReader).toBeFocused();
  expect(await page.evaluate(() => CSS.highlights.has("atelier-code-match"))).toBe(false);
  expect(await preview.textContent()).not.toContain("附录");
  await page.getByRole("button", { name: /展开剩余/ }).click();
  const before = await preview.evaluate(el => {
    el.scrollTop = 39 * parseFloat(getComputedStyle(el).lineHeight) + parseFloat(getComputedStyle(el).paddingTop);
    return el.scrollTop;
  });
  expect(before).toBeGreaterThan(100);
  await openReader.click();
  const top = (line: number) => pre.evaluate((el, n) =>
    el.querySelector('[data-line="' + n + '"]')!.getBoundingClientRect().top - el.getBoundingClientRect().top, line);
  expect(await top(40)).toBeGreaterThanOrEqual(0);
  expect(await top(40)).toBeLessThan(30);
  await expect(input).toHaveValue("");
  await page.keyboard.press("Control+g");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(":");
  await page.keyboard.type("74");
  await expect(dialog.getByRole("status")).toHaveText("第 74 行");
  await expect(dialog.locator(".reader-target")).toHaveAttribute("data-line", "74");
  await expect(dialog.locator(".reader-target")).toBeInViewport();
  await input.press("Enter");
  await expect(pre).toBeFocused();
  await page.keyboard.press("Control+f");
  await input.fill(":999");
  await expect(dialog.locator(".reader-target")).toHaveCount(0);
  await expect(dialog.getByRole("status")).toContainText("92 行");
  await input.fill("附录");
  await dialog.getByRole("button", { name: "关闭代码阅读" }).click();
  await expect(openReader).toBeFocused();
  expect(await preview.evaluate(el => el.scrollTop)).toBe(before);
  await openReader.click();
  await openReader.evaluate(button => { button.closest("figure")!.hidden = true; });
  await expect(dialog).toHaveCount(0);
});

test("code reader fits narrow screens, copies the entire diff and finds a match beyond a long line", async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 565 });
  const code = ["@@ -1 +1 @@", "-旧的标题", "+新的标题", "", "+" + "界".repeat(600) + "标题", "+备注"].join("\n");
  await open(page, "~~~diff\n" + code + "\n~~~");
  await page.evaluate(() => {
    document.documentElement.dataset.theme = "dark";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, value: { writeText: async (text: string) => { document.body.dataset.copied = text; } },
    });
  });
  const button = page.getByRole("button", { name: "放大阅读" });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "代码阅读" });
  const pre = dialog.locator("pre");
  const input = dialog.getByRole("textbox", { name: "查找代码" });
  await expect(dialog.locator(".diff-add")).toHaveCount(3);
  await expect(dialog.locator(".diff-del")).toHaveCount(1);
  expect(await pre.textContent()).toEqual(code);
  expect(await pre.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await input.fill("标题");
  await dialog.getByRole("button", { name: "下一个匹配" }).click();
  await page.screenshot({ path: info.outputPath("reader-dark.png") });
  await dialog.getByRole("button", { name: "自动换行" }).click();
  await dialog.getByRole("button", { name: "下一个匹配" }).click();
  await expect(dialog.getByRole("status")).toHaveText("3 / 3");
  await expect.poll(() => pre.evaluate(el => el.scrollLeft)).toBeGreaterThan(500);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.getByRole("button", { name: "复制完整代码" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", code);
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await expect(page.getByRole("button", { name: "自动换行" })).toHaveAttribute("aria-pressed", "true");
});

test("code reader keeps a wrapped diff anchored when enlarging and changing wrapping", async ({ page }) => {
  await page.setViewportSize({ width: 660, height: 640 });
  const lines = Array.from({ length: 105 }, (_, i) => (i % 2 ? "-" : "+") + i + " 书签" + "更多".repeat(28));
  await open(page, "~~~diff\n" + lines.join("\n") + "\n~~~");
  const inline = page.locator(".message-code pre");
  await page.getByRole("button", { name: /展开剩余/ }).click();
  const position = await inline.evaluate(el => {
    const line = el.querySelectorAll(".diff-line")[39];
    el.scrollTop += line.getBoundingClientRect().top - el.getBoundingClientRect().top;
    return el.scrollTop;
  });
  await page.getByRole("button", { name: "放大阅读" }).click();
  const dialog = page.getByRole("dialog", { name: "代码阅读" });
  const line = dialog.locator("[data-line='40']");
  const offset = () => line.evaluate(el => Math.abs(el.getBoundingClientRect().top -
    el.closest("pre")!.getBoundingClientRect().top));
  expect(await offset()).toBeLessThan(30);
  const wrap = dialog.getByRole("button", { name: "自动换行" });
  await wrap.click();
  expect(await offset()).toBeLessThan(30);
  await wrap.click();
  expect(await offset()).toBeLessThan(30);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await inline.evaluate(el => el.scrollTop)).toBe(position);
});

test("an expanded chat fence keeps its toolbar in view and the reader clears native window buttons", async ({ page }, info) => {
  await page.setViewportSize({ width: 980, height: 662 });
  const code = Array.from({ length: 90 }, (_, i) => "const chapter" + i + " = " + i + ";").join("\n");
  await open(page, "第一章\n\n~~~ts\n" + code + "\n~~~\n\n下一条消息");
  await page.addStyleTag({ path: resolve("apps/web/src/features/workbench/workbench.css") });
  await page.addStyleTag({ path: resolve("apps/web/src/density.css") });
  const stream = page.locator("#root");
  await stream.evaluate(el => {
    document.documentElement.dataset.desktop = "1";
    document.body.classList.add("at-workspace");
    const sheet = document.createElement("div");
    sheet.className = "proofing-sheet";
    sheet.style.display = "block";
    el.before(sheet);
    sheet.appendChild(el);
    el.classList.add("messages", "stream-scroll");
    el.style.height = "240px";
    el.lastElementChild!.setAttribute("style", "padding-bottom:360px");
  });
  await page.getByRole("button", { name: /展开剩余/ }).click();
  const toolbar = page.locator(".message-code-header");
  const originalHeight = await stream.evaluate(el => {
    const pre = el.querySelector("pre")!;
    el.scrollTop += pre.getBoundingClientRect().top - el.getBoundingClientRect().top +
      parseFloat(getComputedStyle(pre).lineHeight) * 14;
    return el.scrollHeight;
  });
  const offset = await stream.evaluate(el => el.scrollTop);
  expect(offset).toBeGreaterThan(280);
  for (const density of ["comfortable", "compact", "comfortable"]) {
    await page.evaluate(value => { document.documentElement.dataset.density = value; }, density);
    await expect(stream).toHaveCSS("padding-top", density === "compact" ? "14px" : "20px");
    const gap = await toolbar.evaluate(el =>
      el.getBoundingClientRect().top - el.closest(".stream-scroll")!.getBoundingClientRect().top);
    expect(Math.abs(gap)).toBeLessThan(1);
  }
  expect(await stream.evaluate(el => el.scrollHeight)).toBe(originalHeight);
  await page.getByRole("button", { name: "放大阅读" }).click();
  const dialog = page.getByRole("dialog", { name: "代码阅读" });
  await expect(dialog.locator("[data-line='16']")).toBeInViewport();
  await expect(dialog.locator("[data-line='1']")).not.toBeInViewport();
  for (const [width, height] of [[980, 662], [960, 602]]) {
    await page.setViewportSize({ width, height });
    expect(await dialog.locator("button").evaluateAll(nodes =>
      nodes.every(button => button.getBoundingClientRect().top >= 42))).toBe(true);
    await expect(dialog.getByRole("button", { name: "关闭代码阅读" })).toBeInViewport({ ratio: 1 });
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await stream.evaluate(el => el.scrollTop)).toBe(offset);
  await page.screenshot({ path: info.outputPath("reader-toolbar.png") });
  await stream.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(toolbar).not.toBeInViewport();
});
