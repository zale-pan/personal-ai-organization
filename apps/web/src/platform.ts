import type { ReviewComment, ReviewKind } from "../../../packages/contracts/review.ts";

interface DesktopNavigation {
  ok: boolean;
  root?: string;
  projectId?: string;
  conversationId?: string;
  draftIds?: string[];
}

export interface ConversationMarks {
  seen: [string, number][];
  pins: string[];
}

export type AwayRecord = { seen: [string, string][]; pending: string[] };

interface DesktopRecentRecord {
  path: string;
  projectId?: string | null;
  name?: string;
  conversationId?: string;
  viewer?: "owner";
}

export interface DesktopAppearance {
  theme: "light" | "dark" | "system";
  density: "compact" | "comfortable";
  inspectorOpen: boolean;
}

export interface DesktopBootstrapInfo {
  appearance?: DesktopAppearance;
  localUrl: string;
  sessionToken: string;
  desktopVersion: string;
}

export interface DirectoryPickResult {
  ok: boolean;
  cancelled?: boolean;
  path?: string;
  code?: string;
  message?: string;
}

export interface DesktopAttachmentDesc {
  name: string;
  size?: number;
  mime?: string;
}

export interface DraftSlot {
  workTaskId?: string;
  intent?: "plan" | "build";
  caret?: { start: number; end: number; backward: boolean };
  body: string;
  quotePrefixLength?: number;
  selectedRoleIds: string[];
  hadAttachments: boolean;
  attachmentDescriptions: DesktopAttachmentDesc[];
}

export interface PersistedDraftRecord extends DraftSlot {
  workspaceRoot?: string;
  canonicalWorkspaceRoot?: string;
  projectId: string;
  viewer: string;
  revision: number;
  parked?: DraftSlot;
}

export interface DraftReadResult {
  ok: boolean;
  corrupted?: boolean;
  code?: string;
  message?: string;
  legacyUnboundDraftCount?: number;
  legacyRecoveryNotice?: string | null;
  data?: PersistedDraftRecord;
}

export interface DraftWriteResult {
  ok: boolean;
  corrupted?: boolean;
  code?: string;
  message?: string;
  data?: PersistedDraftRecord;
}

export interface DraftFlushResult {
  ok: boolean;
  pendingMessages?: boolean;
  dirty: boolean;
  saved: boolean;
  error?: string;
}

export interface RecentProjectItem {
  path: string;
  projectId: string | null;
  name: string;
  lastOpenedAt: string;
}

export interface DesktopStateStatus {
  ok: boolean;
  corrupted?: boolean;
  corruptReason?: string | null;
  legacyUnboundDraftCount?: number;
  legacyRecoveryNotice?: string | null;
  dataRoot?: string;
  filePath?: string;
}

export type ModelApiCredentialBackend = "openai-api" | "deepseek-api";

export interface DesktopCredentialEntryStatus {
  configured: boolean;
  maskedKey: string | null;
  baseUrl: string | null;
  updatedAt: string | null;
}

export interface DesktopCredentialsStatusResult {
  ok: boolean;
  encryptionAvailable?: boolean;
  code?: string;
  message?: string;
  credentials?: Record<ModelApiCredentialBackend, DesktopCredentialEntryStatus>;
}

export interface DesktopReviewProgress {
  path: string;
  seen: string[];
  positions: [string, number][];
  cursors?: [string, { change: number; anchor: string }][];
  comments: ReviewComment[];
  requestId?: string;
  recoveryToken?: string;
}

