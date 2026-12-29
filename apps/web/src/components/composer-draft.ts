import {
  readPlatformDraft, writePlatformDraft,
  type DesktopAttachmentDesc, type DraftSlot, type DraftWriteResult,
} from "../platform.ts";

interface Scope {
  workspaceRoot: string;
  projectId: string;
  viewer: string;
  conversationId: string;
}

export interface DraftContent {
  body: string;
  quote?: string;
  intent?: DraftSlot["intent"];
  caret?: DraftSlot["caret"];
  // The empty string explicitly targets the conversation, not its sole task.
  workTaskId?: string;
  selected: string[];
  files: File[];
  // File bytes never go into persistent storage. An empty array represents
  // an older draft with an attachment flag but no filenames.
  missing: DesktopAttachmentDesc[] | null;
}

// Keep quoted @names out of the recipient picker. Store and transport ordinary
// Markdown, so saved drafts are readable even on clients without a quote editor.
export function draftText({ body, quote }: DraftContent) {
  return quote?.trim() ? quote.split("\n").map(line => "> " + line).join("\n") + "\n\n" + body : body;
}

// Split only prefixes the composer inserted. Plain Markdown (including old
// clients' edits) belongs in the main text area even if it looks identical.
function readDraftText(text: string, quotePrefixLength?: number) {
  if (quotePrefixLength && Number.isSafeInteger(quotePrefixLength) && quotePrefixLength > 2 &&
      quotePrefixLength <= text.length && text.slice(quotePrefixLength - 2, quotePrefixLength) === "\n\n") {
    const lines = text.slice(0, quotePrefixLength - 2).split("\n");
    if (lines.every(line => line.startsWith("> "))) {
      const quote = lines.map(line => line.slice(2)).join("\n");
      if (quote.trim()) return { quote, body: text.slice(quotePrefixLength) };
    }
  }
  return { body: text };
}

export function emptyContent(): DraftContent {
  return { body: "", selected: [], files: [], missing: null };
}

export function hasDraftContent(content: DraftContent) {
  return Boolean(content.body || content.quote?.trim() || content.files.length ||
    content.missing !== null || content.selected.length);
}

function fromSlot(data: DraftSlot): DraftContent {
  return {
    ...readDraftText(data.body, data.quotePrefixLength),
    ...(typeof data.workTaskId === "string" && { workTaskId: data.workTaskId }),
    ...(data.intent && { intent: data.intent }),
    ...(data.caret && { caret: data.caret }),
    selected: data.selectedRoleIds ?? [],
    files: [],
    missing: data.hadAttachments
      ? (data.attachmentDescriptions ?? []).filter(item => item && typeof item.name === "string")
      : null,
  };
}

function toSlot(content: DraftContent): DraftSlot {
  const { files, missing } = content;
  const body = draftText(content);
  const descriptions = files.map(f => ({
    name: f.name, size: f.size, mime: f.type || "application/octet-stream",
  }));
  return {
    body,
    workTaskId: hasDraftContent(content) ? content.workTaskId : undefined,
    quotePrefixLength: body.length - content.body.length || undefined,
    intent: content.intent,
    selectedRoleIds: content.selected,
    hadAttachments: files.length > 0 || missing !== null,
    // Never turn legacy unknown attachments into a complete list on reload.
    attachmentDescriptions: missing?.length === 0 ? [] : [...descriptions, ...(missing ?? [])],
  };
}

interface DraftSnapshot {
  content: DraftContent;
  parked?: DraftContent;
  swaps?: number;
  restored?: boolean;
  loading: boolean;
  warning: string;
}

// Each conversation owns its read, debounce timer and write queue. Switching
// views only switches the React subscription, never the destination of a write.
export class ComposerDraft {
  private scope: Scope;
  private readOnly: boolean;
  private started = false;
  private revision = 0;
  private dirty = false;
  private writing: Promise<DraftWriteResult> | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private snapshot: DraftSnapshot;

