import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { WorkspaceStore } from "../../packages/workspace/project-store.ts";

const executablePath = process.env.PA_CHROMIUM_EXECUTABLE;
test.use({ launchOptions: executablePath ? { executablePath } : {} });
const candidateTest = resolve(import.meta.dirname) === resolve("tests/product");
test.skip(!candidateTest, "frozen package input copies are not product tests");

test("F07 matrix: visibility, duplicate mentions, keyboard, widths and attachments", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "matrix-"));
  const store = WorkspaceStore.initialize(project, "Matrix workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
    { id: "review-private", name: "Review private", kind: "review" },
    { id: "role-aaaa1", name: "Dup", kind: "implementation" },
    { id: "role-aaaa2", name: "Dup", kind: "review" },
  ]);
  store.sendMessage({ roleId: "review", author: "public-author", body: "public message" });
  store.sendMessage({ roleId: "review", author: "private-author", body: "private message", audience: ["review-private"] });
  store.sendMessage({ roleId: "review", author: "private-author", body: "private attachment",
    audience: ["review-private"], attachments: [{ name: "private.txt", mime: "text/plain",
      bytes: new TextEncoder().encode("private-bytes") }] });
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "matrix-token", PA_BUILD_DIR: resolve(build), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
  const seenRequestIds: string[] = [];
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "matrix-token"));
    await page.goto(url);
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByLabel("viewer").selectOption({ label: "Review（角色会话）" });
    await page.getByRole("button", { name: "返回群聊" }).click();
    await expect(page.getByText("public message")).toBeVisible();
    await expect(page.getByText("private message")).toHaveCount(0);
    const objectAccess = await page.evaluate(async () => {
      const stateResponse = await fetch("/api/state", { headers: { "x-pa-token": "matrix-token" } });
      const state = await stateResponse.json() as { messages: Array<{ body: string; attachments: Array<{ sha256: string }> }> };
      const message = state.messages.find((item) => item.body === "private attachment");
      if (!message) return null;
      const sha = message.attachments[0].sha256;
      const review = await fetch(`/api/objects/${sha}?roleId=review`, { headers: { "x-pa-token": "matrix-token" } });
      const privateView = await fetch(`/api/objects/${sha}?roleId=review-private`, { headers: { "x-pa-token": "matrix-token" } });
      return { review: review.status, privateView: privateView.status };
    });
    expect(objectAccess).toEqual({ review: 403, privateView: 200 });
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByLabel("viewer").selectOption({ label: "Review private（角色会话）" });
    await page.getByRole("button", { name: "返回群聊" }).click();
    await expect(page.getByText("private message")).toBeVisible();

    await page.getByLabel("message-body").fill("draft survives settings");
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("button", { name: "返回群聊" }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("draft survives settings");
    await page.getByLabel("message-body").fill("");

    await page.getByLabel("message-body").focus();
    await page.keyboard.press("@");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("message-body")).toHaveValue(/@/);
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("");
    const keyboardRole = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "matrix-token" } });
      const doc = await response.json() as { messages: Array<{ roleId: string }> };
      return doc.messages.at(-1)?.roleId;
    });
    expect(keyboardRole).toBe("review");
    await page.getByLabel("message-body").focus();
    await page.keyboard.press("@");
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox", { name: "mention-candidates" })).toHaveCount(0);
    await page.getByLabel("message-body").fill("");
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.getByRole("option", { name: /Dup#role-aaaa1/ }).click();
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.getByRole("option", { name: /Dup#role-aaaa2/ }).click();
    await expect(page.getByLabel("message-body")).toHaveValue(/Dup#role-aaaa1/);
    await expect(page.getByLabel("message-body")).toHaveValue(/Dup#role-aaaa2/);
    await page.getByLabel("message-body").fill("@Dup#role-aaaa2 ");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("");
    const lastRole = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "matrix-token" } });
      const doc = await response.json() as { messages: Array<{ roleId: string; body: string }> };
      return doc.messages.at(-1);
    });
    expect(lastRole?.roleId).toBe("role-aaaa2");

    await page.getByLabel("message-body").fill("enter sends");
    await page.getByLabel("message-body").press("Enter");
    await expect(page.getByText("enter sends")).toBeVisible();
    await page.getByLabel("message-body").fill("line1");
    await page.getByLabel("message-body").press("Shift+Enter");
    await page.getByLabel("message-body").type("line2");
    await expect(page.getByLabel("message-body")).toHaveValue("line1\nline2");
    await page.evaluate(() => {
      document.querySelector("textarea")?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    const beforeCompositionSend = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "matrix-token" } });
      return ((await response.json()) as { messages: Array<unknown> }).messages.length;
    });
    await page.getByLabel("message-body").press("Enter");
    await expect(page.getByLabel("message-body")).toHaveValue("line1\nline2");
    await page.waitForTimeout(500);
    const afterCompositionSend = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "matrix-token" } });
      return ((await response.json()) as { messages: Array<unknown> }).messages.length;
    });
    expect(afterCompositionSend).toBe(beforeCompositionSend);
    await page.evaluate(() => {
      document.querySelector("textarea")?.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await page.getByLabel("message-body").press("Enter");
    await expect(page.getByLabel("message-body")).toHaveValue("");
    await expect(page.getByText(/line1\s+line2/)).toBeVisible();
    await page.getByLabel("message-body").fill("");

    await page.getByLabel("attachment").setInputFiles({
      name: "a-very-long-attachment-name-that-must-wrap-without-overflow.bin",
      mimeType: "application/octet-stream", buffer: Buffer.from("long-name"),
    });
    for (const width of [1024, 736, 375, 320]) {
      await page.setViewportSize({ width, height: 720 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await expect(page.getByText(/a-very-long-attachment-name/)).toBeVisible();
      await page.getByRole("button", { name: "群设置" }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.getByLabel("viewer").focus();
      await expect(page.getByLabel("viewer")).toBeFocused();
      await page.getByRole("button", { name: "返回群聊" }).click();
      await page.getByRole("button", { name: "@ 提及" }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "添加附件" }).focus();
      await expect(page.getByRole("button", { name: "添加附件" })).toBeFocused();
      await page.getByLabel("message-body").focus();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "@ 提及" })).toBeFocused();
      expect(await page.evaluate(() => {
        const element = document.activeElement as HTMLElement | null;
        return element ? getComputedStyle(element).outlineStyle !== "none" : false;
      })).toBe(true);
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "添加附件" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "发送" })).toBeFocused();
      await page.getByRole("button", { name: "群设置" }).click();
      await page.getByRole("button", { name: "返回群聊" }).focus();
      await page.keyboard.press("Tab");
      await expect(page.getByLabel("role-name")).toBeFocused();
      await page.getByRole("button", { name: "返回群聊" }).click();
      expect(await page.evaluate(() => {
        const button = document.querySelector(".chat-header button");
        if (!button) return false;
        const rect = button.getBoundingClientRect();
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)?.closest("button") === button;
      })).toBe(true);
      expect(await page.evaluate(() => {
        return [...document.querySelectorAll(".composer-actions button")].every((button) => {
          const rect = button.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return hit === button || button.contains(hit);
        });
      })).toBe(true);

      const checkActiveBounds = async (expected: string) => {
        const res = await page.evaluate((exp) => {
          const el = document.activeElement as HTMLElement | null;
          if (!el || el === document.body) return { ok: false };
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const label = el.getAttribute("aria-label") ?? el.textContent?.trim() ?? "";
          const hasFocusStyle =
            (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) ||
            style.boxShadow !== "none";
          const inViewport =
            rect.width > 0 && rect.height > 0 &&
            rect.left >= 0 && rect.right <= window.innerWidth &&
            rect.top >= 0 && rect.bottom <= window.innerHeight;
          let inScroll = true;
          let parent = el.parentElement;
          while (parent && parent !== document.body && parent !== document.documentElement) {
            const ps = getComputedStyle(parent);
            if (/(auto|scroll|hidden)/.test(`${ps.overflow}${ps.overflowX}${ps.overflowY}`)) {
              const pr = parent.getBoundingClientRect();
              if (rect.left < pr.left - 1 || rect.right > pr.right + 1 ||
                  rect.top < pr.top - 1 || rect.bottom > pr.bottom + 1) {
                inScroll = false;
                break;
              }
            }
            parent = parent.parentElement;
          }
          const ix = Math.min(2, Math.max(0.5, rect.width / 4));
          const iy = Math.min(2, Math.max(0.5, rect.height / 4));
          const pts: Array<[number, number]> = [
            [rect.left + rect.width / 2, rect.top + rect.height / 2],
            [rect.left + ix, rect.top + rect.height / 2],
            [rect.right - ix, rect.top + rect.height / 2],
            [rect.left + rect.width / 2, rect.top + iy],
            [rect.left + rect.width / 2, rect.bottom - iy],
          ];
          const hitAll = pts.every(([x, y]) => {
            const h = document.elementFromPoint(x, y);
            return Boolean(h && (h === el || el.contains(h) || h.contains(el)));
          });
          return {
            ok: (label === exp || label.includes(exp)) && hasFocusStyle && inViewport && inScroll && hitAll,
            label, exp, hasFocusStyle, inViewport, inScroll, hitAll,
          };
        }, expected);
        expect(res, `checkActiveBounds(${expected}) @ ${width}px: ${JSON.stringify(res)}`).toMatchObject({ ok: true });
      };

      const checkElementBounds = async (selector: string) => {
        const res = await page.evaluate((sel) => {
          const el = document.querySelector(sel) as HTMLElement | null;
          if (!el) return { ok: false, reason: "missing" };
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          const rect = el.getBoundingClientRect();
          const inViewport =
            rect.width > 0 && rect.height > 0 &&
            rect.left >= 0 && rect.right <= window.innerWidth &&
            rect.top >= 0 && rect.bottom <= window.innerHeight;
          let inScroll = true;
          let parent = el.parentElement;
          while (parent && parent !== document.body && parent !== document.documentElement) {
            const ps = getComputedStyle(parent);
            if (/(auto|scroll|hidden)/.test(`${ps.overflow}${ps.overflowX}${ps.overflowY}`)) {
              const pr = parent.getBoundingClientRect();
              if (rect.left < pr.left - 1 || rect.right > pr.right + 1 ||
                  rect.top < pr.top - 1 || rect.bottom > pr.bottom + 1) {
                inScroll = false;
                break;
              }
            }
            parent = parent.parentElement;
          }
          const ix = Math.min(2, Math.max(0.5, rect.width / 4));
          const iy = Math.min(2, Math.max(0.5, rect.height / 4));
          const pts: Array<[number, number]> = [
            [rect.left + rect.width / 2, rect.top + rect.height / 2],
            [rect.left + ix, rect.top + rect.height / 2],
            [rect.right - ix, rect.top + rect.height / 2],
            [rect.left + rect.width / 2, rect.top + iy],
            [rect.left + rect.width / 2, rect.bottom - iy],
          ];
          const hitAll = pts.every(([x, y]) => {
            const h = document.elementFromPoint(x, y);
            return Boolean(h && (h === el || el.contains(h) || h.contains(el)));
          });
          return { ok: inViewport && inScroll && hitAll, inViewport, inScroll, hitAll };
        }, selector);
        expect(res, `checkElementBounds(${selector}) @ ${width}px: ${JSON.stringify(res)}`).toMatchObject({ ok: true });
      };

      await page.getByLabel("message-body").fill(`kb-draft-${width}`);
      await page.getByLabel("message-body").focus();
      await checkActiveBounds("message-body");

      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "@ 提及" })).toBeFocused();
      await checkActiveBounds("@ 提及");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("listbox", { name: "mention-candidates" })).toBeVisible();
      await checkElementBounds(".mention-menu");
      await checkElementBounds('.mention-menu li[aria-selected="true"]');
      await page.keyboard.press("ArrowDown");
      await checkElementBounds('.mention-menu li[aria-selected="true"]');
      await page.keyboard.press("Escape");
      await expect(page.getByRole("listbox", { name: "mention-candidates" })).toHaveCount(0);

      await page.getByLabel("message-body").focus();
      await page.keyboard.press("Tab");
      await checkActiveBounds("@ 提及");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("listbox", { name: "mention-candidates" })).toBeVisible();
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("ArrowDown");
      await checkElementBounds('.mention-menu li[aria-selected="true"]');
      await page.keyboard.press("Enter");
      await expect(page.getByRole("listbox", { name: "mention-candidates" })).toHaveCount(0);
      await expect(page.getByLabel("message-body")).toBeFocused();
      await checkActiveBounds("message-body");
      await expect(page.getByLabel("message-body")).toHaveValue(`kb-draft-${width} @Review `);
      await page.keyboard.type("typed");
      await expect(page.getByLabel("message-body")).toHaveValue(`kb-draft-${width} @Review typed`);

      await page.keyboard.press("Tab");
      await checkActiveBounds("@ 提及");
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "添加附件" })).toBeFocused();
      await checkActiveBounds("添加附件");
      const chooserPromise = page.waitForEvent("filechooser");
      await page.keyboard.press("Enter");
      const chooser = await chooserPromise;
      await chooser.setFiles({
        name: `kb-file-${width}-long-attachment-wrapping-verification-target.bin`,
        mimeType: "application/octet-stream",
        buffer: Buffer.from(`kb-bytes-${width}`),
      });
      await expect(page.getByText(new RegExp(`kb-file-${width}`))).toBeVisible();

      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "发送" })).toBeFocused();
      await checkActiveBounds("发送");
      await page.keyboard.press("Enter");
      await expect(page.getByLabel("message-body")).toHaveValue("");
      await expect(page.getByText(`kb-draft-${width} @Review typed`)).toBeVisible();
      const storedAfterKbSend = await page.evaluate(async (expectedBody) => {
        const response = await fetch("/api/state", { headers: { "x-pa-token": "matrix-token" } });
        const doc = await response.json() as { messages: Array<{ body: string; roleId: string; attachments: Array<{ name: string }> }> };
        return doc.messages.find((item) => item.body === expectedBody);
      }, `kb-draft-${width} @Review typed`);
      expect(storedAfterKbSend?.roleId).toBe("review");
      expect(storedAfterKbSend?.attachments[0]?.name).toContain(`kb-file-${width}`);

      await page.getByLabel("message-body").focus();
      await page.keyboard.type(`return-draft-${width}`);
      await page.locator("button.session").focus();
      while (await page.evaluate(() => (document.activeElement?.textContent?.trim() ?? "") !== "群设置")) {
        await page.keyboard.press("Tab");
      }
      await checkActiveBounds("群设置");
      await page.keyboard.press("Enter");
      await expect(page.locator("aside.settings")).toBeVisible();
      await page.getByLabel("role-name").focus();
      await checkActiveBounds("role-name");
      await page.keyboard.press("Shift+Tab");
      await expect(page.getByRole("button", { name: "返回群聊" })).toBeFocused();
      await checkActiveBounds("返回群聊");
      await page.keyboard.press("Enter");
      await expect(page.locator("aside.settings")).toHaveCount(0);
      await page.getByLabel("message-body").focus();
      await checkActiveBounds("message-body");
      await page.keyboard.type("-after");
      await expect(page.getByLabel("message-body")).toHaveValue(`return-draft-${width}-after`);
      await page.getByLabel("message-body").fill("");

      await page.getByLabel("attachment").setInputFiles({
        name: "a-very-long-attachment-name-that-must-wrap-without-overflow.bin",
        mimeType: "application/octet-stream", buffer: Buffer.from("long-name"),
      });
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByLabel("attachment").setInputFiles([]);
    await page.getByRole("button", { name: "群设置" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("viewer")).toBeVisible();
    await page.getByRole("button", { name: "返回群聊" }).focus();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("role-name")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("role-kind")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("role-agent")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "添加角色" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByLabel("viewer")).toBeFocused();
    await page.getByRole("button", { name: "返回群聊" }).click();

    await page.route("**/api/messages", async (route) => {
      const request = route.request();
      const body = request.postDataJSON() as { requestId?: string };
      if (body.requestId) seenRequestIds.push(body.requestId);
      if (seenRequestIds.length === 1) {
        await route.fetch();
        await route.abort();
      } else {
        await route.continue();
      }
    });
    await page.getByLabel("message-body").fill("lost response body");
    await page.getByLabel("attachment").setInputFiles({ name: "same.bin", mimeType: "application/octet-stream", buffer: Buffer.from("first") });
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "发送失败" })).toBeVisible();
    await expect(page.getByLabel("message-body")).toHaveValue("lost response body");
    await page.getByLabel("attachment").setInputFiles({ name: "same.bin", mimeType: "application/octet-stream", buffer: Buffer.from("second") });
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("");
    const messageCount = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "matrix-token" } });
      const doc = await response.json() as { messages: Array<{ body: string }> };
      return doc.messages.filter((item) => item.body === "lost response body").length;
    });
    expect(messageCount).toBe(2);
    expect(new Set(seenRequestIds).size).toBe(2);
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("request failure before the server preserves body, mention and attachment", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "presend-"));
  const store = WorkspaceStore.initialize(project, "Pre-send workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "presend-token", PA_BUILD_DIR: resolve(build), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "presend-token"));
    await page.goto(url);
    let fail = true;
    await page.route("**/api/messages", async (route) => {
      if (fail) await route.abort(); else await route.continue();
    });
    await page.getByLabel("message-body").fill("presend body");
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.getByRole("option", { name: /Implementation/ }).click();
    await expect(page.getByLabel("message-body")).toHaveValue(/@Implementation/);
    await page.getByLabel("attachment").setInputFiles({
      name: "presend.bin", mimeType: "application/octet-stream", buffer: Buffer.from("presend-bytes"),
    });
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "发送失败" })).toBeVisible();
    await expect(page.getByLabel("message-body")).toHaveValue("presend body @Implementation ");
    await expect(page.getByText("附件：presend.bin")).toBeVisible();
    const beforeRetry = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "presend-token" } });
      const doc = await response.json() as { messages: Array<unknown> };
      return doc.messages.length;
    });
    expect(beforeRetry).toBe(0);
    fail = false;
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("");
    const saved = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "presend-token" } });
      const doc = await response.json() as { messages: Array<{ body: string; roleId: string; attachments: Array<{ name: string; mime: string; sha256: string }> }> };
      const message = doc.messages[0];
      const object = await fetch(`/api/objects/${message.attachments[0].sha256}`, {
        headers: { "x-pa-token": "presend-token" },
      });
      return { count: doc.messages.length, message, bytes: [...new Uint8Array(await object.arrayBuffer())] };
    });
    expect(saved.count).toBe(1);
    expect(saved.message.body).toBe("presend body @Implementation ");
    expect(saved.message.roleId).toBe("impl");
    expect(saved.message.attachments[0]).toMatchObject({ name: "presend.bin", mime: "application/octet-stream" });
    expect(saved.bytes).toEqual([...Buffer.from("presend-bytes")]);
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("same content retry after a lost response keeps one request and one message", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "retry-"));
  const store = WorkspaceStore.initialize(project, "Retry workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "retry-token", PA_BUILD_DIR: resolve(build), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
  const ids: string[] = [];
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "retry-token"));
    await page.goto(url);
    await page.route("**/api/messages", async (route) => {
      const body = route.request().postDataJSON() as { requestId?: string };
      if (body.requestId) ids.push(body.requestId);
      if (ids.length === 1) { await route.fetch(); await route.abort(); } else { await route.continue(); }
    });
    await page.getByLabel("message-body").fill("retry same body");
    await page.getByLabel("attachment").setInputFiles({
      name: "retry.bin", mimeType: "application/octet-stream", buffer: Buffer.from("retry-bytes"),
    });
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "发送失败" })).toBeVisible();
    await expect(page.getByLabel("message-body")).toHaveValue("retry same body");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("");
    const count = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "retry-token" } });
      const doc = await response.json() as { messages: Array<{ body: string }> };
      return doc.messages.filter((item) => item.body === "retry same body").length;
    });
    expect(count).toBe(1);
    expect(new Set(ids).size).toBe(1);
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("attachment preprocessing edit is preserved and bytes round-trip", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "preprocess-"));
  const store = WorkspaceStore.initialize(project, "Preprocess workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
  ]);
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "preprocess-token", PA_BUILD_DIR: resolve(build), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
  try {
    await page.addInitScript(() => {
      localStorage.setItem("pa_token", "preprocess-token");
      const original = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function delayed(): Promise<ArrayBuffer> {
        const file = this;
        return new Promise((resolveBuffer) => setTimeout(() => {
          void original.call(file).then(resolveBuffer);
        }, 600));
      };
    });
    await page.goto(url);
    await page.getByLabel("message-body").fill("attachment body");
    await page.getByLabel("attachment").setInputFiles({
      name: "evidence.bin", mimeType: "application/octet-stream", buffer: Buffer.from("original-bytes"),
    });
    await page.getByRole("button", { name: "发送" }).click();
    await page.getByLabel("message-body").fill("new draft during preprocessing");
    await expect(page.getByLabel("message-body")).toHaveValue("new draft during preprocessing", { timeout: 5_000 });
    await page.getByLabel("attachment").setInputFiles({
      name: "new.bin", mimeType: "application/octet-stream", buffer: Buffer.from("new-bytes"),
    });
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByRole("button", { name: "返回群聊" }).click();
    await page.waitForTimeout(900);
    await expect(page.getByLabel("message-body")).toHaveValue("new draft during preprocessing");
    await expect(page.getByText("附件：new.bin")).toBeVisible();
    const result = await page.evaluate(async () => {
      const stateResponse = await fetch("/api/state", { headers: { "x-pa-token": "preprocess-token" } });
      const state = await stateResponse.json() as { messages: Array<{ body: string; attachments: Array<{ sha256: string }> }> };
      const message = state.messages.find((item) => item.body === "attachment body");
      if (!message) return null;
      const object = await fetch(`/api/objects/${message.attachments[0].sha256}`, { headers: { "x-pa-token": "preprocess-token" } });
      const bytes = new Uint8Array(await object.arrayBuffer());
      return { sha: message.attachments[0].sha256, bytes: [...bytes] };
    });
    expect(result?.bytes).toEqual([...Buffer.from("original-bytes")]);
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("");
    await expect(page.getByText("附件：new.bin")).toHaveCount(0);
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("a delayed owner refresh cannot overwrite a newly selected role view", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "interleave-"));
  const store = WorkspaceStore.initialize(project, "Interleave workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
    { id: "review-private", name: "Review private", kind: "review" },
  ]);
  store.sendMessage({ roleId: "review", author: "private-author", body: "private only", audience: ["review-private"] });
  store.sendMessage({ roleId: "review", author: "review-author", body: "review only", audience: ["review"] });
  store.sendMessage({ roleId: "review", author: "public-author", body: "public visible" });
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "interleave-token", PA_BUILD_DIR: resolve(build), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
  try {
    await page.addInitScript(() => {
      localStorage.setItem("pa_token", "interleave-token");
      const marker = { sentinel: false, parsed: [] as string[] };
      const originalJson = Response.prototype.json;
      Response.prototype.json = function trackedJson(this: Response) {
        return originalJson.call(this).then((value) => {
          marker.parsed.push(this.url);
          return value;
        });
      };
      new MutationObserver(() => {
        if (document.body.innerText.includes("stale owner sentinel")) marker.sentinel = true;
      }).observe(document, { subtree: true, childList: true, characterData: true });
      (window as unknown as { __sentinelSeen: () => boolean }).__sentinelSeen = () => marker.sentinel;
      (window as unknown as { __parsed: () => string[] }).__parsed = () => marker.parsed;
    });
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "Interleave workspace" })).toBeVisible();
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>((release) => { releaseOwner = release; });
    let ownerHit = false;
    let ownerCompleted = false;
    await page.route("**/api/state", async (route) => {
      if (!route.request().url().includes("roleId=")) {
        ownerHit = true;
        await ownerGate;
        const response = await route.fetch();
        const data = await response.json() as { messages: Array<Record<string, unknown>> };
        data.messages.push({ id: "stale-owner-sentinel", author: "user",
          body: "stale owner sentinel", roleId: "", attachments: [] });
        await route.fulfill({ response, json: data });
        ownerCompleted = true;
      } else {
        await route.continue();
      }
    });
    await page.getByLabel("message-body").fill("interleave message");
    await page.getByRole("button", { name: "发送" }).click();
    await expect.poll(() => ownerHit, { timeout: 5_000 }).toBe(true);
    await page.getByRole("button", { name: "群设置" }).click();
    await page.getByLabel("viewer").selectOption({ label: "Review（角色会话）" });
    await page.getByRole("button", { name: "返回群聊" }).click();
    await expect(page.getByText("review only")).toBeVisible();
    await expect(page.getByText("private only")).toHaveCount(0);
    const ownerParsedBefore = await page.evaluate(() => (window as unknown as { __parsed: () => string[] }).__parsed()
      .filter((url) => url.includes("/api/state") && !url.includes("roleId=")).length);
    releaseOwner();
    await page.waitForFunction((count) => (window as unknown as { __parsed: () => string[] }).__parsed()
      .filter((url) => url.includes("/api/state") && !url.includes("roleId=")).length > count, ownerParsedBefore);
    await expect.poll(() => ownerCompleted, { timeout: 5_000 }).toBe(true);
    await page.evaluate(() => new Promise<void>((resolveFrame) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()));
    }));
    expect(await page.evaluate(() => (window as unknown as { __sentinelSeen: () => boolean }).__sentinelSeen())).toBe(false);
    await expect(page.getByText("review only")).toBeVisible();
    await expect(page.getByText("private only")).toHaveCount(0);
    await page.getByRole("button", { name: "群设置" }).click();
    await expect(page.getByLabel("viewer")).toHaveValue("review");
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("mention-only edit during attachment preprocessing is preserved", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "mention-preprocess-"));
  const store = WorkspaceStore.initialize(project, "Mention workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
  ]);
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "mention-token", PA_BUILD_DIR: resolve(build), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
  try {
    await page.addInitScript(() => {
      localStorage.setItem("pa_token", "mention-token");
      const original = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function gated(): Promise<ArrayBuffer> {
        const file = this;
        return new Promise((resolveBuffer) => {
          (window as unknown as { __releaseRead: () => void; __readPending: boolean }).__readPending = true;
          (window as unknown as { __releaseRead: () => void }).__releaseRead = () => {
            (window as unknown as { __readPending: boolean }).__readPending = false;
            void original.call(file).then(resolveBuffer);
          };
        });
      };
    });
    await page.goto(url);
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.getByRole("option", { name: /Implementation/ }).click();
    await page.getByLabel("message-body").press(" ");
    await page.getByLabel("attachment").setInputFiles({
      name: "mention.bin", mimeType: "application/octet-stream", buffer: Buffer.from("mention-bytes"),
    });
    await page.getByRole("button", { name: "发送" }).click();
    await page.waitForFunction(() => (window as unknown as { __readPending?: boolean }).__readPending === true);
    await page.getByLabel("message-body").fill("");
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.getByRole("option", { name: /Review/ }).click();
    await expect(page.getByLabel("message-body")).toHaveValue("@Review ");
    await expect(page.getByText("附件：mention.bin")).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseRead?: () => void }).__releaseRead?.());
    await expect(page.getByText("已保存；Agent 未连接，未投递。")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByLabel("message-body")).toHaveValue("@Review ");
    await page.getByRole("button", { name: "发送" }).click();
    await page.waitForFunction(() => (window as unknown as { __readPending?: boolean }).__readPending === true);
    await page.evaluate(() => (window as unknown as { __releaseRead?: () => void }).__releaseRead?.());
    await expect(page.getByLabel("message-body")).toHaveValue("", { timeout: 5_000 });
    const lastRole = await page.evaluate(async () => {
      const response = await fetch("/api/state", { headers: { "x-pa-token": "mention-token" } });
      const doc = await response.json() as { messages: Array<{ roleId: string; body: string }> };
      return doc.messages;
    });
    expect(lastRole?.length).toBe(2);
    expect(lastRole?.at(-1)?.roleId).toBe("review");
    expect(lastRole?.at(-1)?.body).toContain("@Review");
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});

