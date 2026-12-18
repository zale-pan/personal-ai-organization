import {
  readPlatformDraft, writePlatformDraft,
  type DesktopAttachmentDesc, type DraftWriteResult,
} from "../platform.ts";

interface Scope {
  workspaceRoot: string;
  projectId: string;
  viewer: string;
  conversationId: string;
}

export interface DraftContent {
  body: string;
  selected: string[];
  files: File[];
  // File bytes never go into persistent storage. An empty array represents
  // an older draft with an attachment flag but no filenames.
  missing: DesktopAttachmentDesc[] | null;
}

export function emptyContent(): DraftContent {
  return { body: "", selected: [], files: [], missing: null };
}

interface DraftSnapshot {
  content: DraftContent;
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
        warning: result.legacyRecoveryNotice || "",
        content: {
          body: data?.body ?? "",
          selected: data?.selectedRoleIds ?? [],
          files: [],
          missing: data?.hadAttachments
            ? (data.attachmentDescriptions ?? []).filter(item => item && typeof item.name === "string")
            : null,
        },
      });
    } catch (error) {
      // Fail closed on draft reads. Never overwrite an unknown revision.
      this.revision = -1;
      this.publish({ loading: false, warning: (error instanceof Error && error.message) || "草稿读取失败，本次输入仅保留在窗口内。" });
    }
  }

  update(content: DraftContent) {
    if (this.readOnly || this.snapshot.loading) return;
    this.publish({ content });
    if (!this.scope.projectId) return;
    if (this.revision < 0) {
      this.dirty = Boolean(content.body || content.files.length);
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
    const { body, selected, files, missing } = this.snapshot.content;
    const attachmentDescriptions = files.map(f => ({
      name: f.name, size: f.size, mime: f.type || "application/octet-stream",
    }));
    const write = writePlatformDraft({
      ...this.scope, expectedRevision: this.revision, body, selectedRoleIds: selected,
      hadAttachments: files.length > 0 || missing !== null,
      attachmentDescriptions: [...attachmentDescriptions, ...(missing ?? [])],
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