export interface DesktopBridge {
  reviewProgress?: (params: {
    workspaceRoot: string; projectId: string; viewer: string;
    kind: ReviewKind; id: string; candidateId: string; digest: string;
    progress?: DesktopReviewProgress | null;
  }) => Promise<{ ok: boolean; progress?: DesktopReviewProgress }>;
  initialTheme?: DesktopAppearance["theme"];
  onProjectDrop?: (listener: (event: DirectoryPickResult | { checking: true }) => void) => () => void;
  saveAppearance?: (appearance: DesktopAppearance) => Promise<{ ok: boolean; code?: string; message?: string }>;
  bootstrap: () => Promise<DesktopBootstrapInfo | { ok: false; code?: string; message?: string }>;
  pickDirectory: (purpose: "project" | "backup" | "restore") => Promise<DirectoryPickResult>;
  draft: {
    read: (params: { workspaceRoot: string; projectId: string; viewer: string; conversationId?: string }) => Promise<DraftReadResult>;
    write: (params: {
      parked?: DraftSlot | null;
      intent?: DraftSlot["intent"];
      workTaskId?: string;
      workspaceRoot: string;
      projectId: string;
      viewer: string;
      conversationId?: string;
      expectedRevision: number;
      body: string;
      quotePrefixLength?: number;
      selectedRoleIds: string[];
      hadAttachments: boolean;
      attachmentDescriptions?: DesktopAttachmentDesc[];
    }) => Promise<DraftWriteResult>;
    onFlushRequest?: (handler: () => Promise<DraftFlushResult> | DraftFlushResult) => () => void;
  };
  recent: {
    list: () => Promise<{
      ok: boolean;
      corrupted?: boolean;
      corruptReason?: string | null;
      legacyRecoveryNotice?: string | null;
      data?: RecentProjectItem[];
    }>;
    record: (params: DesktopRecentRecord) => Promise<{ ok: boolean; code?: string; message?: string }>;
    remove?: (params: Pick<RecentProjectItem, "path" | "projectId">) => Promise<{ ok: boolean; message?: string }>;
    resume?: () => Promise<DesktopNavigation>;
    marks?: (params: { workspaceRoot: string; projectId: string; viewer: string; marks?: ConversationMarks }) =>
      Promise<{ ok: boolean; marks?: ConversationMarks }>;
    messageMarks?: (params: { workspaceRoot: string; projectId: string; viewer: string; conversationId: string; ids?: string[] }) =>
      Promise<{ ok: boolean; ids?: string[]; code?: string }>;
    away?: (params: { workspaceRoot: string; projectId: string; viewer: string; summary?: AwayRecord }) =>
      Promise<{ ok: boolean; summary?: AwayRecord }>;
    inbox?: (params: { workspaceRoot: string; projectId: string; viewer: "owner"; change?: { key: string; until: number | null } }) =>
      Promise<{ ok: boolean; entries?: Record<string, number> }>;
  };
  quit: {
    request: (params: { intent: "cancelAndExit" | "forceExit" }) => Promise<{ ok: boolean; code?: string; message?: string; status?: string }>;
  };
  state?: {
    getStatus: () => Promise<DesktopStateStatus>;
  };
  credentials?: {
    status: () => Promise<DesktopCredentialsStatusResult>;
    save: (params: {
      backend: ModelApiCredentialBackend;
      apiKey?: string;
      baseUrl?: string | null;
    }) => Promise<DesktopCredentialsStatusResult>;
    clear: (params: { backend: ModelApiCredentialBackend }) => Promise<DesktopCredentialsStatusResult>;
  };
  setTitleBarTheme?: (theme: "light" | "dark") => Promise<{ ok: boolean; code?: string; message?: string }>;
}

declare global {
  interface Window {
    desktopAPI?: DesktopBridge;
  }
}

type DraftFlushHandler = () => Promise<DraftFlushResult> | DraftFlushResult;
// The composer stays mounted behind the review sheet. Exit and project
// changes must wait for both drafts, including an open inline editor.
const activeDrafts = new Set<DraftFlushHandler>();

export function registerDraftFlushHandler(handler: DraftFlushHandler): () => void {
  activeDrafts.add(handler);
  return () => { activeDrafts.delete(handler); };
}

// Delivery receipts are separate from the editable draft. Keep the retry
// payload (including attachments) in the renderer; only report its count.
let pendingCount: (() => number) | undefined;

export function registerPendingCount(read: () => number) {
  pendingCount = read;
  return () => { if (pendingCount === read) pendingCount = undefined; };
}

export function pendingWarning(count: number) {
  return `还有 ${count} 条消息未确认保存或投递结果。继续后将失去重试这些消息及附件的机会，已送达的消息不会撤回。`;
}

export async function flushActiveDrafts(options?: { confirmPendingSeparately: true }): Promise<DraftFlushResult> {
  const results = await Promise.all([...activeDrafts].map(flush => flush()));
  const result = results.find(r => !r.ok) ?? {
    ok: true, dirty: results.some(r => r.dirty), saved: results.some(r => r.saved),
  };
  const count = pendingCount?.() ?? 0;
  if (!count || options?.confirmPendingSeparately) return result;
  return {
    ok: false, dirty: true, saved: result.saved, pendingMessages: true,
    error: [result.error, pendingWarning(count), "请返回原对话重试或移除未确认的消息。"].filter(Boolean).join("\n"),
  };
}