  constructor(scope: Scope, readOnly: boolean) {
    this.scope = scope;
    this.readOnly = readOnly;
    this.snapshot = { content: emptyContent(), loading: Boolean(scope.projectId) && !readOnly, warning: "" };
  }

  getSnapshot = () => this.snapshot;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };

  private publish(next: Partial<DraftSnapshot>) {
    this.snapshot = { ...this.snapshot, ...next };
    this.listeners.forEach(notify => notify());
  }

  async load() {
    if (this.started || !this.snapshot.loading) return;
    this.started = true;
    const { workspaceRoot, projectId, viewer, conversationId } = this.scope;
    try {
      const result = await readPlatformDraft(workspaceRoot, projectId, viewer, conversationId);
      if (!result.ok) throw new Error(result.message);
      const data = result.data;
      this.revision = data?.revision ?? 0;
      this.publish({
        loading: false,
        restored: true,
        warning: result.legacyRecoveryNotice || "",
        content: data ? fromSlot(data) : emptyContent(),
        parked: viewer === "owner" && data?.parked ? fromSlot(data.parked) : undefined,
      });
    } catch (error) {
      // Fail closed on draft reads. Never overwrite an unknown revision.
      this.revision = -1;
      this.publish({ loading: false, warning: (error instanceof Error && error.message) || "草稿读取失败，本次输入仅保留在窗口内。" });
    }
  }

  get canSwap() {
    return !this.readOnly && !this.snapshot.loading && this.scope.viewer === "owner" &&
      !!this.scope.projectId && this.revision >= 0;
  }

  // A swap is one change on the same revision, never a delete followed by
  // a second write. The active and parked File handles stay in this scope.
  swap(mode: "plan" | "build", caret: DraftSlot["caret"]) {
    const { content, parked, swaps = 0 } = this.snapshot;
    if (!this.canSwap || (!parked && !hasDraftContent(content))) return false;
    const next = parked ?? { ...emptyContent(), workTaskId: "", intent: "plan" as const };
    this.change(next, hasDraftContent(content) ? { ...content, intent: content.intent ?? mode, caret } : undefined, swaps + 1);
    return true;
  }

  update(content: DraftContent) {
    if (this.readOnly || this.snapshot.loading) return;
    this.change(content, this.snapshot.parked, this.snapshot.swaps);
  }

  private change(content: DraftContent, parked?: DraftContent, swaps?: number) {
    this.publish({ content, parked, swaps, restored: false });
    if (!this.scope.projectId) return;
    if (this.revision < 0) {
      this.dirty = Boolean(parked || hasDraftContent(content));
      return;
    }
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 150);
  }

  get pending() { return this.dirty || Boolean(this.writing); }

  async flush(): Promise<DraftWriteResult> {
    clearTimeout(this.timer);
    while (this.writing) {
      const previous = await this.writing;
      if (!previous.ok) return previous;
    }
    if (!this.dirty) return { ok: true };
    if (this.revision < 0) return { ok: false, message: this.snapshot.warning };
    this.dirty = false;
    const { content, parked } = this.snapshot;
    const write = writePlatformDraft({
      ...this.scope, expectedRevision: this.revision, ...toSlot(content),
      parked: parked ? { ...toSlot(parked), caret: parked.caret } : null,
    }).catch((): DraftWriteResult => ({ ok: false }));
    this.writing = write;
    const result = await write;
    this.writing = null;
    if (result.ok) {
      this.revision = result.data?.revision ?? this.revision;
      if (this.snapshot.warning) this.publish({ warning: "" });
    } else {
      this.dirty = true;
      this.publish({
        warning: result.code === "DESKTOP_STATE_CONFLICT"
          ? "草稿已在其他窗口更新。为避免覆盖，请先复制当前输入。"
          : result.message || "草稿保存失败，当前输入仍在窗口内。",
      });
    }
    return result;
  }
}