test("group chat keeps authors, mentions and settings state", async ({ page }) => {
  const configured = process.env.PA_TEST_ROOT;
  const build = process.env.PA_BUILD_DIR;
  if (!configured || !build) throw new Error("PA_TEST_ROOT and PA_BUILD_DIR are required");
  const project = mkdtempSync(join(resolve(configured), "chat-"));
  const store = WorkspaceStore.initialize(project, "Group workspace", [
    { id: "impl", name: "Implementation", kind: "implementation" },
    { id: "review", name: "Review", kind: "review" },
    { id: "role-impl", name: "Agent", kind: "implementation" },
    { id: "role-review", name: "Agent", kind: "review" },
  ]);
  store.sendMessage({ roleId: "impl", author: "user", body: "hello <b>text</b>" });
  store.sendMessage({ roleId: "review", author: "review", body: "review reply" });
  store.sendMessage({ roleId: "review", author: "Alice", body: "historical author" });
  store.sendMessage({ roleId: "review", author: "private-author", body: "restricted attachment",
    audience: ["review-private"], attachments: [{ name: "snapshot.txt", mime: "text/plain",
      bytes: new TextEncoder().encode("snapshot-bytes") }] });
  const before = store.listMessages().map((message) => ({
    id: message.id, author: message.author, body: message.body, roleId: message.roleId,
    createdAt: message.createdAt, attachments: message.attachments,
  }));
  const beforeRows = store.db.prepare(
    "SELECT id, author, body, role_id, audience, created_at FROM messages ORDER BY created_at, id",
  ).all();
  const beforeObjects = new Map<string, number[]>();
  for (const message of store.listMessages()) {
    for (const attachment of message.attachments) {
      beforeObjects.set(attachment.sha256, [...store.readAttachment(attachment.sha256)]);
    }
  }
  store.close();
  const child = spawn(process.execPath, ["apps/local-server/main.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PA_SESSION_TOKEN: "chat-token", PA_BUILD_DIR: resolve(build), PA_PROJECT_ROOT: project },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const url = await new Promise<string>((resolveUrl, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      try {
        const line = JSON.parse(buffer.split(/\r?\n/)[0]) as { url?: string };
        if (line.url) resolveUrl(line.url);
      } catch { /* wait */ }
    });
    child.on("error", reject);
    setTimeout(() => reject(new Error("main did not announce URL")), 10_000);
  });
  try {
    await page.addInitScript(() => localStorage.setItem("pa_token", "chat-token"));
    await page.goto(url);
    await expect(page.getByRole("heading", { name: "Group workspace" })).toBeVisible();
    await expect(page.getByText("hello <b>text</b>")).toBeVisible();
    await expect(page.getByText("review reply")).toBeVisible();
    await expect(page.locator("article.message.right")).toHaveCount(1);
    await expect(page.locator("article.message.left")).toHaveCount(3);
    await expect(page.getByText("Alice")).toBeVisible();
    await expect(page.getByText("Review · review").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "添加附件" })).toBeVisible();
    await page.setViewportSize({ width: 320, height: 720 });
    await page.getByRole("button", { name: "群设置" }).click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(overflow).toBe(true);
    await page.getByRole("button", { name: "返回群聊" }).click();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByLabel("message-body").fill("@");
    await expect(page.getByRole("listbox", { name: "mention-candidates" })).toBeVisible();
    await page.getByRole("option", { name: /Implementation/ }).click();
    await page.getByRole("button", { name: "@ 提及" }).click();
    await page.getByRole("option", { name: /Review/ }).click();
    await page.getByLabel("message-body").fill("@Implementation @Review 请一起看");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByText("@Implementation @Review 请一起看")).toBeVisible();
    await expect(page.getByLabel("message-body")).toHaveValue("");
    await page.getByLabel("message-body").fill("second message");
    await page.getByRole("button", { name: "发送" }).click();
    await expect(page.getByText("second message")).toBeVisible();
    await page.getByRole("button", { name: "群设置" }).click();
    await expect(page.getByText("Run 成功不等于任务已验收")).toBeVisible();
    await page.getByRole("button", { name: "返回群聊" }).click();
    await expect(page.getByLabel("message-body")).toBeVisible();
    const reopened = WorkspaceStore.open(project);
    const after = reopened.listMessages();
    for (const original of before) {
      const match = after.find((message) => message.id === original.id);
      expect(match).toMatchObject(original);
    }
    const beforeIds = new Set(beforeRows.map((row) => (row as { id: string }).id));
    expect(reopened.db.prepare(
      "SELECT id, author, body, role_id, audience, created_at FROM messages ORDER BY created_at, id",
    ).all().filter((row) => beforeIds.has((row as { id: string }).id))).toEqual(beforeRows);
    for (const [sha, bytes] of beforeObjects) {
      expect([...reopened.readAttachment(sha)]).toEqual(bytes);
    }
    reopened.close();
  } finally {
    child.kill();
    try { rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* scratch */ }
  }
});
