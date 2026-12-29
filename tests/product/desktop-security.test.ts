import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTempTestDir } from "./test-root.ts";

const require = createRequire(import.meta.url);
const {
  isAllowedNavigationUrl,
  validateIpcSender,
  validatePickDirectoryRequest,
  resolveDroppedProject,
  validateDraftReadRequest,
  validateDraftWriteRequest,
  validateDraftScope,
  validateRecentRecordRequest,
  validateMessageMarksScope,
  validateInboxScope,
} = require("../../apps/desktop/main.cjs");
const { DesktopServiceHost, verifyPackagedResources, sha256File } = require("../../apps/desktop/service-host.cjs");
const { createBuildConfig, desktopIdentity } = require("../../apps/desktop/build-config.cjs");
const {
  DesktopCredentialsStore,
  CREDENTIALS_FILENAME,
  validateCredentialSaveRequest,
  validateCredentialClearRequest,
} = require("../../apps/desktop/credentials-store.cjs");

test("desktop parked drafts are owner-only, reject malformed records and roll back both slots atomically", () => {
  const { DesktopStateStore, makeDraftKey } = require("../../apps/desktop/state-store.cjs");
  const root = createTempTestDir("parked-draft-");
  try {
    const store = new DesktopStateStore(root);
    const scope = { workspaceRoot: root, projectId: "alpha", viewer: "owner", conversationId: "A" };
    const parked = { body: "保存", intent: "plan", selectedRoleIds: [], hadAttachments: true,
      attachmentDescriptions: [{ name: "a.txt", size: 3 }] };
    const write = { ...scope, expectedRevision: 0, body: "正在编辑", parked };
    assert.equal(store.writeDraft({ ...write, viewer: "review" }).ok, false);
    for (const patch of [{ intent: "bogus" }, { workTaskId: [] }, { selectedRoleIds: [false] },
        { attachmentDescriptions: [{ name: "x", size: -1 }] }, { hadAttachments: false },
        { body: "文".repeat(180_000) }, { caret: { start: 1, end: 3, backward: true } }]) {
      assert.equal(store.writeDraft({ ...write, parked: { ...parked, ...patch } }).ok, false);
    }
    const result = store.writeDraft({ ...write, parked: { ...parked, viewer: "member", revision: 90,
      conversationId: "B", parked, attachmentDescriptions: [{ name: "a.txt", size: 3, data: "bytes" }] } });
    assert.deepEqual(result.data.parked, parked);
    assert.equal(store.readDraft({ ...scope, conversationId: "B" }).data.parked, undefined);
    assert.equal(store.readDraft({ ...scope, viewer: "member" }).data.parked, undefined);
    assert.equal(store.writeDraft({ ...write, parked: null }).code, "DESKTOP_STATE_CONFLICT");
    const legacyWrite = { ...scope, expectedRevision: 1, body: "旧窗口" };
    assert.deepEqual(store.writeDraft(legacyWrite).data.parked, parked);
    const clear = { ...scope, expectedRevision: 2, body: "", parked: null };
    store.persistAtomic = () => ({ ok: false });
    assert.equal(store.writeDraft(clear).ok, false);
    assert.equal(store.readDraft(scope).data.body, "旧窗口");
    assert.deepEqual(store.readDraft(scope).data.parked, parked);
    const saved = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
    const key = makeDraftKey(root, "alpha", "owner", "A");
    saved.drafts[key].parked.intent = "broken";
    const damaged = JSON.stringify(saved);
    fs.writeFileSync(store.filePath, damaged);
    const reopened = new DesktopStateStore(root);
    assert.equal(reopened.readDraft(scope).ok, false);
    assert.equal(reopened.writeDraft(clear).ok, false);
    assert.equal(fs.readFileSync(store.filePath, "utf8"), damaged);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("desktop message marks store only ids, bind to the open project and survive a restart", () => {
  const { DesktopStateStore } = require("../../apps/desktop/state-store.cjs");
  const tmp = createTempTestDir("message-marks-");
  try {
    const store = new DesktopStateStore(tmp);
    const root = path.join(tmp, "project");
    fs.mkdirSync(root);
    const scope = { workspaceRoot: root, projectId: "alpha", viewer: "owner", conversationId: "first" };
    const binding = { ok: true, bound: true, root, projectId: "alpha", workspaceMode: "read-write" };
    const ids = [randomUUID(), randomUUID()];
    const valid = validateMessageMarksScope({ ...scope, ids }, binding);
    assert.ok(valid.ok);
    assert.equal(validateMessageMarksScope({ ...scope, body: "private" }, binding).ok, false);
    for (const change of [{ conversationId: undefined }, { conversationId: "../" }, { viewer: "?" }]) {
      assert.equal(validateMessageMarksScope({ ...scope, ...change }, binding).ok, false);
    }
    for (const change of [{ bound: false }, { root: tmp }, { projectId: "beta" }, { workspaceMode: "restored-read-only" }]) {
      assert.equal(validateMessageMarksScope(scope, { ...binding, ...change }).ok, false);
    }
    assert.ok(store.messageMarks(valid).ok);
    assert.ok(store.conversationMarks({ ...scope, marks: { pins: ["first"], seen: [["first", 3]] } }).ok);
    for (const invalid of [[ids[0], ids[0]], ["private"], [null], Array.from({ length: 101 }, () => randomUUID())]) {
      assert.equal(store.messageMarks({ ...scope, ids: invalid }).ok, false);
    }
    const saved = JSON.parse(fs.readFileSync(store.filePath, "utf8")).messageMarks;
    assert.deepEqual(Object.values(saved), [ids]);
    assert.match(Object.keys(saved)[0], /^[a-f0-9]{64}$/);
    const reopened = new DesktopStateStore(tmp);
    assert.deepEqual(reopened.messageMarks(scope).ids, ids);
    for (const change of [{ viewer: "someone" }, { conversationId: "default" }, { projectId: "beta" }, { workspaceRoot: tmp }]) {
      assert.deepEqual(reopened.messageMarks({ ...scope, ...change }).ids, []);
    }
    reopened.persistAtomic = () => ({ ok: false });
    assert.equal(reopened.messageMarks({ ...scope, ids: [] }).ok, false);
    assert.deepEqual(reopened.messageMarks(scope).ids, ids);
    assert.ok(store.messageMarks({ ...scope, ids: [] }).ok);
    assert.deepEqual(new DesktopStateStore(tmp).messageMarks(scope).ids, []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("desktop inbox changes bind to the writable owner, reject free text and roll back independently", () => {
  const { DesktopStateStore } = require("../../apps/desktop/state-store.cjs");
  const tmp = createTempTestDir("desktop-inbox-");
  try {
    const root = path.join(tmp, "private-project");
    fs.mkdirSync(root);
    const scope = { workspaceRoot: root, projectId: "alpha", viewer: "owner" };
    const binding = { ok: true, bound: true, root, projectId: "alpha", workspaceMode: "read-write" };
    const change = { key: "a".repeat(16), until: Date.now() + 3_600_000 };
    const valid = validateInboxScope({ ...scope, change }, binding);
    assert.ok(valid.ok && validateInboxScope(scope, binding).ok);
    for (const patch of [{ viewer: "member" }, { text: "private" }, { conversationId: "other" }]) {
      assert.equal(validateInboxScope({ ...scope, ...patch }, binding).ok, false);
    }
    for (const patch of [{ bound: false }, { root: tmp }, { projectId: "beta" }, { readOnly: true },
      { workspaceMode: "restored-read-only" }]) {
      assert.equal(validateInboxScope(scope, { ...binding, ...patch }).ok, false);
    }
    const store = new DesktopStateStore(tmp);
    for (const invalid of [null, [], {}, { ...change, key: "path/file" }, { ...change, body: "private" },
      { ...change, until: "today" }, { ...change, until: -1 }, { ...change, until: Date.now() + 2 * 86400000 }]) {
      assert.equal(validateInboxScope({ ...scope, change: invalid }, binding).ok, false);
      assert.equal(store.inbox({ ...scope, change: invalid }).ok, false);
    }
    assert.ok(store.writeDraft({ ...scope, expectedRevision: 0, body: "existing draft" }).ok);
    assert.ok(store.awaySummary({ ...scope, summary: { seen: [], pending: [] } }).ok);
    const before = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
    assert.ok(store.inbox(valid).ok);
    const other = { ...change, key: "b".repeat(16) };
    assert.ok(store.inbox({ ...scope, change: other }).ok);
    const saved = JSON.parse(fs.readFileSync(store.filePath, "utf8"));
    const { inbox, ...untouched } = saved;
    assert.deepEqual(untouched, before);
    assert.match(Object.keys(inbox)[0], /^[a-f0-9]{64}$/);
    const expected = { [change.key]: change.until, [other.key]: other.until };
    assert.deepEqual(Object.values(inbox), [expected]);
    const reopened = new DesktopStateStore(tmp);
    assert.deepEqual(reopened.inbox(scope).entries, expected);
    assert.equal(reopened.inbox({ ...scope, viewer: "member" }).ok, false);
    for (const patch of [{ projectId: "beta" }, { workspaceRoot: tmp }]) {
      assert.deepEqual(reopened.inbox({ ...scope, ...patch }).entries, {});
    }
    const restore = { ...scope, change: { key: change.key, until: null } };
    reopened.persistAtomic = () => ({ ok: false });
    assert.equal(reopened.inbox(restore).ok, false);
    assert.deepEqual(reopened.inbox(scope).entries, expected);
    assert.ok(store.inbox(restore).ok);
    assert.deepEqual(new DesktopStateStore(tmp).inbox(scope).entries, { [other.key]: other.until });
    const scopeKey = Object.keys(inbox)[0];
    inbox[scopeKey] = { [other.key]: other.until, [change.key]: 1, "private/path": change.until };
    fs.writeFileSync(store.filePath, JSON.stringify(saved));
    const cleaned = new DesktopStateStore(tmp);
    assert.deepEqual(cleaned.inbox(scope).entries, { [other.key]: other.until });
    assert.ok(cleaned.inbox({ ...scope, change: { ...other, until: null } }).ok);
    assert.deepEqual(new DesktopStateStore(tmp).inbox(scope).entries, {});
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("daily preview has a separate desktop identity only when both preview flags are enabled", () => {
  const normal = desktopIdentity({});
  const preview = desktopIdentity({ PA_TRIAL_BUILD: "1" });
  const daily = desktopIdentity({ PA_TRIAL_BUILD: "1", PA_DAILY_PREVIEW: "1" });
  assert.deepEqual(desktopIdentity({ PA_DAILY_PREVIEW: "1" }), normal);
  assert.equal(normal.productName, "Personal AI Organization");
  assert.equal(preview.productName, "Atelier Preview");
  assert.equal(preview.packageName, "atelier-preview");
  assert.equal(daily.productName, "Atelier Daily");
  assert.equal(daily.packageName, "atelier-daily");
  assert.equal(new Set([normal.appId, preview.appId, daily.appId]).size, 3);
  for (const identity of [normal, preview, daily]) {
    const config = createBuildConfig({ outputRoot: "out", stagingRoot: "stage", identity });
    assert.equal(config.productName, identity.productName);
    assert.equal(config.win.executableName, identity.productName);
    assert.equal(config.appId, identity.appId);
  }
});

test("navigation guard allows only exact loopback service origin and rejects remote or file URLs", () => {
  const origin = "http://127.0.0.1:43210";
  assert.equal(isAllowedNavigationUrl("http://127.0.0.1:43210/", origin), true);
  assert.equal(isAllowedNavigationUrl("http://127.0.0.1:43210/index.html", origin), true);
  assert.equal(isAllowedNavigationUrl("http://127.0.0.1:9999/", origin), false);
  assert.equal(isAllowedNavigationUrl("https://example.com/", origin), false);
  assert.equal(isAllowedNavigationUrl("file:///C:/Windows/win.ini", origin), false);
  assert.equal(isAllowedNavigationUrl("javascript:alert(1)", origin), false);
});

test("desktop accepts a verified local project folder only while unbound and never initializes rejected paths",
  { skip: process.platform !== "win32" }, async t => {
    const base = createTempTestDir("desktop-project-drop-");
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const folder = path.join(base, "中文 项目");
    const link = path.join(base, "junction");
    const file = path.join(base, "readme.txt");
    fs.mkdirSync(folder);
    fs.writeFileSync(file, "sample");
    fs.symlinkSync(folder, link, "junction");
    const unbound = { queryWorkspaceBinding: async () => ({ ok: true, bound: false }) };
    for (const input of [undefined, [folder], { path: folder }, "", "  ", ".", "file:///D:/projects",
      "https://example.invalid", "\\\\example.invalid\\projects", "\\\\?\\C:\\folder", path.parse(folder).root,
      folder + "\\..", file, link, path.join(base, "missing")]) {
      assert.equal((await resolveDroppedProject(input, unbound)).ok, false);
    }
    const bound = { queryWorkspaceBinding: async () => ({ ok: true, bound: true }) };
    assert.equal((await resolveDroppedProject(folder, bound)).ok, false);
    assert.deepEqual(await resolveDroppedProject(folder, unbound), { ok: true, path: fs.realpathSync.native(folder) });
    assert.deepEqual(fs.readdirSync(folder), []);
    assert.equal(fs.existsSync(path.join(base, "missing")), false);
  });

test("Windows drive checks reject timeouts and recheck even previously accepted drives",
  { skip: process.platform !== "win32" }, async t => {
    const folder = createTempTestDir("drive-probe-");
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const unbound = { queryWorkspaceBinding: async () => ({ ok: true, bound: false }) };
    const answers = ["Fixed", "Network", "timeout", "Unknown"];
    t.mock.method(require("node:child_process"), "execFile",
      (_program: string, _args: string[], _options: unknown, complete: (error: unknown, output: string) => void) => {
        const result = answers.shift();
        if (result === "timeout") complete({ killed: true }, "Fixed");
        else complete(null, result ?? "");
      });
    assert.equal((await resolveDroppedProject(folder, unbound)).ok, true);
    const network = await resolveDroppedProject(folder, unbound);
    assert.equal(network.ok, false);
    const timeout = await resolveDroppedProject(folder, unbound);
    assert.equal(timeout.ok, false);
    assert.equal(timeout.code, "DESKTOP_DRIVE_TIMEOUT");
    assert.notEqual(timeout.message, network.message);
    assert.equal((await resolveDroppedProject(folder, unbound)).ok, false);
    assert.deepEqual(answers, []);
  });

test("desktop reload binds encrypted key to the saved endpoint, never falls back on address change or clear", async t => {
  const root = createTempTestDir("desktop-paired-key-");
  const backend = "deepseek-api";
  const baseUrl = "https://127.0.0.1:50921";
  const apiKey = "fake-key-5134";
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  };
  const open = () => new DesktopCredentialsStore({ dataRoot: root, safeStorage });
  const settings = open();
  assert.equal(settings.save({ backend, apiKey, baseUrl }).ok, true);
  assert.equal(settings.save({ backend, baseUrl: null }).ok, false);
  assert.equal(settings.save({ backend, baseUrl: "http://localhost:5000" }).ok, false);
  assert.equal(settings.save({ backend, baseUrl: baseUrl + "/" }).ok, true);
  const host = new DesktopServiceHost({
    isPackaged: false, nodeExecutable: process.execPath, serverRoot: process.cwd(), webDistDir: root,
    extraEnv: { PA_DESKTOP_DATA_ROOT: root, PA_AUTO_DISCOVER_BACKENDS: "0", PA_AUTO_ENABLE_TAILSCALE: "0",
      DEEPSEEK_API_KEY: "", DEEPSEEK_API_BASE_URL: "https://other.invalid", OPENAI_API_KEY: "" },
    resolveCredentials: () => open().resolveEnvOverrides(),
  });
  t.after(async () => {
    await host.stop({ force: true, timeoutMs: 5_000 });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const started = await host.start();
  assert.equal(started.ok, true, started.message);
  assert(!host.child.spawnargs.join(" ").includes(apiKey));
  const request = async (url: string, method = "GET", body?: object, expected = 200) => {
    const res = await fetch(started.localUrl + url, {
      method, headers: { "x-pa-token": started.sessionToken, origin: started.localUrl, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await res.json();
    assert.equal(res.status, expected, JSON.stringify(result).slice(0, 240));
    assert(!JSON.stringify(result).includes(apiKey));
    return result;
  };
  const endpoint = "/api/backends/credentials";
  await request("/api/workspace", "POST", { path: path.join(root, "project") }, 201);
  assert.equal((await request(endpoint)).credentials[backend].baseUrl, baseUrl);
  const ready = async () => (await request("/api/delegations")).providers
    .find((cfg: { backendId: string }) => cfg.backendId === backend).available;
  assert.equal(await ready(), true);
  await request(endpoint, "POST", { backend, baseUrl: null }, 400);
  await request(endpoint, "POST", { backend, baseUrl: "http://localhost:5000" }, 400);
  const saved = await request(endpoint, "POST", { backend, baseUrl: null, apiKey: "new-fake-4121" });
  assert.equal(saved.credentials[backend].baseUrl, null);
  assert.equal(await ready(), true);
  await request(endpoint + "/" + backend, "DELETE");
  assert.equal(await ready(), false);
  const file = path.join(root, CREDENTIALS_FILENAME);
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  disk.entries[backend].baseUrl = "http://localhost:6000";
  fs.writeFileSync(file, JSON.stringify(disk));
  assert.deepEqual(open().resolveEnvOverrides().env, {});
});

test("IPC sender guard accepts trusted main frame and rejects subframes, wrong windows, and untrusted origins", () => {
  const origin = "http://127.0.0.1:43210";
  const mainFrame = { url: "http://127.0.0.1:43210/" };
  const subFrame = { url: "http://127.0.0.1:43210/iframe.html" };
  const remoteFrame = { url: "https://evil.example/" };
  const webContents = { mainFrame };
  const mainWindow = { webContents, isDestroyed: () => false };

  // Valid main frame
  assert.equal(validateIpcSender({ sender: webContents, senderFrame: mainFrame }, mainWindow, origin).ok, true);

  // Subframe rejected
  const subRes = validateIpcSender({ sender: webContents, senderFrame: subFrame }, mainWindow, origin);
  assert.equal(subRes.ok, false);
  assert.equal(subRes.code, "DESKTOP_INVALID_SENDER");

  // Remote origin rejected
  const remoteRes = validateIpcSender({ sender: webContents, senderFrame: remoteFrame }, mainWindow, origin);
  assert.equal(remoteRes.ok, false);
  assert.equal(remoteRes.code, "DESKTOP_INVALID_SENDER");

  // Unknown sender rejected
  const otherSender = validateIpcSender({ sender: {}, senderFrame: mainFrame }, mainWindow, origin);
  assert.equal(otherSender.ok, false);
  assert.equal(otherSender.code, "DESKTOP_INVALID_SENDER");
});

test("IPC payload validators reject path traversal, relative paths, missing expectedRevision, and mismatched/read-only workspace bindings", () => {
  assert.equal(validatePickDirectoryRequest({ purpose: "project" }).ok, true);
  assert.equal(validatePickDirectoryRequest({ purpose: "backup" }).ok, true);
  assert.equal(validatePickDirectoryRequest({ purpose: "restore" }).ok, true);
  assert.equal(validatePickDirectoryRequest({ purpose: "shell" }).ok, false);

  const absRoot = path.resolve(".");
  assert.equal(validateDraftReadRequest({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner" }).ok, true);
  assert.equal(validateDraftReadRequest({ workspaceRoot: "relative/dir", projectId: "proj-123", viewer: "owner" }).ok, false);
  assert.equal(validateDraftReadRequest({ projectId: "proj-123", viewer: "owner" }).ok, false);
  assert.equal(validateDraftReadRequest({ workspaceRoot: absRoot, projectId: "../escape", viewer: "owner" }).ok, false);
  assert.equal(validateDraftReadRequest({ workspaceRoot: absRoot, projectId: "a/b", viewer: "owner" }).ok, false);

  assert.equal(validateDraftWriteRequest({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner", expectedRevision: 0 }).ok, true);
  assert.equal(validateDraftWriteRequest({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner" }).ok, false);
  assert.equal(validateDraftWriteRequest({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner", expectedRevision: -1 }).ok, false);
  assert.equal(validateDraftWriteRequest({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner", expectedRevision: "0" }).ok, false);

  // Authoritative workspace binding enforcement (DESK-F02)
  const binding = {
    ok: true,
    bound: true,
    root: absRoot,
    projectId: "proj-123",
    workspaceMode: "read-write",
    readOnly: false,
  };
  const equivRoot = `${absRoot.toLowerCase().replaceAll("\\", "/")}/`;
  assert.equal(validateDraftScope({ workspaceRoot: equivRoot, projectId: "proj-123", viewer: "owner" }, binding, { write: false }).ok, true);
  assert.equal(validateDraftScope({ workspaceRoot: equivRoot, projectId: "proj-123", viewer: "owner", expectedRevision: 0 }, binding, { write: true }).ok, true);

  // Prefix-like sibling directory must be rejected (canonical equality, not startsWith)
  const siblingMismatch = validateDraftScope({ workspaceRoot: `${absRoot}-other`, projectId: "proj-123", viewer: "owner" }, binding, { write: false });
  assert.equal(siblingMismatch.ok, false);
  assert.equal(siblingMismatch.code, "DESKTOP_WORKSPACE_MISMATCH");

  // Mismatched projectId rejected
  const projMismatch = validateDraftScope({ workspaceRoot: absRoot, projectId: "proj-999", viewer: "owner" }, binding, { write: false });
  assert.equal(projMismatch.ok, false);
  assert.equal(projMismatch.code, "DESKTOP_WORKSPACE_MISMATCH");

  // Unbound workspace rejected
  const unbound = validateDraftScope({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner" }, { ok: true, bound: false, root: null, projectId: null }, { write: false });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, "DESKTOP_WORKSPACE_UNBOUND");

  // Read-only restored workspace rejects write, allows read
  const roBinding = { ...binding, workspaceMode: "restored-read-only", readOnly: true };
  assert.equal(validateDraftScope({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner" }, roBinding, { write: false }).ok, true);
  const roWrite = validateDraftScope({ workspaceRoot: absRoot, projectId: "proj-123", viewer: "owner", expectedRevision: 0 }, roBinding, { write: true });
  assert.equal(roWrite.ok, false);
  assert.equal(roWrite.code, "DESKTOP_READ_ONLY");

  assert.equal(validateRecentRecordRequest({ path: "relative/path" }).ok, false);
  assert.equal(validateRecentRecordRequest({ path: "C:\\ok\0evil" }).ok, false);
  assert.equal(validateRecentRecordRequest({ path: absRoot, name: "demo" }).ok, true);
});

test("verifyPackagedResources rejects missing files and tampered hashes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-res-check-"));
  try {
    const fileA = path.join(tmp, "runtime", "node.exe");
    fs.mkdirSync(path.dirname(fileA), { recursive: true });
    fs.writeFileSync(fileA, "fake-node-binary", "utf8");
    const goodHash = sha256File(fileA);

    fs.writeFileSync(
      path.join(tmp, "resource-manifest.json"),
      JSON.stringify({
        requiredChecks: [{ relativePath: "runtime/node.exe", sha256: goodHash }],
      }),
      "utf8",
    );
    assert.equal(verifyPackagedResources(tmp).ok, true);

    // Tamper file -> must reject
    fs.writeFileSync(fileA, "tampered-binary", "utf8");
    const tampered = verifyPackagedResources(tmp);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, "DESKTOP_RESOURCE_HASH_MISMATCH");

    // Delete file -> must reject
    fs.unlinkSync(fileA);
    const missing = verifyPackagedResources(tmp);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "DESKTOP_RESOURCE_MISSING");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DesktopCredentialsStore encrypts keys at rest, masks status, and refuses persistence when safeStorage is unavailable", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cred-store-"));
  const rawSecret = "sk-desktop-super-secret-7a8b";
  // Simple reversible XOR mock for Electron safeStorage
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(Buffer.from(plain, "utf8").map((b) => b ^ 0x5a)),
    decryptString: (buf: Buffer) => Buffer.from(buf.map((b) => b ^ 0x5a)).toString("utf8"),
  };

  try {
    const store = new DesktopCredentialsStore({ dataRoot: tmp, safeStorage: mockSafeStorage });
    const saved = store.save({
      backend: "openai-api",
      apiKey: rawSecret,
      baseUrl: "https://proxy.example.com/v1/",
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.encryptionAvailable, true);
    assert.equal(saved.credentials["openai-api"].configured, true);
    assert.equal(saved.credentials["openai-api"].maskedKey, "sk-***7a8b");
    assert.equal(saved.credentials["openai-api"].baseUrl, "https://proxy.example.com/v1");
    assert.equal(JSON.stringify(saved).includes(rawSecret), false, "status output must never leak raw key");

    // Disk file must exist and must NOT contain plaintext secret
    const encFile = path.join(tmp, CREDENTIALS_FILENAME);
    assert.equal(fs.existsSync(encFile), true);
    const diskContent = fs.readFileSync(encFile, "utf8");
    assert.equal(diskContent.includes(rawSecret), false, "encrypted file on disk must never contain plaintext key");

    // Reload from disk in a fresh instance and verify round-trip env overrides
    const reloaded = new DesktopCredentialsStore({ dataRoot: tmp, safeStorage: mockSafeStorage });
    const status = reloaded.getStatus();
    assert.equal(status.credentials["openai-api"].configured, true);
    assert.equal(status.credentials["openai-api"].maskedKey, "sk-***7a8b");
    const overrides = reloaded.resolveEnvOverrides();
    assert.equal(overrides.env.OPENAI_API_KEY, rawSecret);
    assert.equal(overrides.env.OPENAI_API_BASE_URL, "https://proxy.example.com/v1");
    assert.deepEqual(overrides.secrets, [rawSecret]);

    // Clear removes entry
    const cleared = reloaded.clear("openai-api");
    assert.equal(cleared.ok, true);
    assert.equal(cleared.credentials["openai-api"].configured, false);
    assert.equal(cleared.credentials["openai-api"].maskedKey, null);

    // Unavailable safeStorage refuses disk save cleanly
    const tmpNoEnc = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cred-noenc-"));
    try {
      const noEncStore = new DesktopCredentialsStore({
        dataRoot: tmpNoEnc,
        safeStorage: { isEncryptionAvailable: () => false },
      });
      const refused = noEncStore.save({ backend: "deepseek-api", apiKey: "sk-deepseek-1234567890" });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, "DESKTOP_ENCRYPTION_UNAVAILABLE");
      assert.equal(fs.existsSync(path.join(tmpNoEnc, CREDENTIALS_FILENAME)), false);
    } finally {
      fs.rmSync(tmpNoEnc, { recursive: true, force: true });
    }

    // IPC payload validator checks
    assert.equal(validateCredentialSaveRequest({ backend: "codex-app-server", apiKey: "abc" }).ok, false);
    assert.equal(validateCredentialSaveRequest({ backend: "openai-api", baseUrl: "ftp://bad" }).ok, false);
    assert.equal(validateCredentialClearRequest({ backend: "deepseek-api" }).ok, true);
    assert.equal(validateCredentialClearRequest({ backend: "agy" }).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