export function installDesktopDraftFlushBridge(): () => void {
  if (!isDesktopPlatform() || !window.desktopAPI?.draft?.onFlushRequest) {
    return () => {};
  }
  return window.desktopAPI.draft.onFlushRequest(() => flushActiveDrafts());
}

export function isDesktopPlatform(): boolean {
  return typeof window !== "undefined" && Boolean(window.desktopAPI && typeof window.desktopAPI.bootstrap === "function");
}

export function syncDesktopTitleBarTheme(theme: "light" | "dark"): void {
  if (!isDesktopPlatform() || typeof window.desktopAPI?.setTitleBarTheme !== "function") return;
  void window.desktopAPI.setTitleBarTheme(theme).catch(() => undefined);
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function formatShortcut(key: string): string {
  return isMacPlatform() ? `⌘${key}` : `Ctrl+${key}`;
}

export async function bootstrapDesktop(): Promise<DesktopBootstrapInfo | null> {
  if (!isDesktopPlatform() || !window.desktopAPI) return null;
  const result = await window.desktopAPI.bootstrap();
  if (result && "localUrl" in result && typeof result.localUrl === "string" && typeof result.sessionToken === "string") {
    return result;
  }
  return null;
}

export async function pickNativeDirectory(purpose: "project" | "backup" | "restore"): Promise<DirectoryPickResult> {
  if (!isDesktopPlatform() || !window.desktopAPI) {
    return { ok: false, code: "DESKTOP_UNAVAILABLE", message: "当前为 Web 浏览器模式，请直接输入目录路径。" };
  }
  return await window.desktopAPI.pickDirectory(purpose);
}

export async function listDesktopRecentProjects(): Promise<{
  items: RecentProjectItem[];
  corrupted: boolean;
  corruptReason: string | null;
}> {
  if (!isDesktopPlatform() || !window.desktopAPI) {
    return { items: [], corrupted: false, corruptReason: null };
  }
  const res = await window.desktopAPI.recent.list();
  return {
    items: Array.isArray(res.data) ? res.data : [],
    corrupted: Boolean(res.corrupted),
    corruptReason: res.corruptReason ?? null,
  };
}

export async function readDesktopNavigation(): Promise<DesktopNavigation | null> {
  try {
    const result = await window.desktopAPI?.recent.resume?.();
    return result?.ok ? result : null;
  } catch {
    return null;
  }
}

export async function recordDesktopRecentProject(input: DesktopRecentRecord): Promise<void> {
  if (!isDesktopPlatform() || !window.desktopAPI) return;
  const result = await window.desktopAPI.recent.record(input);
  if (!result.ok) throw new Error(result.message || "最近项目保存失败");
}

export async function getDesktopCredentialsStatus(): Promise<DesktopCredentialsStatusResult> {
  if (!isDesktopPlatform() || !window.desktopAPI?.credentials) {
    return { ok: false, code: "DESKTOP_UNAVAILABLE", message: "当前为 Web 浏览器模式" };
  }
  return await window.desktopAPI.credentials.status();
}

export async function saveDesktopCredential(params: {
  backend: ModelApiCredentialBackend;
  apiKey?: string;
  baseUrl?: string | null;
}): Promise<DesktopCredentialsStatusResult> {
  if (!isDesktopPlatform() || !window.desktopAPI?.credentials) {
    return { ok: false, code: "DESKTOP_UNAVAILABLE", message: "当前为 Web 浏览器模式，凭据仅在当前服务会话生效。" };
  }
  return await window.desktopAPI.credentials.save(params);
}

export async function clearDesktopCredential(
  backend: ModelApiCredentialBackend,
): Promise<DesktopCredentialsStatusResult> {
  if (!isDesktopPlatform() || !window.desktopAPI?.credentials) {
    return { ok: false, code: "DESKTOP_UNAVAILABLE", message: "当前为 Web 浏览器模式" };
  }
  return await window.desktopAPI.credentials.clear({ backend });
}

function webDraftStorageKey(workspaceRoot: string, projectId: string, viewer: string, conversationId = "default"): string | null {
  const pid = projectId.trim();
  const root = workspaceRoot.trim().toLowerCase();
  const v = viewer.trim() || "owner";
  if (!pid) return null;
  // Retain the three-part key for drafts saved before conversation isolation.
  const parts = [root, pid, v];
  if (conversationId !== "default") parts.push(conversationId);
  return "pa_composer_draft:v2:" + parts.map(encodeURIComponent).join(":");
}

export function browserDraftIds(root: string, projectId: string, ids: string[]) {
  try {
    return ids.filter(id => {
      const key = webDraftStorageKey(root, projectId, "owner", id);
      return !!key && localStorage.getItem(key) !== null;
    });
  } catch {
    return [];
  }
}

// A malformed task, recipient or attachment flag must never degrade into a
// sendable message with different routing or a missing attachment.
function validSlot(slot: DraftSlot, parked = false) {
  if (!slot || typeof slot.body !== "string" ||
      (slot.workTaskId !== undefined && (typeof slot.workTaskId !== "string" || slot.workTaskId.length > 256)) ||
      ((parked || slot.intent !== undefined) && slot.intent !== "plan" && slot.intent !== "build")) return false;
  const { selectedRoleIds: ids, hadAttachments, attachmentDescriptions: files, quotePrefixLength, caret } = slot;
  if (!Array.isArray(ids) || ids.length > 2 || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === "string" && id.trim()) ||
      typeof hadAttachments !== "boolean" || !Array.isArray(files) || (files.length && !hadAttachments) ||
      !files.every(file => typeof file?.name === "string" && file.name.trim() &&
        (file.size === undefined || (Number.isSafeInteger(file.size) && file.size >= 0)) &&
        (file.mime === undefined || typeof file.mime === "string"))) return false;
  if (quotePrefixLength !== undefined && (!Number.isSafeInteger(quotePrefixLength) ||
      quotePrefixLength <= 0 || quotePrefixLength > slot.body.length)) return false;
  if (caret !== undefined && (!caret || !Number.isSafeInteger(caret.start) || !Number.isSafeInteger(caret.end) ||
      caret.start < 0 || caret.start > caret.end || caret.end > slot.body.length - (quotePrefixLength ?? 0) ||
      typeof caret.backward !== "boolean")) return false;
  return !parked || Boolean(slot.body || ids.length || hadAttachments);
}

