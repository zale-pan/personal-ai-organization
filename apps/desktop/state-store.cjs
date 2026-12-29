"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const STATE_SCHEMA_VERSION = 2;
const STATE_FILENAME = "desktop-state.v2.json";
const LEGACY_STATE_FILENAME = "desktop-state.v1.json";
const MAX_RECENT_PROJECTS = 20;
const MAX_DRAFT_BODY_BYTES = 512 * 1024;
const MAX_MARK_SCOPES = 128;
const MAX_AWAY_TASKS = 1024;
const MAX_INBOX_ITEMS = 1024;
const MAX_REVIEW_DRAFTS = 24;
const MAX_REVIEW_BYTES = 256 * 1024;

function validReviewProgress(value) {
  return typeof value?.path === "string" &&
    (value.requestId === undefined || typeof value.requestId === "string") &&
    Array.isArray(value.seen) && value.seen.every(p => typeof p === "string") &&
    Array.isArray(value.positions) && value.positions.every(entry => Array.isArray(entry) &&
      typeof entry[0] === "string" && Number.isFinite(entry[1]) && entry[1] >= 0) &&
    (value.cursors === undefined || (Array.isArray(value.cursors) && value.cursors.every(entry =>
      Array.isArray(entry) && typeof entry[0] === "string" && Number.isSafeInteger(entry[1]?.change) &&
      entry[1].change >= 0 && typeof entry[1].anchor === "string" && /^(?:(?:old|new)[1-9]\d{0,9})?$/.test(entry[1].anchor)))) &&
    Array.isArray(value.comments) && value.comments.length <= 50 &&
    value.comments.every(c => typeof c?.path === "string" && ["old", "new"].includes(c.side) &&
      Number.isSafeInteger(c.line) && c.line > 0 && typeof c.text === "string" && c.text.length <= 1000 &&
      (c.endLine === undefined || Number.isSafeInteger(c.endLine) && c.endLine >= c.line) &&
      (c.acceptanceId === undefined || typeof c.acceptanceId === "string"));
}

// WorkspaceStore assigns UUIDs. Never accept free text, previews or filenames
// in the preferences file, including when restoring an older desktop session.
function validMessageIds(ids) {
  return Array.isArray(ids) && ids.length <= 100 && Object.keys(ids).length === ids.length &&
    new Set(ids).size === ids.length && ids.every(id =>
      typeof id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id));
}

function validMarks(value) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2 ||
      !Array.isArray(value.seen) || value.seen.length > 10_000 ||
      !Array.isArray(value.pins) || value.pins.length > value.seen.length) return false;
  const ids = new Set();
  for (const pair of value.seen) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(pair[0]) || ids.has(pair[0]) || !isValidExpectedRevision(pair[1])) return false;
    ids.add(pair[0]);
  }
  return value.pins.every(id => ids.delete(id));
}

// Only opaque identifiers and states emitted by awayItems.ts may cross this
// boundary. In particular, a raw error, path or title is never a fingerprint.
const awayCodes = {
  direct: ["active", "unknown", "failed", "partial", "review", "applied", "reverted", "empty"],
  round: ["active", "unknown", "interrupted", "conflict", "partial", "blocked", "failed", "review",
    "start", "submit", "verify", "close", "applied", "closed", "reverted"],
  plan: ["active", "unknown", "approve", "start"],
  discussion: ["active", "discussion"],
  job: ["active", "unknown"],
};

function validAway(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, "seen") || !Object.hasOwn(value, "pending") ||
      !Array.isArray(value.seen) || value.seen.length > MAX_AWAY_TASKS ||
      !Array.isArray(value.pending) || value.pending.length > value.seen.length) return false;
  const ids = new Set();
  for (const pair of value.seen) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
        !/^task:[a-zA-Z0-9_-]{1,128}$/.test(pair[0]) || ids.has(pair[0]) ||
        typeof pair[1] !== "string") return false;
    const match = /^([a-z]{1,12}):[a-zA-Z0-9_-]{1,128}:([a-z]{1,16})$/.exec(pair[1]);
    if (!match || !Object.hasOwn(awayCodes, match[1]) || !awayCodes[match[1]].includes(match[2])) return false;
    ids.add(pair[0]);
  }
  for (const key of value.pending) if (!ids.delete(key)) return false;
  return true;
}

