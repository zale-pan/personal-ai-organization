import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { WorkspaceHost } from "../../apps/local-server/http.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {}, viewport: { width: 1350, height: 830 } });

async function withWorkspace(page: Page, run: () => Promise<void>, mixedMembers = false) {
  const { PA_TEST_ROOT, PA_BUILD_DIR } = process.env;
  if (!PA_TEST_ROOT || !PA_BUILD_DIR) throw new Error("Requires isolated test root and build");
  const moduleURL = (path: string) => pathToFileURL(resolve(path)).href;
  const { startServer } = await import(moduleURL("apps/local-server/http.ts"));
  const { WorkspaceStore } = await import(moduleURL("packages/workspace/project-store.ts"));
  const root = mkdtempSync(join(resolve(PA_TEST_ROOT), "composer-"));
  const store = WorkspaceStore.initialize(root, "Composer Demo", []);
  store.addRole({ id: "impl", name: "Implementation", kind: "implementation", agentConfig: "none", backend: "none" });
  store.addRole({ id: "review", name: "校对员", kind: "review", agentConfig: "none", backend: "none" });
  if (mixedMembers) {
    store.addRole({ id: "api", name: "云端", kind: "review", backend: "deepseek-api",
      provider: "deepseek-official", model: "deepseek-flash" });
    store.addRole({ id: "local", name: "本地", kind: "review", backend: "codex-app-server" });
  }
  store.createConversation({ title: "其他对话" });
  const host: WorkspaceHost = { store, autoDiscoverEnabled: false };
  const token = "composer-synthetic";
  const server = await startServer(host, { token, staticDir: resolve(PA_BUILD_DIR) });
  try {
    await page.addInitScript((value: string) => localStorage.setItem("pa_token", value), token);
    await page.goto(server.url);
    await expect(page.getByTestId("message-body")).toBeEnabled();
    await run();
  } finally {
    await server.close();
    await host.orchestrator?.close();
    await host.queue?.close();
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

test("Atelier keeps text, mentions and files separate through 20 switches and reload", async ({ page }) => {
  test.setTimeout(45_000);
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const input = page.getByLabel("attachment", { exact: true });
    const nav = page.getByLabel("对话列表", { exact: true });
    const switchTo = async (title: string) => {
      await nav.getByText(title, { exact: true }).click();
      await expect(field).toBeEnabled();
    };
    await switchTo("默认对话");
    await field.fill("甲 @校");
    await field.press("Enter");
    await expect(field).toHaveValue("甲 @校对员 ");
    await input.setInputFiles({ name: "only-A.txt", mimeType: "text/plain", buffer: Buffer.from("A") });
    for (let i = 0; i < 20; i++) {
      const isB = i % 2 === 0;
      await switchTo(isB ? "其他对话" : "默认对话");
      await expect(field).toHaveValue(!isB ? "甲 @校对员 " : i === 0 ? "" : "乙");
      await expect(page.getByRole("button", { name: "移除 校对员" })).toHaveCount(isB ? 0 : 1);
      await expect(page.getByRole("button", { name: "移除附件 only-A.txt" })).toHaveCount(isB ? 0 : 1);
      if (i === 0) await field.fill("乙");
    }
    await page.reload();
    await switchTo("默认对话");
    await expect(field).toHaveValue("甲 @校对员 ");
    await expect(page.locator(".composer-status-row")).toContainText("only-A.txt");
    await expect(page.getByRole("button", { name: "移除附件 only-A.txt" })).toHaveCount(0);
    await switchTo("其他对话");
    await expect(field).toHaveValue("乙");
    await expect(page.locator(".composer-status-row")).toHaveCount(0);
  });
});

test("Atelier blocks mixed API and local mentions before sending without losing text or files", async ({ page }) => {
  await withWorkspace(page, async () => {
    let sent = 0;
    await page.route("**/api/messages", route => { sent++; return route.abort(); });
    await page.getByRole("radio", { name: "讨论" }).click();
    const field = page.getByTestId("message-body");
    const send = page.getByRole("button", { name: "发送", exact: true });
    await field.fill("请帮我核对 @云");
    await field.press("Enter");
    await expect(field).toHaveValue("请帮我核对 @云端 ");
    await field.pressSequentially("@本");
    await field.press("Enter");
    const attachment = page.getByLabel("attachment", { exact: true });
    await attachment.setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("draft") });
    await expect(page.locator(".composer-status-row")).toContainText("分开发送");
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await expect(field).toHaveValue("请帮我核对 @云端 @本地 ");
    await expect(page.getByRole("button", { name: "移除附件 notes.txt" })).toBeVisible();
    await page.getByRole("button", { name: "移除 本地" }).click();
    await expect(send).toBeEnabled();
    await expect(field).toHaveValue(/请帮我核对 @云端/);
    expect(sent).toBe(0);
  }, true);
});

