import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { ComposerDraft, emptyContent } from "../../apps/web/src/components/composer-draft.ts";
import type { DesktopBridge } from "../../apps/web/src/platform.ts";
import { createTempTestDir } from "./test-root.ts";

const require = createRequire(import.meta.url);
const { DesktopStateStore, makeDraftKey } = require("../../apps/desktop/state-store.cjs");
const { validateDraftScope } = require("../../apps/desktop/main.cjs");

test("desktop drafts keep the v2 default key, independent revisions and scope guards", () => {
  const root = createTempTestDir("composer-revisions-");
  const scope = { workspaceRoot: root, projectId: "p", viewer: "owner" };
  try {
    const state = new DesktopStateStore(root);
    const binding = { bound: true, root, projectId: "p" };
    const write = { ...scope, expectedRevision: 0, conversationId: "channel-b" };
    assert.equal(validateDraftScope(write, binding, { write: true }).conversationId, "channel-b");
    assert.equal(validateDraftScope(write, { ...binding, readOnly: true }, { write: true }).code, "DESKTOP_READ_ONLY");
    for (const conversationId of [false, "", "a/../b", "a".repeat(129)]) {
      assert.equal(validateDraftScope({ ...write, conversationId }, binding).code, "DESKTOP_INVALID_INPUT");
    }
    assert.equal(makeDraftKey(root, "p", "owner"), makeDraftKey(root, "p", "owner", "default"));
    assert.equal(state.writeDraft({ ...scope, expectedRevision: 0, body: "old v2" }).ok, true);
    assert.equal(state.writeDraft({ ...write, body: "B" }).ok, true);
    assert.equal(state.writeDraft({ ...write, body: "outdated" }).code, "DESKTOP_STATE_CONFLICT");
    const reopened = new DesktopStateStore(root);
    assert.equal(reopened.readDraft({ ...scope, conversationId: "default" }).data.body, "old v2");
    assert.equal(reopened.readDraft(write).data.body, "B");
    assert.equal(reopened.readDraft({ ...write, viewer: "review" }).data.body, "");
    assert.equal(reopened.readDraft({ ...scope, conversationId: "channel-c" }).data.revision, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop quotes stay editable, preserve a legacy Markdown body, and clear per conversation and viewer", async () => {
  const root = createTempTestDir("composer-quote-");
  const store = new DesktopStateStore(root);
  const scope = { workspaceRoot: root, projectId: "p", viewer: "owner", conversationId: "A" };
  const bridge: DesktopBridge["draft"] = {
    read: async request => store.readDraft(request),
    write: async request => store.writeDraft(request),
  };
  Object.defineProperty(globalThis, "window", {
    value: { desktopAPI: { bootstrap: () => {}, draft: bridge } }, configurable: true,
  });
  try {
    const original = new ComposerDraft(scope, false);
    await original.load();
    const body = "> 手写引文\n\n正文";
    const quote = "怎么说 📚\n\n@读者";
    original.update({ ...emptyContent(), body, quote });
    assert((await original.flush()).ok);
    const raw = new DesktopStateStore(root).readDraft(scope).data;
    assert.equal(raw.body, "> 怎么说 📚\n> \n> @读者\n\n" + body);
    assert.equal(raw.body.slice(raw.quotePrefixLength), body);
    assert.equal(store.readDraft({ ...scope, viewer: "editor" }).data.body, "");
    assert.equal(store.readDraft({ ...scope, conversationId: "B" }).data.body, "");
    const loaded = new ComposerDraft(scope, false);
    await loaded.load();
    assert.deepEqual(loaded.getSnapshot().content, { ...emptyContent(), body, quote });
    loaded.update({ ...emptyContent(), body });
    assert((await loaded.flush()).ok);
    assert.equal(store.readDraft(scope).data.quotePrefixLength, undefined);
    const again = new ComposerDraft(scope, false);
    await again.load();
    assert.deepEqual(again.getSnapshot().content, { ...emptyContent(), body });
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    rmSync(root, { recursive: true, force: true });
  }
});

test("concurrent desktop saves stay bound to each conversation, coalesce, and never persist file bytes", async () => {
  const root = createTempTestDir("composer-queue-");
  const store = new DesktopStateStore(root);
  const writes: Array<Parameters<DesktopBridge["draft"]["write"]>[0]> = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const bridge: DesktopBridge["draft"] = {
    read: async request => store.readDraft(request),
    write: async request => {
      writes.push(request);
      if (writes.length === 1) await gate;
      return store.writeDraft(request);
    },
  };
  Object.defineProperty(globalThis, "window", {
    value: { desktopAPI: { bootstrap: () => {}, draft: bridge } }, configurable: true,
  });
  const make = (conversationId: string, readOnly = false) => new ComposerDraft({
    workspaceRoot: root, projectId: "p", viewer: "owner", conversationId,
  }, readOnly);
  try {
    const a = make("default"), b = make("b"), restored = make("c", true);
    await Promise.all([a.load(), b.load(), restored.load()]);
    restored.update({ ...emptyContent(), body: "no write" });
    await restored.flush();
    assert.equal(writes.length, 0);
    a.update({ ...emptyContent(), body: "A0", workTaskId: "draft-task" });
    const first = a.flush();
    a.update({ ...emptyContent(), body: "A1" });
    const second = a.flush();
    a.update({ ...emptyContent(), body: "A2", workTaskId: "chosen-task", files: [new File(["file-bytes"], "notes.txt")] });
    const last = a.flush();
    b.update({ ...emptyContent(), body: "B", workTaskId: "" });
    await b.flush();
    release();
    await Promise.all([first, second, last]);
    assert.deepEqual(writes.map(w => [w.conversationId, w.expectedRevision, w.body]),
      [["default", 0, "A0"], ["b", 0, "B"], ["default", 1, "A2"]]);
    assert.equal(JSON.stringify(writes).includes("file-bytes"), false);
    const reloaded = make("default");
    await reloaded.load();
    assert.equal(reloaded.getSnapshot().content.workTaskId, "chosen-task");
    assert.equal(store.readDraft({ workspaceRoot: root, projectId: "p", viewer: "owner", conversationId: "b" }).data.workTaskId, "");
    assert.equal(reloaded.getSnapshot().content.missing?.[0].name, "notes.txt");
    assert.equal(reloaded.getSnapshot().content.files.length, 0);
    assert.equal(b.getSnapshot().content.body, "B");
    reloaded.update(emptyContent());
    await reloaded.flush();
    assert.equal(store.readDraft({ workspaceRoot: root, projectId: "p", viewer: "owner" }).data.workTaskId, undefined);
  } finally {
    release();
    Reflect.deleteProperty(globalThis, "window");
    rmSync(root, { recursive: true, force: true });
  }
});