function copyAway(summary) {
  return { seen: summary.seen.map(([key, value]) => [key, value]), pending: [...summary.pending] };
}

function validInboxTime(until, now) {
  return Number.isSafeInteger(until) && until > now && until <= now + 36 * 60 * 60 * 1000;
}

function validInboxChange(change) {
  return !!change && typeof change === "object" && !Array.isArray(change) && Object.keys(change).length === 2 &&
    Object.hasOwn(change, "key") && typeof change.key === "string" && /^[a-f0-9]{16}$/.test(change.key) &&
    Object.hasOwn(change, "until") && (change.until === null || validInboxTime(change.until, Date.now()));
}

function inboxEntries(value, now) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([id, until]) =>
    /^[a-f0-9]{16}$/.test(id) && validInboxTime(until, now)).slice(0, MAX_INBOX_ITEMS));
}

function activeInboxes(value) {
  const now = Date.now();
  const result = {};
  for (const [key, items] of Object.entries(value ?? {})) {
    if (!/^[a-f0-9]{64}$/.test(key)) continue;
    const entries = inboxEntries(items, now);
    if (Object.keys(entries).length) result[key] = entries;
    if (Object.keys(result).length === MAX_MARK_SCOPES) break;
  }
  return result;
}

const DEFAULT_APPEARANCE = Object.freeze({ theme: "dark", density: "compact", inspectorOpen: true });

// Keep the desktop preference boundary narrow. No free text or renderer storage.
function validAppearance(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === 3
    && Object.hasOwn(value, "theme") && ["light", "dark", "system"].includes(value.theme)
    && Object.hasOwn(value, "density") && ["compact", "comfortable"].includes(value.density)
    && Object.hasOwn(value, "inspectorOpen") && typeof value.inspectorOpen === "boolean";
}

function defaultState() {
  return {
    version: STATE_SCHEMA_VERSION,
    recentProjects: [],
    windowBounds: { width: 1440, height: 900 },
    drafts: {},
  };
}

function canonicalizePath(inputPath, resolveLinks = true) {
  if (typeof inputPath !== "string") return "";
  const trimmed = inputPath.trim();
  if (!trimmed || trimmed.includes("\0") || !path.isAbsolute(trimmed)) {
    return "";
  }
  let resolved = path.resolve(trimmed);
  try {
    if (resolveLinks && fs.existsSync(resolved)) {
      resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    }
  } catch {
    // Keep path.resolve fallback when path is not yet materialized or inaccessible
  }
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && (resolved.endsWith("\\") || resolved.endsWith("/"))) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function makeDraftKey(workspaceRoot, projectId, viewer, conversationId = "default") {
  const canonicalRoot = canonicalizePath(workspaceRoot);
  const pid = typeof projectId === "string" ? projectId.trim() : "";
  const v = typeof viewer === "string" && viewer.trim() ? viewer.trim() : "owner";
  if (!canonicalRoot || !pid) return null;
  // The default conversation retains the original v2 key and its revision.
  if (typeof conversationId !== "string" || !conversationId.trim()) return null;
  const parts = [canonicalRoot, pid, v];
  if (conversationId !== "default") parts.push(conversationId);
  return JSON.stringify(parts);
}

