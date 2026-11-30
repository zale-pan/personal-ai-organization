import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  isAllowedNavigationUrl,
  validateIpcSender,
  validatePickDirectoryRequest,
  validateDraftReadRequest,
  validateDraftWriteRequest,
  validateDraftScope,
  validateRecentRecordRequest,
} = require("../../apps/desktop/main.cjs");
const { verifyPackagedResources, sha256File } = require("../../apps/desktop/service-host.cjs");

test("navigation guard allows only exact loopback service origin and rejects remote or file URLs", () => {
  const origin = "http://127.0.0.1:43210";
  assert.equal(isAllowedNavigationUrl("http://127.0.0.1:43210/", origin), true);
  assert.equal(isAllowedNavigationUrl("http://127.0.0.1:43210/index.html", origin), true);
  assert.equal(isAllowedNavigationUrl("http://127.0.0.1:9999/", origin), false);
  assert.equal(isAllowedNavigationUrl("https://example.com/", origin), false);
  assert.equal(isAllowedNavigationUrl("file:///C:/Windows/win.ini", origin), false);
  assert.equal(isAllowedNavigationUrl("javascript:alert(1)", origin), false);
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