test("Atelier accepts 100 KiB attachments, rejects oversized requests and preserves edits while encoding", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const input = page.getByLabel("attachment", { exact: true });
    const send = page.getByRole("button", { name: "发送", exact: true });
    await field.fill("large attachment");
    const binary = Buffer.alloc(100 * 1024, 0xff);
    await input.setInputFiles({ name: "large.bin", mimeType: "application/octet-stream", buffer: binary });
    await input.setInputFiles({ name: "huge.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(3_000_000) });
    await expect(send).toBeDisabled();
    await expect(page.locator(".composer-status-row")).toContainText("4 MB");
    await page.getByRole("button", { name: "移除附件 huge.bin" }).click();
    await expect(send).toBeEnabled();
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function() {
        await new Promise<void>(resolve => window.addEventListener("resume-test-read", () => resolve(), { once: true }));
        return read.call(this);
      };
    });
    const response = page.waitForResponse(r => r.url().endsWith("/api/messages") && r.request().method() === "POST");
    await send.click();
    await field.fill("new draft");
    await input.setInputFiles({ name: "new.txt", mimeType: "text/plain", buffer: Buffer.from("new") });
    await page.evaluate(() => window.dispatchEvent(new Event("resume-test-read")));
    const saved = await response;
    expect(saved.status()).toBe(201);
    const payload = saved.request().postDataJSON();
    expect(payload.body).toBe("large attachment");
    expect(payload.attachments).toHaveLength(1);
    expect(payload.attachments[0].data).toEqual(binary.toString("base64"));
    await expect(field).toHaveValue("new draft");
    await expect(page.getByRole("button", { name: "移除附件 new.txt" })).toBeVisible();
    await expect(page.getByRole("button", { name: "移除附件 large.bin" })).toHaveCount(0);
    await expect(page.getByTestId("pending-message")).toHaveCount(0);
  });
});

test("Atelier member completion respects the caret and IME, ignores email, and fits a narrow screen", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const menu = page.getByRole("listbox", { name: "mention-candidates" });
    await field.fill("hello@example.com");
    await expect(menu).toHaveCount(0);
    await field.fill("甲  乙");
    await field.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(2, 2));
    await page.keyboard.insertText("@校");
    await expect(menu).toBeVisible();
    await field.dispatchEvent("compositionstart");
    await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await expect(field).toHaveValue("甲 @校 乙");
    await field.dispatchEvent("compositionend");
    await field.press("Tab");
    await expect(field).toHaveValue("甲 @校对员 乙");
    await field.press("Shift+Enter");
    await expect(field).toHaveValue("甲 @校对员 \n乙");
    await page.getByRole("button", { name: "移除 校对员" }).click();
    await expect(field).not.toHaveValue(/@校对员/);
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "file-".repeat(25) + ".txt", mimeType: "text/plain", buffer: Buffer.from("OK"),
    });
    await field.fill("长内容".repeat(400));
    for (const width of [390, 320, 960, 1350]) {
      await page.setViewportSize({ width, height: 700 });
      await expect(page.getByRole("button", { name: "发送", exact: true })).toBeInViewport();
      await expect.poll(() => page.locator(".composer-editor").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
  });
});

test("Atelier opens a plan in draft actions without sending or losing the original draft", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const more = page.locator(".composer").getByRole("button", { name: "更多操作", exact: true });
    const plan = page.locator(".composer").getByRole("button", { name: "整理为方案", exact: true });
    const openPlan = async () => {
      await more.click();
      await plan.click();
    };
    const dialog = page.getByRole("dialog", { name: "整理为方案" });
    const requests: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && /\/api\/(messages|tasks|rounds|collaboration\/plans)$/.test(request.url())) {
        requests.push(request.url());
      }
    });
    const text = "核对封面配色\n保留标题样式和图片比例。";
    await expect(more).toHaveCount(0);
    await field.fill(text);
    await expect(plan).toHaveCount(0);
    await more.click();
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
    await expect(plan).toHaveCount(0);
    await openPlan();
    await expect(dialog).toContainText("一位负责实施，另一位独立审核");
    await expect(dialog.getByRole("textbox", { name: "方案内容", exact: true })).toHaveValue(text);
    await dialog.getByRole("textbox", { name: "方案内容", exact: true }).fill("改写窗口中的方案");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(field).toHaveValue(text);
    await page.reload();
    await expect(field).toHaveValue(text);
    await field.press("End");
    await page.keyboard.insertText(" @校");
    await field.press("Enter");
    await openPlan();
    await expect(page.locator(".composer-status-row")).toContainText("请先发送");
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "移除 校对员" }).click();
    await page.getByLabel("attachment", { exact: true }).setInputFiles({
      name: "cover.txt", mimeType: "text/plain", buffer: Buffer.from("cover"),
    });
    await openPlan();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".composer-status-row")).toContainText("整理为方案");
    expect(requests).toEqual([]);
  });
});

test("Atelier cancels an attachment send after switching conversations even if the user returns before encoding", async ({ page }) => {
  await withWorkspace(page, async () => {
    const field = page.getByTestId("message-body");
    const nav = page.getByLabel("对话列表", { exact: true });
    const sent: string[] = [];
    page.on("request", request => {
      if (request.url().endsWith("/api/messages")) sent.push(request.url());
    });
    await nav.getByText("默认对话", { exact: true }).click();
    await field.fill("only in A");
    await field.evaluate(el => {
      const data = new DataTransfer();
      data.items.add(new File(["pasted"], "paste.txt", { type: "text/plain" }));
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function() {
        await new Promise<void>(resolve => window.addEventListener("resume-test-read", () => resolve(), { once: true }));
        return read.call(this);
      };
    });
    const attachment = page.getByRole("button", { name: "移除附件 paste.txt" });
    await expect(attachment).toBeVisible();
    await field.press("Enter");
    await nav.getByText("其他对话", { exact: true }).click();
    await expect(field).toHaveValue("");
    await expect(attachment).toHaveCount(0);
    await nav.getByText("默认对话", { exact: true }).click();
    await expect(field).toBeEnabled();
    await page.evaluate(() => window.dispatchEvent(new Event("resume-test-read")));
    await expect(page.locator(".composer-status-row")).toContainText("原消息未发送");
    await expect(field).toHaveValue("only in A");
    await expect(attachment).toBeVisible();
    expect(sent).toEqual([]);
  });
});