function isValidExpectedRevision(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// A parked draft is a second set of fields in the same atomic record. It
// cannot choose another workspace, viewer, conversation, or revision.
function draftFields(input) {
  const body = typeof input.body === "string" ? input.body : "";
  const selectedRoleIds = Array.isArray(input.selectedRoleIds)
    ? [...new Set(input.selectedRoleIds.filter(x => typeof x === "string" && x.trim()))].slice(0, 2) : [];
  const attachmentDescriptions = Array.isArray(input.attachmentDescriptions)
    ? input.attachmentDescriptions.filter(a => a && typeof a.name === "string" && a.name.trim())
      .map(a => ({
        name: a.name.trim(),
        ...(typeof a.size === "number" && { size: a.size }),
        ...(typeof a.mime === "string" && { mime: a.mime }),
      })) : [];
  return {
    body,
    ...(typeof input.workTaskId === "string" && { workTaskId: input.workTaskId }),
    ...(input.intent && { intent: input.intent }),
    ...(Number.isSafeInteger(input.quotePrefixLength) && input.quotePrefixLength > 0 &&
      input.quotePrefixLength <= body.length && { quotePrefixLength: input.quotePrefixLength }),
    selectedRoleIds, attachmentDescriptions,
    hadAttachments: Boolean(input.hadAttachments) || attachmentDescriptions.length > 0,
  };
}

function validStoredFields(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      typeof input.body !== "string" || Buffer.byteLength(input.body, "utf8") > MAX_DRAFT_BODY_BYTES ||
      (input.workTaskId !== undefined && (typeof input.workTaskId !== "string" || input.workTaskId.length > 256)) ||
      (input.intent !== undefined && !["plan", "build"].includes(input.intent))) return false;
  const { selectedRoleIds: ids, hadAttachments, attachmentDescriptions: files, quotePrefixLength } = input;
  return Array.isArray(ids) && ids.length <= 2 && new Set(ids).size === ids.length &&
    ids.every(id => typeof id === "string" && id.trim()) &&
    (quotePrefixLength === undefined || (isValidExpectedRevision(quotePrefixLength) &&
      quotePrefixLength > 0 && quotePrefixLength <= input.body.length)) &&
    typeof hadAttachments === "boolean" && Array.isArray(files) && (!files.length || hadAttachments) &&
    files.every(file => typeof file?.name === "string" && file.name.trim() &&
      (file.size === undefined || isValidExpectedRevision(file.size)) &&
      (file.mime === undefined || typeof file.mime === "string"));
}

function parkedDraft(input) {
  if (!validStoredFields(input) || !input.intent) return;
  const slot = draftFields(input);
  if (!slot.body && !slot.selectedRoleIds.length && !slot.hadAttachments) return;
  const caret = input.caret;
  if (caret !== undefined) {
    if (!caret || !isValidExpectedRevision(caret.start) || !isValidExpectedRevision(caret.end) ||
        caret.start > caret.end || caret.end > slot.body.length - (slot.quotePrefixLength ?? 0) ||
        typeof caret.backward !== "boolean") return;
    slot.caret = { start: caret.start, end: caret.end, backward: caret.backward };
  }
  return slot;
}

function validateStateObject(parsed, expectedVersion) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "desktop state root must be a JSON object";
  }
  if (parsed.version !== expectedVersion) {
    return `unsupported desktop state version: ${String(parsed.version)}`;
  }
  if (!Array.isArray(parsed.recentProjects)) {
    return "recentProjects must be an array";
  }
  if (!parsed.drafts || typeof parsed.drafts !== "object" || Array.isArray(parsed.drafts)) {
    return "drafts must be an object";
  }
  return null;
}

class DesktopStateStore {
  constructor(dataRoot) {
    if (!dataRoot || typeof dataRoot !== "string") {
      throw new Error("dataRoot is required for DesktopStateStore");
    }
    this.dataRoot = path.resolve(dataRoot);
    this.filePath = path.join(this.dataRoot, STATE_FILENAME);
    this.legacyFilePath = path.join(this.dataRoot, LEGACY_STATE_FILENAME);
    this.corrupted = false;
    this.corruptReason = null;
    this.legacyUnboundDraftCount = 0;
    this.legacyRecoveryNotice = null;
    this.state = defaultState();
    this.load();
  }

