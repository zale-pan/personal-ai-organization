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

test("a single desktop revision swaps two drafts, preserving handles in memory and only reminders after restart", async () => {
  const root = createTempTestDir("composer-swap-");
  const scope = { workspaceRoot: root, projectId: "p", viewer: "owner", conversationId: "A" };
  let store = new DesktopStateStore(root);
  const bridge: DesktopBridge["draft"] = {
    read: async request => store.readDraft(request),
    write: async request => store.writeDraft(request),
  };
  Object.defineProperty(globalThis, "window", {
    value: { desktopAPI: { bootstrap: () => {}, draft: bridge } }, configurable: true,
  });
  try {
    const draft = new ComposerDraft(scope, false);
    const reader = new ComposerDraft(scope, true);
    const member = new ComposerDraft({ ...scope, viewer: "member" }, false);
    assert.equal(draft.canSwap, false);
    await Promise.all([draft.load(), reader.load(), member.load()]);
    assert.equal(reader.canSwap, false);
    assert.equal(member.canSwap, false);
    assert.equal(draft.swap("plan", undefined), false);
    const file = new File(["secret-body"], "notes.md", { type: "text/markdown" });
    const caret = { start: 0, end: 3, backward: true };
    const original = { ...emptyContent(), body: "说明 @成员", quote: "两段\n引文", selected: ["id"],
      workTaskId: "task", files: [file] };
    draft.update(original);
    assert.ok(draft.swap("build", caret));
    assert.deepEqual(draft.getSnapshot().content, { ...emptyContent(), workTaskId: "", intent: "plan" });
    assert.equal((await draft.flush()).data?.revision, 1);
    assert.deepEqual(store.readNavigation({ root, projectId: "p" }).draftIds, ["A"]);
    const side = { ...draft.getSnapshot().content, body: "先问一句" };
    draft.update(side);
    assert.ok(draft.swap("plan", undefined));
    assert.equal(draft.getSnapshot().content.files[0], file);
    assert.deepEqual(draft.getSnapshot().parked, { ...side, caret: undefined });
    assert.ok(draft.swap("plan", caret));
    assert.equal((await draft.flush()).data?.revision, 2);
    store = new DesktopStateStore(root);
    assert.equal(JSON.stringify(store.readDraft(scope)).includes("secret-body"), false);
    const reopened = new ComposerDraft(scope, false);
    await reopened.load();
    assert.equal(reopened.getSnapshot().content.body, side.body);
    assert.deepEqual(reopened.getSnapshot().parked, { ...original, intent: "build", caret, files: [],
      missing: [{ name: file.name, size: file.size, mime: file.type }] });
    reopened.update(emptyContent());
    await reopened.flush();
    assert.ok(reopened.swap("plan", undefined));
    assert.equal(reopened.getSnapshot().content.intent, "build");
    assert.equal((await reopened.flush()).data?.parked, undefined);
    assert.equal(store.readDraft(scope).data.workTaskId, "task");
  } finally {
    Reflect.deleteProperty(globalThis, "window");
    rmSync(root, { recursive: true, force: true });
  }
});

test("web draft conflicts and malformed records preserve both the stored bytes and unsaved local edits", async () => {
  const scope = { workspaceRoot: "demo", projectId: "p", viewer: "owner", conversationId: "A" };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let raw: string | null = null;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => raw,
    setItem: (_key: string, value: string) => { raw = value; },
    removeItem: () => { raw = null; },
  } });
  try {
    const current = new ComposerDraft(scope, false), stale = new ComposerDraft(scope, false);
    await Promise.all([current.load(), stale.load()]);
    current.update({ ...emptyContent(), body: "原文" });
    current.swap("plan", undefined);
    await current.flush();
    const saved = raw;
    stale.update({ ...emptyContent(), body: "另一个窗口" });
    assert.equal((await stale.flush()).code, "DESKTOP_STATE_CONFLICT");
    assert.equal(stale.getSnapshot().content.body, "另一个窗口");
    assert.equal(raw, saved);
    const record = JSON.parse(String(saved));
    for (const broken of ["", "{", "null", "[]", "{}", JSON.stringify({ ...record, revision: -1 }),
        ...[{ intent: "unknown" }, { body: 1 }, { workTaskId: [] }, { selectedRoleIds: [null] },
          { attachmentDescriptions: [{ name: "original.txt" }], hadAttachments: false },
          { caret: { start: -1, end: 5 } }].map(change =>
            JSON.stringify({ ...record, parked: { ...record.parked, ...change } }))]) {
      raw = broken;
      const draft = new ComposerDraft(scope, false);
      await draft.load();
      assert.match(draft.getSnapshot().warning, /读取失败/);
      draft.update({ ...emptyContent(), body: "新输入" });
      assert.equal(draft.swap("plan", undefined), false);
      assert.equal((await draft.flush()).ok, false);
      assert.equal(raw, broken);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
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