function parseWebDraft(raw: string, viewer: string) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      (parsed.version !== undefined && parsed.version !== 2)) return;
  // Keep the original v2 field name and older drafts without file metadata.
  const slot: DraftSlot = {
    body: parsed.body, workTaskId: parsed.workTaskId, intent: parsed.intent,
    quotePrefixLength: parsed.quotePrefixLength,
    selectedRoleIds: parsed.selected === undefined ? [] : parsed.selected,
    hadAttachments: parsed.hadAttachments === undefined ? false : parsed.hadAttachments,
    attachmentDescriptions: parsed.attachmentDescriptions === undefined ? [] : parsed.attachmentDescriptions,
  };
  const revision = parsed.revision === undefined ? 1 : parsed.revision;
  const parked: DraftSlot | undefined = parsed.parked;
  if (!Number.isSafeInteger(revision) || revision < 1 || !validSlot(slot) ||
      (parked !== undefined && (viewer !== "owner" || !validSlot(parked, true)))) return;
  return { ...slot, revision, parked };
}

export async function readPlatformDraft(
  workspaceRoot: string,
  projectId: string,
  viewer: string,
  conversationId = "default",
): Promise<DraftReadResult> {
  const root = workspaceRoot.trim();
  const pid = projectId.trim();
  const v = viewer.trim() || "owner";
  if (!pid) {
    return {
      ok: true,
      data: { workspaceRoot: root, projectId: "", viewer: v, revision: 0, body: "", selectedRoleIds: [], hadAttachments: false, attachmentDescriptions: [] },
    };
  }
  if (isDesktopPlatform() && window.desktopAPI) {
    if (!root) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "缺少工作区目录，无法读取桌面草稿。" };
    }
    return await window.desktopAPI.draft.read({ workspaceRoot: root, projectId: pid, viewer: v, conversationId });
  }
  const key = webDraftStorageKey(root, pid, v, conversationId);
  if (!key) {
    return {
      ok: true,
      data: { workspaceRoot: root, projectId: pid, viewer: v, revision: 0, body: "", selectedRoleIds: [], hadAttachments: false, attachmentDescriptions: [] },
    };
  }
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) {
      return {
        ok: true,
        data: { workspaceRoot: root, projectId: pid, viewer: v, revision: 0, body: "", selectedRoleIds: [], hadAttachments: false, attachmentDescriptions: [] },
      };
    }
    const parsed = parseWebDraft(raw, v);
    if (!parsed) return { ok: false, message: "草稿读取失败，已保留本地记录。" };
    return { ok: true, data: { workspaceRoot: root, projectId: pid, viewer: v, ...parsed } };
  } catch {
    return { ok: false, message: "草稿读取失败，已保留本地记录。" };
  }
}