  inspectLegacyV1ReadOnly() {
    if (!fs.existsSync(this.legacyFilePath)) {
      return { exists: false, corrupted: false, parsed: null, unboundDraftCount: 0 };
    }
    try {
      const raw = fs.readFileSync(this.legacyFilePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      const err = validateStateObject(parsed, 1);
      if (err) {
        return { exists: true, corrupted: true, reason: err, parsed: null, unboundDraftCount: 0 };
      }
      const draftEntries = Object.entries(parsed.drafts || {});
      const unboundDraftCount = draftEntries.filter(([, entry]) => {
        if (!entry || typeof entry !== "object") return true;
        const hasContent =
          (typeof entry.body === "string" && entry.body.length > 0) ||
          (Array.isArray(entry.selectedRoleIds) && entry.selectedRoleIds.length > 0) ||
          Boolean(entry.hadAttachments);
        return hasContent && !canonicalizePath(entry.workspaceRoot);
      }).length;
      return { exists: true, corrupted: false, parsed, unboundDraftCount };
    } catch (reason) {
      return {
        exists: true,
        corrupted: true,
        reason: reason instanceof Error ? reason.message : "failed to parse legacy desktop state JSON",
        parsed: null,
        unboundDraftCount: 0,
      };
    }
  }

  load() {
    fs.mkdirSync(this.dataRoot, { recursive: true });
    this.corrupted = false;
    this.corruptReason = null;
    this.legacyUnboundDraftCount = 0;
    this.legacyRecoveryNotice = null;
    this.state = defaultState();

    const legacy = this.inspectLegacyV1ReadOnly();
    if (legacy.exists && !legacy.corrupted && legacy.unboundDraftCount > 0) {
      this.legacyUnboundDraftCount = legacy.unboundDraftCount;
      this.legacyRecoveryNotice = `检测到旧版桌面状态文件（${LEGACY_STATE_FILENAME}）中存在 ${legacy.unboundDraftCount} 条未绑定工作区目录的旧草稿，已保留原文件原字节未覆盖，且不自动猜测归属。`;
    }

    if (fs.existsSync(this.filePath)) {
      try {
        const raw = fs.readFileSync(this.filePath, "utf8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(raw);
        const err = validateStateObject(parsed, STATE_SCHEMA_VERSION);
        if (err) {
          this.corrupted = true;
          this.corruptReason = err;
          this.state = defaultState();
          return;
        }
        this.state = {
          version: STATE_SCHEMA_VERSION,
          recentProjects: parsed.recentProjects.slice(0, MAX_RECENT_PROJECTS),
          windowBounds:
            parsed.windowBounds && typeof parsed.windowBounds === "object"
              ? parsed.windowBounds
              : { width: 1440, height: 900 },
          drafts: { ...parsed.drafts },
          reviews: Object.fromEntries(Object.entries(parsed.reviews ?? {}).filter(([key, value]) =>
            /^[a-f0-9]{64}$/.test(key) && typeof value === "string" && value.length <= MAX_REVIEW_BYTES * 2
          ).slice(0, MAX_REVIEW_DRAFTS)),
          marks: Object.fromEntries(Object.entries(parsed.marks ?? {}).filter(([, value]) => validMarks(value)).slice(0, MAX_MARK_SCOPES)),
          messageMarks: Object.fromEntries(Object.entries(parsed.messageMarks ?? {}).filter(([key, value]) =>
            /^[a-f0-9]{64}$/.test(key) && validMessageIds(value) && value.length).slice(0, MAX_MARK_SCOPES)),
          away: Object.fromEntries(Object.entries(parsed.away ?? {}).filter(([key, value]) =>
            /^[a-f0-9]{64}$/.test(key) && validAway(value)).slice(0, MAX_MARK_SCOPES)),
          inbox: activeInboxes(parsed.inbox),
          appearance: validAppearance(parsed.appearance) ? parsed.appearance : DEFAULT_APPEARANCE,
        };
        return;
      } catch (reason) {
        this.corrupted = true;
        this.corruptReason = reason instanceof Error ? reason.message : "failed to parse desktop state JSON";
        this.state = defaultState();
        return;
      }
    }

    // No v2 state yet: check legacy v1 without ever modifying or overwriting v1
    if (legacy.exists) {
      if (legacy.corrupted) {
        this.corrupted = true;
        this.corruptReason = legacy.reason || "legacy desktop state corrupted";
        this.state = defaultState();
        return;
      }
      if (legacy.parsed) {
        this.state = {
          version: STATE_SCHEMA_VERSION,
          recentProjects: legacy.parsed.recentProjects.slice(0, MAX_RECENT_PROJECTS),
          windowBounds:
            legacy.parsed.windowBounds && typeof legacy.parsed.windowBounds === "object"
              ? legacy.parsed.windowBounds
              : { width: 1440, height: 900 },
          // Never guess workspace ownership for legacy unbound drafts
          drafts: {},
        };
      }
    }
  }

  getStatus() {
    return {
      ok: true,
      dataRoot: this.dataRoot,
      filePath: this.filePath,
      legacyFilePath: this.legacyFilePath,
      version: STATE_SCHEMA_VERSION,
      corrupted: this.corrupted,
      corruptReason: this.corruptReason,
      legacyUnboundDraftCount: this.legacyUnboundDraftCount,
      legacyRecoveryNotice: this.legacyRecoveryNotice,
    };
  }

  persistAtomic() {
    if (this.corrupted) {
      return {
        ok: false,
        code: "DESKTOP_STATE_CORRUPT",
        message: `桌面状态文件已损坏（${this.corruptReason || "格式错误"}），已保留原文件未覆盖。`,
      };
    }
    const tmpPath = path.join(
      this.dataRoot,
      `${STATE_FILENAME}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
    );
    const payload = JSON.stringify(this.state, null, 2);
    try {
      fs.mkdirSync(this.dataRoot, { recursive: true });
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, this.filePath);
      return { ok: true };
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
      return {
        ok: false,
        code: "DESKTOP_STATE_WRITE_FAILED",
        message: err instanceof Error ? err.message : "atomic write failed",
      };
    }
  }

  getAppearance() {
    return { ...(this.state.appearance ?? DEFAULT_APPEARANCE) };
  }

  saveAppearance(value) {
    if (!validAppearance(value)) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid appearance preferences" };
    }
    const previous = this.state.appearance;
    this.state.appearance = { theme: value.theme, density: value.density, inspectorOpen: value.inspectorOpen };
    const saved = this.persistAtomic();
    if (!saved.ok) this.state.appearance = previous;
    return saved;
  }

  getWindowBounds() {
    return { ...this.state.windowBounds };
  }

  saveWindowBounds(bounds) {
    if (!bounds || typeof bounds !== "object") return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid bounds" };
    const width = Number(bounds.width);
    const height = Number(bounds.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 320 || height < 400) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid window dimensions" };
    }
    this.state.windowBounds = {
      width: Math.round(width),
      height: Math.round(height),
      ...(Number.isFinite(Number(bounds.x)) ? { x: Math.round(Number(bounds.x)) } : {}),
      ...(Number.isFinite(Number(bounds.y)) ? { y: Math.round(Number(bounds.y)) } : {}),
    };
    return this.persistAtomic();
  }

  listRecentProjects() {
    return {
      ok: true,
      corrupted: this.corrupted,
      corruptReason: this.corruptReason,
      legacyRecoveryNotice: this.legacyRecoveryNotice,
      data: this.state.recentProjects.map((item) => ({
        path: item.path,
        projectId: item.projectId ?? null,
        name: item.name,
        lastOpenedAt: item.lastOpenedAt,
      })),
    };
  }

  // Navigation belongs to the owner in a bound writable project. Return only
  // identifiers here; loading a conversation's private draft is a separate IPC.
  readNavigation({ root, projectId }) {
    const canonical = canonicalizePath(root);
    if (!canonical || !projectId || this.corrupted) return { ok: false };
    const recent = this.state.recentProjects.find(item =>
      item?.canonicalPath === canonical && item.projectId === projectId);
    const id = recent?.conversationId;
    const draftIds = [];
    for (const [key, draft] of Object.entries(this.state.drafts)) {
      if (draft?.projectId !== projectId || draft.viewer !== "owner" ||
          !(draft.body || draft.hadAttachments || draft.selectedRoleIds?.length || draft.parked)) continue;
      let parts;
      try { parts = JSON.parse(key); } catch { continue; }
      if (!Array.isArray(parts) || parts.length < 3 || parts.length > 4 ||
          parts[0] !== canonical || parts[1] !== projectId || parts[2] !== "owner") continue;
      const conversationId = parts.length === 3 ? "default" : parts[3];
      if (typeof conversationId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) {
        draftIds.push(conversationId);
      }
    }
    return {
      ok: true, projectId, root, draftIds,
      conversationId: typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : undefined,
    };
  }

  // Marks have no text or timestamps. Keeping them separate from recents
  // prevents a background update from changing the last successful selection.
  conversationMarks({ workspaceRoot, projectId, viewer, marks }) {
    const key = makeDraftKey(workspaceRoot, projectId, viewer);
    if (this.corrupted || !key || typeof viewer !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(viewer)) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    }
    const previous = this.state.marks;
    if (marks === undefined) return { ok: true, marks: previous?.[key] ?? { seen: [], pins: [] } };
    if (!validMarks(marks)) return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    this.state.marks = Object.fromEntries([
      [key, marks], ...Object.entries(previous ?? {}).filter(([name]) => name !== key),
    ].slice(0, MAX_MARK_SCOPES));
    const saved = this.persistAtomic();
    if (!saved.ok) this.state.marks = previous;
    return saved;
  }

  messageMarks({ workspaceRoot, projectId, viewer, conversationId, ids }) {
    const scope = makeDraftKey(workspaceRoot, projectId, viewer, conversationId);
    if (this.corrupted || !scope || ![viewer, conversationId].every(value =>
      typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value))) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    }
    const key = crypto.createHash("sha256").update(scope).digest("hex");
    const previous = this.state.messageMarks;
    if (ids === undefined) return { ok: true, ids: [...(previous?.[key] ?? [])] };
    if (!validMessageIds(ids)) return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    const next = { ...previous };
    if (ids.length) next[key] = [...ids];
    else delete next[key];
    if (Object.keys(next).length > MAX_MARK_SCOPES) return { ok: false, code: "DESKTOP_MARKS_FULL" };
    this.state.messageMarks = next;
    const saved = this.persistAtomic();
    if (!saved.ok) this.state.messageMarks = previous;
    return saved;
  }

  awaySummary({ workspaceRoot, projectId, viewer, summary }) {
    const scope = makeDraftKey(workspaceRoot, projectId, viewer);
    if (this.corrupted || !scope || viewer !== "owner") return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    const key = crypto.createHash("sha256").update(scope).digest("hex");
    const previous = this.state.away;
    if (summary === undefined) return previous?.[key] ? { ok: true, summary: copyAway(previous[key]) } : { ok: true };
    if (!validAway(summary)) return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    this.state.away = Object.fromEntries([
      [key, copyAway(summary)], ...Object.entries(previous ?? {}).filter(([name]) => name !== key),
    ].slice(0, MAX_MARK_SCOPES));
    const saved = this.persistAtomic();
    if (!saved.ok) this.state.away = previous;
    return saved;
  }

  inbox({ workspaceRoot, projectId, viewer, change }) {
    const scope = makeDraftKey(workspaceRoot, projectId, viewer);
    if (this.corrupted || !scope || viewer !== "owner" || (change !== undefined && !validInboxChange(change))) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    }
    const key = crypto.createHash("sha256").update(scope).digest("hex");
    const previous = this.state.inbox;
    if (change === undefined) return { ok: true, entries: inboxEntries(previous?.[key], Date.now()) };
    const next = activeInboxes(previous);
    const entries = next[key] ?? {};
    if (change.until === null) delete entries[change.key];
    else entries[change.key] = change.until;
    if (Object.keys(entries).length) next[key] = entries;
    else delete next[key];
    if (Object.keys(next).length > MAX_MARK_SCOPES || Object.keys(entries).length > MAX_INBOX_ITEMS) {
      return { ok: false, code: "DESKTOP_INBOX_FULL" };
    }
    this.state.inbox = next;
    const saved = this.persistAtomic();
    if (!saved.ok) this.state.inbox = previous;
    return saved;
  }

  // A revision is readable only in its original project. Keep both file
  // paths and unsent comments out of the plaintext preference file.
  reviewProgress(input, safeStorage) {
    const { workspaceRoot, projectId, viewer, kind, id, candidateId, digest, progress } = input;
    const scope = makeDraftKey(workspaceRoot, projectId, viewer);
    if (this.corrupted || !scope || viewer !== "owner" || !["direct", "round"].includes(kind) ||
        ![id, candidateId].every(s => typeof s === "string" && s.length > 0 && s.length <= 256) ||
        typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return { ok: false };
    const key = crypto.createHash("sha256").update(JSON.stringify([scope, kind, id, candidateId, digest])).digest("hex");
    const previous = this.state.reviews ?? {};
    if (!previous[key] && progress == null) return { ok: true };
    const entries = Object.entries(previous).filter(([name]) => key !== name);
    if (progress !== null) {
      try {
        if (!safeStorage?.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === "basic_text") {
          return { ok: false };
        }
        if (progress === undefined) {
          const saved = JSON.parse(safeStorage.decryptString(Buffer.from(previous[key], "base64")));
          return saved.key === key && validReviewProgress(saved.progress)
            ? { ok: true, progress: saved.progress } : { ok: false };
        }
        if (!validReviewProgress(progress)) return { ok: false };
        const data = JSON.stringify({ key, progress });
        if (Buffer.byteLength(data) > MAX_REVIEW_BYTES) return { ok: false };
        entries.unshift([key, safeStorage.encryptString(data).toString("base64")]);
      } catch { return { ok: false }; }
    }
    this.state.reviews = Object.fromEntries(entries.slice(0, MAX_REVIEW_DRAFTS));
    const saved = this.persistAtomic();
    if (!saved.ok) this.state.reviews = previous;
    return saved;
  }

  removeRecentProject(input) {
    const canonical = canonicalizePath(input?.path, false);
    const id = input?.projectId;
    if (!canonical || (id !== null && (typeof id !== "string" || !id.trim()))) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT" };
    }
    const previous = this.state.recentProjects;
    const index = previous.findIndex(item => item && (item.projectId ?? null) === id &&
      canonicalizePath(item.path, false) === canonical);
    if (index < 0) return { ok: false, code: "DESKTOP_RECENT_CHANGED", message: "最近项目已变化，请重新选择。" };
    // Never touch the workspace or its per-identity drafts, marks, or review checkpoints.
    this.state.recentProjects = previous.filter((_, i) => i !== index);
    const saved = this.persistAtomic();
    if (!saved.ok) {
      this.state.recentProjects = previous;
      return saved;
    }
    return { ok: true };
  }

  recordRecentProject(input) {
    if (!input || typeof input.path !== "string" || !input.path.trim()) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "project path is required" };
    }
    const canonical = canonicalizePath(input.path.trim());
    if (!canonical) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "project path must be an absolute path" };
    }
    const normalized = path.resolve(input.path.trim());
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : path.basename(normalized);
    const projectId = typeof input.projectId === "string" && input.projectId.trim() ? input.projectId.trim() : null;
    const previous = this.state.recentProjects;
    const filtered = previous.filter((item) => item.canonicalPath !== canonical &&
      canonicalizePath(item.path, false) !== canonicalizePath(normalized, false));
    const conversationId = input.conversationId ??
      previous.find(item => item.canonicalPath === canonical && item.projectId === projectId)?.conversationId;
    if (conversationId !== undefined &&
        (!projectId || typeof conversationId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(conversationId))) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid conversation id" };
    }
    this.state.recentProjects = [
      {
        path: normalized,
        canonicalPath: canonical,
        projectId,
        conversationId,
        name,
        lastOpenedAt: new Date().toISOString(),
      },
      ...filtered,
    ].slice(0, MAX_RECENT_PROJECTS);
    const saved = this.persistAtomic();
    if (!saved.ok) {
      this.state.recentProjects = previous;
      return saved;
    }
    return this.listRecentProjects();
  }

  readDraft(arg1, arg2, arg3) {
    let workspaceRoot;
    let projectId;
    let viewer;
    if (arg1 && typeof arg1 === "object") {
      workspaceRoot = arg1.workspaceRoot;
      projectId = arg1.projectId;
      viewer = arg1.viewer;
    } else {
      workspaceRoot = arg1;
      projectId = arg2;
      viewer = arg3;
    }

    const canonicalRoot = canonicalizePath(workspaceRoot);
    if (!canonicalRoot) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "workspaceRoot must be a valid absolute path" };
    }
    const conversationId = typeof arg1 === "object" ? arg1.conversationId : undefined;
    const key = makeDraftKey(workspaceRoot, projectId, viewer, conversationId);
    if (!key) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "workspaceRoot and projectId are required" };
    }
    if (this.corrupted) {
      return {
        ok: false,
        code: "DESKTOP_STATE_CORRUPT",
        corrupted: true,
        message: `桌面状态文件已损坏（${this.corruptReason || "格式错误"}），已保留原文件。`,
      };
    }
    const normalizedRoot = path.resolve(String(workspaceRoot).trim());
    const pid = String(projectId).trim();
    const v = String(viewer || "owner").trim() || "owner";
    const entry = this.state.drafts[key];
    if (entry === undefined) {
      return {
        ok: true,
        legacyUnboundDraftCount: this.legacyUnboundDraftCount,
        legacyRecoveryNotice: this.legacyRecoveryNotice,
        data: {
          workspaceRoot: normalizedRoot,
          canonicalWorkspaceRoot: canonicalRoot,
          projectId: pid,
          viewer: v,
          revision: 0,
          body: "",
          selectedRoleIds: [],
          hadAttachments: false,
          attachmentDescriptions: [],
        },
      };
    }
    const parked = v === "owner" && parkedDraft(entry?.parked);
    if (!entry || entry.projectId !== pid || entry.viewer !== v || !isValidExpectedRevision(entry.revision) ||
        (entry.canonicalWorkspaceRoot !== undefined && entry.canonicalWorkspaceRoot !== canonicalRoot) ||
        !validStoredFields({ attachmentDescriptions: [], ...entry }) || (entry.parked !== undefined && !parked)) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "草稿读取失败，已保留本地记录。" };
    }
    return {
      ok: true,
      legacyUnboundDraftCount: this.legacyUnboundDraftCount,
      legacyRecoveryNotice: this.legacyRecoveryNotice,
      data: {
        workspaceRoot: entry.workspaceRoot || normalizedRoot,
        canonicalWorkspaceRoot: entry.canonicalWorkspaceRoot || canonicalRoot,
        projectId: entry.projectId,
        viewer: entry.viewer,
        revision: entry.revision,
        ...(parked && { parked }),
        ...draftFields(entry),
      },
    };
  }

  writeDraft(input) {
    if (!input || typeof input !== "object") {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "draft payload is required" };
    }
    const canonicalRoot = canonicalizePath(input.workspaceRoot);
    if (!canonicalRoot) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "workspaceRoot must be a valid absolute path" };
    }
    const key = makeDraftKey(input.workspaceRoot, input.projectId, input.viewer, input.conversationId);
    if (!key) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "workspaceRoot and projectId are required" };
    }
    if (!isValidExpectedRevision(input.expectedRevision)) {
      return {
        ok: false,
        code: "DESKTOP_INVALID_INPUT",
        message: "expectedRevision must be a non-negative safe integer",
      };
    }
    if (this.corrupted) {
      return {
        ok: false,
        code: "DESKTOP_STATE_CORRUPT",
        corrupted: true,
        message: `桌面状态文件已损坏（${this.corruptReason || "格式错误"}），已保留原文件未覆盖。`,
      };
    }
    const body = typeof input.body === "string" ? input.body : "";
    if (input.workTaskId !== undefined &&
        (typeof input.workTaskId !== "string" || input.workTaskId.length > 256)) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid draft task" };
    }
    if (Buffer.byteLength(body, "utf8") > MAX_DRAFT_BODY_BYTES) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "draft body exceeds size limit" };
    }
    const normalizedRoot = path.resolve(String(input.workspaceRoot).trim());
    const pid = String(input.projectId).trim();
    const v = String(input.viewer || "owner").trim() || "owner";
    const previous = this.readDraft(input);
    if (!previous.ok) return previous;
    const current = previous.data;
    const currentRev = current.revision;
    if (input.expectedRevision !== currentRev) {
      return {
        ok: false,
        code: "DESKTOP_STATE_CONFLICT",
        message: `draft revision conflict: expected ${input.expectedRevision}, actual ${currentRev}`,
        data: current,
      };
    }
    // An older renderer omits parked. Only explicit null clears that slot.
    const candidate = input.parked === undefined ? current.parked : input.parked;
    const parked = v === "owner" && parkedDraft(candidate);
    if ((candidate != null && !parked) || (input.intent !== undefined && !["plan", "build"].includes(input.intent))) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "无法保存暂存草稿，请检查草稿内容和长度。" };
    }
    const nextRev = currentRev + 1;
    const nextEntry = {
      workspaceRoot: normalizedRoot,
      canonicalWorkspaceRoot: canonicalRoot,
      projectId: pid,
      viewer: v,
      revision: nextRev,
      ...draftFields(input),
      ...(parked && { parked }),
      updatedAt: new Date().toISOString(),
    };
    const prevEntry = this.state.drafts[key];
    this.state.drafts[key] = nextEntry;
    const saved = this.persistAtomic();
    if (!saved.ok) {
      // Roll back in-memory mutation if atomic disk persistence failed
      if (prevEntry === undefined) {
        delete this.state.drafts[key];
      } else {
        this.state.drafts[key] = prevEntry;
      }
      return saved;
    }
    return { ok: true, data: nextEntry };
  }
}

module.exports = {
  DesktopStateStore,
  STATE_SCHEMA_VERSION,
  STATE_FILENAME,
  LEGACY_STATE_FILENAME,
  canonicalizePath,
  makeDraftKey,
  isValidExpectedRevision,
  validInboxChange,
};