export async function writePlatformDraft(params: {
  parked?: DraftSlot | null;
  intent?: DraftSlot["intent"];
  workTaskId?: string;
  workspaceRoot: string;
  projectId: string;
  viewer: string;
  conversationId?: string;
  expectedRevision: number;
  body: string;
  quotePrefixLength?: number;
  selectedRoleIds: string[];
  hadAttachments: boolean;
  attachmentDescriptions?: DesktopAttachmentDesc[];
}): Promise<DraftWriteResult> {
  const root = params.workspaceRoot.trim();
  const pid = params.projectId.trim();
  const v = params.viewer.trim() || "owner";
  if (!pid) return { ok: true };
  if (isDesktopPlatform() && window.desktopAPI) {
    if (!root) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "缺少工作区目录，无法写入桌面草稿。" };
    }
    return await window.desktopAPI.draft.write({
      parked: params.parked,
      intent: params.intent,
      workTaskId: params.workTaskId,
      workspaceRoot: root,
      projectId: pid,
      viewer: v,
      conversationId: params.conversationId,
      expectedRevision: params.expectedRevision,
      body: params.body,
      quotePrefixLength: params.quotePrefixLength,
      selectedRoleIds: params.selectedRoleIds.slice(0, 2),
      hadAttachments: params.hadAttachments,
      attachmentDescriptions: params.attachmentDescriptions ?? [],
    });
  }
  const key = webDraftStorageKey(root, pid, v, params.conversationId);
  if (!key) return { ok: true };
  try {
    const raw = localStorage.getItem(key);
    const current = raw === null ? undefined : parseWebDraft(raw, v);
    if (raw !== null && !current) return { ok: false, code: "WEB_INVALID_DRAFT", message: "草稿读取失败，已保留本地记录。" };
    const revision = current?.revision ?? 0;
    if (revision !== params.expectedRevision) return { ok: false, code: "DESKTOP_STATE_CONFLICT" };
    const parked = (params.parked === undefined ? current?.parked : params.parked) ?? undefined;
    if (parked !== undefined && (v !== "owner" || !validSlot(parked, true))) return { ok: false, code: "WEB_INVALID_DRAFT" };
    if (!parked && !params.body && params.selectedRoleIds.length === 0 && !params.hadAttachments) {
      localStorage.removeItem(key);
      return {
        ok: true,
        data: { workspaceRoot: root, projectId: pid, viewer: v, revision: 0, body: "", selectedRoleIds: [], hadAttachments: false, attachmentDescriptions: [] },
      };
    }
    const nextRev = Math.max(Date.now(), revision + 1);
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 2,
        workspaceRoot: root,
        revision: nextRev,
        parked, intent: params.intent,
        workTaskId: params.workTaskId,
        body: params.body,
        quotePrefixLength: params.quotePrefixLength,
        selected: params.selectedRoleIds.slice(0, 2),
        hadAttachments: params.hadAttachments,
        attachmentDescriptions: params.attachmentDescriptions ?? [],
      }),
    );
    return {
      ok: true,
      data: {
        workspaceRoot: root,
        projectId: pid,
        viewer: v,
        revision: nextRev,
        parked, intent: params.intent,
        body: params.body,
        workTaskId: params.workTaskId,
        quotePrefixLength: params.quotePrefixLength,
        selectedRoleIds: params.selectedRoleIds.slice(0, 2),
        hadAttachments: params.hadAttachments,
        attachmentDescriptions: params.attachmentDescriptions ?? [],
      },
    };
  } catch (err) {
    return {
      ok: false,
      code: "WEB_STORAGE_FAILED",
      message: err instanceof Error ? err.message : "草稿保存失败",
    };
  }
}
