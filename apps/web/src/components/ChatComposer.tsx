import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { AtIcon, CloseIcon, PaperclipIcon, PencilIcon, SendIcon } from "./Icons.tsx";
import { TaskChoice } from "./TaskChoice.tsx";
import { QuestionPicker, type QuestionHistory } from "./QuestionPicker.tsx";
import { formatShortcut } from "../platform.ts";
import { discussionGroupIssue } from "../../../../packages/contracts/review.ts";
import { labelFor, mentionPattern } from "../../../../packages/contracts/mentions.ts";
import { roleToneClass } from "../role-tone.ts";
import { draftText, emptyContent, hasDraftContent, type DraftContent } from "./composer-draft.ts";
import { codeQuotePreview } from "./codeQuote.ts";
import { useComposerDraft } from "./useComposerDraft.ts";
import type { WorkspaceBinding } from "../types.ts";
import { DirectExecutionLine, useDirectExecution, type PreviewPost } from "../features/workbench/ExecutionPreview.tsx";
import "./ChatComposer.css";
import { Attachments } from "./Attachments.tsx";

export interface ComposerRole {
  id: string;
  name: string;
  kind: string;
  agentConfig: string;
  backend?: string;
  model?: string | null;
  effort?: string | null;
  providerStatus?: string;
  configVersion?: number;
  configValid?: boolean;
}

export interface ComposerMessage {
  directExecution?: { roleId: string; configVersion: number };
  workTaskId?: string;
  body: string;
  roleId: string | null;
  mentions: string[];
  attachments: Array<{ name: string; mime: string; data: string }>;
}

// Shared by the size check, the original submission and all transport retries.
export function messageRequest(message: ComposerMessage, requestId: string, mode: "plan" | "build",
    conversationId: string, workspaceBinding?: WorkspaceBinding | null) {
  return { ...message, requestId, mode, conversationId, workspaceBinding, author: "user", autoDispatch: true };
}

interface MentionRange { start: number; end: number; query: string }

function mentionAt(value: string, cursor: number): MentionRange | null {
  // Ignore email addresses and pasted URLs. Accept both input method variants.
  const match = /(?:^|[\s，。！？、：；\u3400-\u9fff])([@＠])([^\s@＠，。！？、：；]*)$/u.exec(value.slice(0, cursor));
  return match ? { start: cursor - match[2].length - 1, end: cursor, query: match[2] } : null;
}

function editorPosition(el: HTMLTextAreaElement) {
  return { width: el.clientWidth, height: el.clientHeight, top: el.scrollTop,
    bottom: Math.max(0, el.scrollHeight - el.clientHeight) };
}

type NamedMember = ComposerRole & { label: string };

// Only an address at the start of the request is a likely missed recipient.
// A pasted name never becomes a routing instruction without an explicit choice.
function unresolvedAddress(body: string, members: NamedMember[], selected: string[], literal: string[]) {
  let start = body.length - body.trimStart().length;
  while (body[start] === "@" || body[start] === "＠") {
    const text = body.slice(start + 1);
    let name = "";
    for (const member of members) {
      for (const label of [member.label, member.name]) {
        if (label.length <= name.length || !text.startsWith(label)) continue;
        const suffix = text.slice(label.length);
        if (/^(?:$|[\s，。；！？、：,!?;:]|\.(?![a-z0-9]))/i.test(suffix) && !suffix.startsWith("://")) name = label;
      }
    }
    if (!name) return;
    const end = start + 1 + name.length;
    const choices = members.filter(member => member.name === name || member.label === name);
    if (!literal.includes(name) && !choices.some(member => selected.includes(member.id) && member.label === name)) {
      return { start, end, name, choices };
    }
    start = end + /^[\s，、,]*/.exec(body.slice(end))![0].length;
  }
}

async function encodeFile(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Encode in multiples of three to keep padding at the end of the payload.
  const chunk = 3 * 8192;
  let data = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    data += btoa(String.fromCharCode(...bytes.subarray(i, i + chunk)));
  }
  return { name: file.name, mime: file.type || "application/octet-stream", data };
}

export function ChatComposer({
  workspaceRoot = "",
  workspaceBinding,
  previewPost,
  onMembers,
  onReady,
  onDraftPresence,
  projectId = "",
  conversationId = null,
  tasks = [],
  onTaskMessages,
  targetScope,
  boardEntry,
  onTarget,
  switching = false,
  overlayOpen = false,
  viewer = "owner",
  roles,
  readOnly = false,
  unbound = false,
  onUnboundSend,
  workMode = "plan",
  modePending = false,
  modeError,
  onWorkModeChange,
  onCreatePlan,
  reuse,
  quoteRef,
  starterPrompt = null,
  mentionInsert = null,
  onSend,
}: {
  workspaceRoot?: string;
  workspaceBinding?: WorkspaceBinding | null;
  previewPost?: PreviewPost;
  onMembers?: (opener: HTMLElement) => void;
  onReady?: () => void;
  onDraftPresence?: (id: string, present: boolean) => void;
  projectId?: string;
  conversationId?: string | null;
  tasks?: { id: string; label: string; status?: string }[];
  onTaskMessages: (id: string) => void;
  targetScope: string;
  boardEntry?: { taskId?: string };
  onTarget: (target: { scope: string; id?: string }) => void;
  switching?: boolean;
  overlayOpen?: boolean;
  viewer?: string;
  roles: ComposerRole[];
  sending?: boolean;
  readOnly?: boolean;
  unbound?: boolean;
  onUnboundSend?: () => void;
  workMode?: "plan" | "build";
  modePending?: boolean;
  modeError?: string;
  onWorkModeChange?: (mode: "plan" | "build") => void;
  onCreatePlan?: (text: string, taskId?: string) => void;
  reuse?: QuestionHistory;
  quoteRef?: Ref<(text: string) => boolean>;
  starterPrompt?: { text: string; seq: number } | null;
  mentionInsert?: { roleId: string; roleName: string; seq: number } | null;
  onSend: (message: ComposerMessage, requestId: string) => Promise<boolean | { saved: boolean; notice: string }>;
}) {
  const { draft, content, parked, swaps = 0, warning, loading, restored } =
    useComposerDraft(workspaceRoot, projectId, viewer, conversationId ?? "default", readOnly);
  const { body, quote, files, missing } = content;
  const messageText = useMemo(() => draftText(content), [body, quote]);
  const hasDraft = hasDraftContent(content);
  const hasEitherDraft = hasDraft || !!parked;
  const editorKey = JSON.stringify([targetScope, swaps]);
  useEffect(() => {
    if (viewer === "owner" && conversationId && !loading && !readOnly && !switching) {
      onDraftPresence?.(conversationId, hasEitherDraft);
    }
  }, [viewer, conversationId, loading, readOnly, switching, hasEitherDraft, onDraftPresence]);
  const [taskChoices, setTaskChoices] = useState<Record<string, string>>({});
  const [handledEntry, setHandledEntry] = useState<typeof boardEntry>();
  const disabled = readOnly || switching || loading;
  // A new link (or restoring a pre-task draft) must not silently retarget
  // existing text, mentions or files. Only a blank composer may infer a task.
  const choiceKey = targetScope;
  const chosen = taskChoices[choiceKey];
  // Each board click creates a new bookmark, including a second click on
  // the same task. Consume it once, after the destination draft has loaded.
  const entering = boardEntry && boardEntry !== handledEntry && !disabled;
  const fromBoard = entering && !hasEitherDraft && !quote ? tasks.find(t => t.id === boardEntry.taskId)?.id : undefined;
  const choice = hasEitherDraft ? content.workTaskId ?? "" :
    fromBoard ?? chosen ?? (tasks.length === 1 ? tasks[0].id : "");
  const workTaskId = tasks.find(t => t.id === choice)?.id;
  const taskMissing = !!choice && !workTaskId && hasEitherDraft;
  useLayoutEffect(() => {
    if (!loading && !switching) onTarget({ scope: targetScope, id: workTaskId });
  }, [workTaskId, targetScope, loading, switching, onTarget]);
  // Clearing a protected draft later must not activate a skipped navigation.
  const restoredChoice = (restored || entering) && !disabled && hasDraft && !taskMissing && tasks.length > 0
    ? content.workTaskId : undefined;
  useLayoutEffect(() => {
    if (entering) setHandledEntry(boardEntry);
    const next = fromBoard ?? (chosen === undefined ? restoredChoice : undefined);
    if (next !== undefined && next !== chosen) {
      setTaskChoices(previous => ({ ...previous, [choiceKey]: next }));
    }
  }, [entering, boardEntry, fromBoard, chosen, choiceKey, restoredChoice]);
  // A fresh identity cancels a pending attachment read even after A → B → A.
  const sendScope = useMemo(() => ({ draft, targetScope, workTaskId, taskMissing, workMode, disabled, modePending, swaps }),
    [draft, targetScope, workTaskId, taskMissing, workMode, disabled, modePending, swaps]);
  const sendScopeRef = useRef<typeof sendScope | null>(sendScope);
  useLayoutEffect(() => {
    sendScopeRef.current = sendScope;
    return () => { sendScopeRef.current = null; };
  }, [sendScope]);

  const [menuRange, setMenu] = useState<MentionRange | null>(null);
  const [literal, setLiteral] = useState<string[]>([]);
  const correction = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (literal.length) setLiteral([]);
  }, [draft, choice, workMode, body]);
  const [moreOpen, setMoreOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const editHint = useId();
  const moreButton = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dragging, setDragging] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const composing = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const focusAfterSwap = useRef<typeof draft | null>(null);
  const quoteArea = useRef<HTMLTextAreaElement>(null);
  const preview = useMemo(() => codeQuotePreview(quote), [quote]);
  const [editingQuote, setEditingQuote] = useState(false);
  useLayoutEffect(() => {
    const el = quoteArea.current;
    if (editingQuote && preview && el && document.activeElement !== el) {
      el.focus({ preventScroll: true });
      el.setSelectionRange(preview.start, preview.start);
    }
  }, [editingQuote]);
  const fileInput = useRef<HTMLInputElement>(null);
  const listId = useId();
  const nextCaret = useRef<number | null>(null);
  const [picker, setPicker] = useState<{
    scope: typeof sendScope; content: DraftContent; start: number; caret: number;
    direction: HTMLTextAreaElement["selectionDirection"]; top: number;
  }>();
  const canReuse = !!reuse && !disabled && !overlayOpen && !preparing && !modePending && viewer === "owner" &&
    !!conversationId && reuse.conversationId === conversationId && !!reuse.latest.length;
  const picking = canReuse && picker?.scope === sendScope && picker.content === content;
  useLayoutEffect(() => {
    if (picker && !picking) setPicker(undefined);
  }, [picker, picking]);
  const openPicker = () => {
    if (!canReuse || composing.current || !area.current || document.querySelector("dialog[open]")) return;
    setMenu(null);
    setMoreOpen(false);
    const el = area.current;
    // Keep selected text too. Inserting a previous question never replaces it.
    setPicker({ scope: sendScope, content, start: el.selectionStart, caret: el.selectionEnd,
      direction: el.selectionDirection, top: el.scrollTop });
    el.focus({ preventScroll: true });
  };
  const closePicker = () => {
    const el = area.current;
    setPicker(undefined);
    if (picker && el && draft.getSnapshot().content === picker.content && sendScopeRef.current === picker.scope) {
      el.setSelectionRange(picker.start, picker.caret, picker.direction);
      el.scrollTop = picker.top;
    }
  };
  const beforeToggle = useRef<ReturnType<typeof editorPosition> | null>(null);
  const toggleExpanded = () => {
    const el = area.current;
    if (!el || disabled || composing.current) return;
    // Measure before changing the layout. Electron can defer the scroll event
    // from Ctrl+End or a wheel gesture until after the next key or click.
    beforeToggle.current = editorPosition(el);
    setMenu(null);
    setExpanded(!expanded);
    el.focus({ preventScroll: true });
  };

  const members = useMemo(() => roles.map(role => ({ ...role, label: labelFor(role, roles) })), [roles]);
  const validMentions = (text: string) => content.selected.filter(id => {
    const member = members.find(item => item.id === id);
    return member && mentionPattern(member.label).test(text);
  });
  const selected = validMentions(body);
  const direct = workMode === "build";
  // The project owns the conversation mode. Switching a draft must neither
  // change it silently nor execute a question as a quick change.
  const intent = content.intent ?? (parked ? "plan" : undefined);
  const chooseMode = !!intent && workMode !== intent;
  const staleMember = !!intent && selected.length !== content.selected.length;
  const limit = direct ? 1 : 2;
  const mentionLimitText = direct ? "快速修改只能指定一位实施成员" : "每条消息最多提及 2 位成员";
  const invalidMention = direct && (content.selected.length !== selected.length ||
    members.some(m => !selected.includes(m.id) && mentionPattern(m.label).test(body)));
  const preflight = useDirectExecution({
    enabled: direct && !disabled && !taskMissing && !overlayOpen && !chooseMode, owner: viewer === "owner", binding: workspaceBinding,
    conversationId, workTaskId, selected, members, invalidMention, post: previewPost,
  });
  const { directExecution } = preflight;
  const groupIssue = direct ? null : discussionGroupIssue(
    members.filter(m => selected.includes(m.id)).map(m => m.backend || m.agentConfig),
  );
  const address = !direct && !disabled ? unresolvedAddress(body, members, selected, literal) : undefined;
  const blocked = chooseMode || staleMember || taskMissing || modePending || missing !== null || !!address ||
    (direct ? !directExecution : !!groupIssue);
  const pin = JSON.stringify([directExecution, groupIssue]);
  const pinRef = useRef(pin);
  useLayoutEffect(() => { pinRef.current = pin; }, [pin]);
  const candidates = selected.length >= limit ? [] : members.filter(member => !selected.includes(member.id) &&
    (!menuRange?.query || [member.label, member.model, member.agentConfig, member.kind].join(" ")
      .toLowerCase().includes(menuRange.query.toLowerCase())));
  const menu = address && !candidates.length ? null : menuRange;
  const current = active < candidates.length ? active : 0;

  useLayoutEffect(() => {
    setMenu(null);
    setEditingQuote(false);
    setMoreOpen(false);
    setExpanded(false);
    setError("");
    setNotice("");
    setDragging(false);
    composing.current = false;
    nextCaret.current = null;
    beforeToggle.current = null;
    if (fileInput.current) fileInput.current.value = "";
  }, [draft]);

  useEffect(() => {
    if (overlayOpen || disabled) { setMenu(null); setMoreOpen(false); }
    else onReady?.();
  }, [overlayOpen, disabled, draft, onReady]);

  useLayoutEffect(() => {
    if (menu) document.getElementById(listId + "-" + current)?.scrollIntoView({ block: "nearest" });
  }, [menu, listId, current]);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const resize = (follow: boolean, top: number) => {
      if (expanded) {
        // The same textarea fills the available space, preserving selection and undo.
        el.style.height = "";
        el.style.overflowY = "";
      } else {
        el.style.height = "auto";
        el.style.height = el.scrollHeight + "px";
        el.style.overflowY = el.scrollHeight > el.clientHeight ? "auto" : "hidden";
      }
      el.scrollTop = follow && el.selectionStart === el.value.length ? el.scrollHeight : top;
    };
    const before = beforeToggle.current;
    beforeToggle.current = null;
    // Ordinary typing should never pull a reader back to the end.
    resize(!!before && before.bottom - before.top <= 2, before?.top ?? el.scrollTop);
    let last = editorPosition(el);
    const recordScroll = () => {
      // Reflow can dispatch a scroll before ResizeObserver runs.
      if (last.width === el.clientWidth && last.height === el.clientHeight) last = editorPosition(el);
    };
    el.addEventListener("scroll", recordScroll);
    const observer = new ResizeObserver(() => {
      const current = editorPosition(el);
      if (!current.height || !current.width ||
          (last.width === current.width && last.height === current.height)) return;
      // A late scroll may still refer to the old bottom. If wrapping has
      // shifted the viewport, retain a previously visible end unless the
      // reader has scrolled up. Ignore fractional CSS pixels from scaling.
      const follow = Math.abs(last.bottom - current.top) <= 2 ||
        (last.bottom - last.top <= 2 && current.top >= Math.min(last.bottom, current.bottom) - 2);
      resize(follow, current.top);
      last = editorPosition(el);
    });
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", recordScroll);
      observer.disconnect();
    };
  }, [body, expanded, editorKey]);

  useLayoutEffect(() => {
    const el = area.current;
    const request = focusAfterSwap.current;
    focusAfterSwap.current = null;
    if (!el || request !== draft || disabled) return;
    el.focus({ preventScroll: true });
    const caret = content.caret;
    el.setSelectionRange(caret?.start ?? el.value.length, caret?.end ?? el.value.length,
      caret?.backward ? "backward" : "forward");
  }, [draft, swaps]);

  useLayoutEffect(() => {
    if (nextCaret.current !== null) {
      const el = area.current;
      el?.setSelectionRange(nextCaret.current, nextCaret.current);
      if (el && nextCaret.current === el.value.length) el.scrollTop = el.scrollHeight;
      nextCaret.current = null;
    }
  }, [body]);

  const edit = (partial: Partial<DraftContent>) => {
    draft.update({ ...content, selected, workTaskId: taskMissing ? choice : workTaskId ?? "", intent, ...partial });
    setError("");
    setNotice("");
  };

  const canPark = !!conversationId && !unbound && draft.canSwap;
  const swapDisabled = disabled || overlayOpen || preparing || modePending || picking;
  const swapLabel = parked ? hasDraft ? "切换草稿" : "继续草稿" : "暂存草稿";
  const swapDraft = () => {
    const el = area.current;
    if (!el || !canPark || swapDisabled || composing.current || !hasEitherDraft ||
        draft.getSnapshot().content !== content) return;
    focusAfterSwap.current = draft;
    if (!draft.swap(workMode, { start: el.selectionStart, end: el.selectionEnd,
      backward: el.selectionDirection === "backward" })) {
      focusAfterSwap.current = null;
      return;
    }
    setMenu(null);
    setMoreOpen(false);
    setEditingQuote(false);
    setLiteral([]);
    setError("");
    setNotice("");
    nextCaret.current = null;
    void draft.flush();
  };
  const selectMode = (mode: "build" | "plan") => {
    if (intent && intent !== mode) draft.update({ ...content, intent: mode });
    onWorkModeChange?.(mode);
  };

  const insertQuestion = (text: string, dismiss: () => void) => {
    const el = area.current;
    if (!el || !picking || !picker || composing.current || sendScopeRef.current !== picker.scope ||
        draft.getSnapshot().content !== picker.content) return false;
    const head = body.slice(0, picker.caret);
    const tail = body.slice(picker.caret);
    const addition = (head && !head.endsWith("\n") ? "\n" : "") + text.replace(/\r\n?/g, "\n") +
      (tail && !tail.startsWith("\n") ? "\n" : "");
    const value = head + addition + tail;
    // Existing recipients belong to this draft. Don't split an active @name
    // or turn a name found in the previous question into a new delivery.
    if (validMentions(value).length !== selected.length) return false;
    dismiss();
    // Put the edit on the textarea's own undo stack, like a single paste.
    // The native input event normally updates the draft through onChange.
    el.focus({ preventScroll: true });
    el.setSelectionRange(picker.caret, picker.caret);
    nextCaret.current = head.length + addition.length;
    try {
      if (document.activeElement === el) document.execCommand("insertText", false, addition);
    } catch { /* Browsers without insertText still support controlled input. */ }
    if (draft.getSnapshot().content === picker.content) {
      edit({ body: value });
    }
    setMenu(null);
    return true;
  };

  const chooseTask = (id: string) => {
    if (disabled || (id && !tasks.some(task => task.id === id))) return;
    setTaskChoices(previous => ({ ...previous, [choiceKey]: id }));
    if (hasEitherDraft) draft.update({ ...content, workTaskId: id });
    setMenu(null);
    setError("");
    setNotice("");
  };

  // Insert synchronously into the active draft only. Do not queue a request
  // across a conversation change, an attachment read or an IME session.
  useImperativeHandle(quoteRef, () => (text: string) => {
    if (disabled || overlayOpen || preparing || composing.current || viewer !== "owner" ||
        draft.getSnapshot().content !== content || !text.trim()) return false;
    const excerpt = text.replace(/\r\n?/g, "\n");
    setMenu(null);
    edit({ quote: quote?.trim() ? quote + "\n\n" + excerpt : excerpt });
    area.current?.focus({ preventScroll: true });
    area.current?.setSelectionRange(body.length, body.length);
    // Keep a second excerpt visible even after a multi-page quotation.
    if (quote) requestAnimationFrame(() => {
      const el = quoteArea.current;
      if (el && sendScopeRef.current === sendScope && document.activeElement !== el) el.scrollTop = el.scrollHeight;
    });
    return true;
  });

  const change = (value: string, cursor: number) => {
    edit({ body: value, selected: validMentions(value) });
    setMenu(mentionAt(value, cursor));
    setActive(0);
  };

  const confirmAddress = (member?: NamedMember) => {
    if (!address) return;
    setMenu(null);
    if (member) {
      const before = body.slice(0, address.start);
      const prefix = before && !/\s$/.test(before) ? before + " " : before;
      const value = prefix + "@" + member.label + body.slice(address.end);
      edit({ body: value, selected: [...new Set([...validMentions(value), member.id])] });
    } else {
      setLiteral([...literal, address.name]);
    }
    area.current?.focus({ preventScroll: true });
  };

  const addMention = (member: typeof members[number], range: MentionRange | null) => {
    setMenu(null);
    area.current?.focus();
    if (selected.includes(member.id)) return;
    if (selected.length >= limit) {
      setError(mentionLimitText + "。请先移除一位。");
      return;
    }
    // Picking from the toolbar or inspector also resolves the existing
    // address instead of inserting a second copy at the caret.
    if ((!range || range.start === range.end) && address?.choices.includes(member)) {
      confirmAddress(member);
      return;
    }
    const before = body.slice(0, range?.start ?? body.length);
    const after = body.slice(range?.end ?? body.length);
    const prefix = before + (before && !/\s$/.test(before) ? " " : "") + "@" + member.label + " ";
    const nextBody = prefix + after.replace(/^ /, "");
    nextCaret.current = prefix.length;
    edit({ body: nextBody, selected: [...validMentions(nextBody), member.id] });
  };

  const removeMention = (member: typeof members[number]) => {
    const value = body.replace(mentionPattern(member.label), "$1");
    edit({ body: body.startsWith("@") ? value.replace(/^ /, "") : value, selected: selected.filter(id => id !== member.id) });
    area.current?.focus();
  };

  const lastStarter = useRef(0);
  useEffect(() => {
    if (loading || !starterPrompt || starterPrompt.seq === lastStarter.current) return;
    lastStarter.current = starterPrompt.seq;
    if (disabled) return;
    const value = (body.trim() ? body + "\n" : "") + starterPrompt.text;
    change(value, value.length);
    area.current?.focus();
  }, [starterPrompt?.seq, loading]);

  const lastMention = useRef(0);
  useEffect(() => {
    if (loading || !mentionInsert || mentionInsert.seq === lastMention.current) return;
    lastMention.current = mentionInsert.seq;
    if (disabled) return;
    const member = members.find(item => item.id === mentionInsert.roleId);
    if (member) addMention(member, null);
  }, [mentionInsert?.seq, loading]);

  const addFiles = (incoming: FileList | null) => {
    if (disabled || !incoming?.length) return;
    const additions = Array.from(incoming);
    // One manual selection replaces at most one reminder. Legacy drafts without
    // metadata need an explicit choice, even after unrelated files are added.
    let remaining = missing;
    if (missing?.length) {
      const outstanding = [...missing];
      for (const file of additions) {
        const index = outstanding.findIndex(desc => desc.name === file.name && desc.size === file.size);
        if (index !== -1) outstanding.splice(index, 1);
      }
      remaining = outstanding.length ? outstanding : null;
    }
    edit({ files: [...files, ...additions], missing: remaining });
    setMenu(null);
  };

  // The local HTTP endpoint accepts up to 4,000,000 bytes including JSON,
  // metadata and Base64. Check before reading large files into memory.
  const tooLarge = useMemo(() => {
    const encodedBytes = files.reduce((size, f) => size + 4 * Math.ceil(f.size / 3), 0);
    if (encodedBytes >= 4_000_000) return true;
    const envelope = messageRequest({
      roleId: null, body: messageText, workTaskId, mentions: selected, directExecution,
      attachments: files.map(f => ({ name: f.name, mime: f.type || "application/octet-stream", data: "" })),
    }, "0".repeat(36), workMode, conversationId ?? "default", workspaceBinding);
    return encodedBytes + new TextEncoder().encode(JSON.stringify(envelope)).length > 4_000_000;
  }, [messageText, files, content.selected, workTaskId, workMode, conversationId, workspaceBinding, pin, members]);

  const submit = async () => {
    if (disabled || blocked || preparing || composing.current || tooLarge || (!body.trim() && !files.length)) return;
    if (unbound) {
      setError("请先选择一个项目目录");
      onUnboundSend?.();
      return;
    }
    setPreparing(true);
    setMenu(null);
    let attachments: ComposerMessage["attachments"];
    try {
      attachments = await Promise.all(files.map(encodeFile));
    } catch {
      if (sendScopeRef.current === sendScope) setError("附件读取失败，草稿和附件已保留。");
      return;
    } finally {
      setPreparing(false);
    }
    if (sendScopeRef.current !== sendScope || pin !== pinRef.current) {
      if (sendScopeRef.current?.draft === draft) setError("发送位置或模式已变化，原消息未发送，请核对后重试。");
      return;
    }
    // Do not erase typing, new files, or changed recipients while encoding.
    const latest = draft.getSnapshot().content;
    if (latest === content) {
      draft.update(emptyContent());
      setExpanded(false);
      setError("");
      setNotice("");
      void draft.flush();
    } else if (files.length) {
      // Keep new attachments but never silently re-send one from the snapshot.
      draft.update({ ...latest, files: latest.files.filter(file => !files.includes(file)) });
    }
    const result = await onSend({ workTaskId, body: messageText, roleId: null, mentions: selected, attachments, directExecution }, crypto.randomUUID());
    // Transport errors and idempotent retries belong to the pending bubble.
    if (sendScopeRef.current === sendScope && !draft.getSnapshot().content.body &&
        typeof result === "object" && result.saved && result.notice) {
      setNotice(result.notice);
    }
  };

  const openPlan = () => {
    if (taskMissing) return;
    setMoreOpen(false);
    moreButton.current?.focus();
    if (files.length || selected.length || missing !== null) {
      setError("这条消息包含附件或指定成员。请先" + (workMode === "build" ? "切换至「讨论」并" : "") +
        "发送，再点击消息下方的「整理为方案」。");
      return;
    }
    onCreatePlan?.(messageText, workTaskId);
  };

  const placeholder = readOnly ? "只读恢复副本" : loading ? "正在读取草稿…"
    : workMode === "build" ? "描述要修改的内容，确认差异后再应用…"
      : "描述需求，或 @成员 一起讨论…";
  const empty = !body.trim() && files.length === 0;
  const canPlan = onCreatePlan && viewer === "owner" && !readOnly && !unbound && !taskMissing;

  return (
    <section className="composer float-bottom-wrap" aria-label="composer">
      <div className="float-bottom-inner">
        <div className={"composer-pill composer-editor" + (expanded ? " is-expanded" : "") +
            (workMode === "build" ? " mode-build" : "") + (dragging ? " is-dragging" : "")}
          onDragOver={event => {
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = disabled ? "none" : "copy";
            setDragging(!disabled);
          }}
          onDragLeave={event => {
            if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
          }}
          onDrop={event => {
            setDragging(false);
            if (!event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            addFiles(event.dataTransfer.files);
          }}
        >
          {menu && (
            <ul id={listId} className="mention-menu float-popover" role="listbox" aria-label="mention-candidates">
              {candidates.length === 0 && <li className="popover-head" role="presentation">
                {selected.length >= limit ? mentionLimitText : roles.length ? "没有匹配的其他成员" : "暂时没有成员，请先在设置中添加"}
              </li>}
              {candidates.map((member, index) => {
                const backend = member.model || [member.backend, member.agentConfig].find(value => value && value !== "none");
                return (
                  <li key={member.id} id={listId + "-" + index} role="option" aria-selected={index === current}
                    className={"popover-item" + (index === current ? " active" : "")}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => addMention(member, menu)}
                  >
                    <span className={`mention-name role-identity ${roleToneClass(member.id, roles)}`}>@{member.label}</span>
                    <span className="mention-kind">
                      {member.kind === "implementation" ? "实施" : member.kind === "review" ? "审核" : member.kind === "discussion" ? "讨论" : member.kind}
                    </span>
                    <span className="mention-model">{backend ? [backend, member.effort].filter(Boolean).join(" · ") : "未配置模型"}</span>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="composer-context">
          {parked && canPark && !switching && <button type="button" disabled={swapDisabled}
            className="composer-parked" aria-label={swapLabel} aria-keyshortcuts="Control+S Meta+S"
            title={swapLabel + " (" + formatShortcut("S") + ")"} onClick={swapDraft}>
            <PencilIcon size={14} />
            <strong>{swapLabel}</strong>
            <span>{(parked.body.trim() || parked.quote?.trim() || parked.files[0]?.name ||
              parked.missing?.[0]?.name || "未发出的草稿").slice(0, 96)}</span>
          </button>}
          {(tasks.length > 0 || taskMissing) && !switching && <TaskChoice key={choiceKey}
            tasks={tasks} value={workTaskId ?? ""} unavailable={taskMissing}
            onTaskMessages={onTaskMessages}
            disabled={disabled} overlayOpen={overlayOpen} onChoose={chooseTask}
            focusComposer={() => area.current?.focus({ preventScroll: true })} />}

          {chooseMode && !modePending && !switching && <p role="status" className="composer-mode-check">
            请先选择「讨论」或「快速修改」，再发送消息。
          </p>}
          {staleMember && <p role="alert" className="composer-mode-check">草稿中的成员有变化，请编辑消息核对提及。</p>}
          {direct && !chooseMode && !taskMissing && !readOnly && !switching && <DirectExecutionLine status={preflight} onSettings={onMembers} />}

          {(selected.length > 0 || files.length > 0) && (
            <div className="composer-chips">
              {selected.map(id => {
                const member = members.find(item => item.id === id)!;
                return (
                  <span key={id} className="composer-chip" title={[member.label, member.model].filter(Boolean).join(" · ")}>
                    <span className={`role-identity ${roleToneClass(member.id, roles)}`}>@{member.label}</span>
                    <button type="button" disabled={disabled} aria-label={"移除 " + member.name} onClick={() => removeMention(member)}>
                      <CloseIcon size={14} />
                    </button>
                  </span>
                );
              })}
              {files.length > 0 && <Attachments key={editorKey} files={files} disabled={disabled}
                remove={index => edit({ files: files.filter((_, i) => i !== index) })} />}
            </div>
          )}

          {quote !== undefined && (
            <div className="composer-quote">
              {preview && !editingQuote && <button type="button" className="composer-code-quote" disabled={disabled}
                aria-label={"编辑引用 · " + preview.label} title="编辑引用" onClick={() => setEditingQuote(true)}>
                <strong><span>{preview.label}</span>{preview.earlier && <small>另有引用</small>}<PencilIcon /></strong>
                <code>{preview.summary}</code>
              </button>}
              <textarea key={"quote-" + editorKey} ref={quoteArea} aria-label="引用内容" title="编辑引用" rows={1} value={quote} disabled={disabled}
                hidden={!!preview && !editingQuote}
                onFocus={() => setEditingQuote(true)}
                onChange={event => edit({ quote: event.target.value })}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={() => { composing.current = false; }}
                onBlur={event => {
                  setEditingQuote(false);
                  event.currentTarget.scrollTop = 0;
                  if (!quote.trim()) edit({ quote: undefined });
                  void draft.flush();
                }}
                onKeyDown={event => {
                  if (event.key === "Escape" && !composing.current && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    area.current?.focus();
                  }
                }} />
              <button type="button" aria-label="移除引用" title="移除引用" disabled={disabled}
                onMouseDown={event => event.preventDefault()}
                onClick={() => { edit({ quote: undefined }); area.current?.focus(); }}>
                <CloseIcon size={15} />
              </button>
            </div>
          )}
          {address && !menu && (
            <div ref={correction} className="composer-address" role="group" aria-label="确认提及"
              onKeyDown={event => { if (event.repeat && event.key === "Enter") event.preventDefault(); }}>
              {selected.length >= limit ? <span>{mentionLimitText}</span> : address.choices.map(member => (
                <button type="button" key={member.id} title={"提及 @" + member.label}
                  onClick={() => confirmAddress(member)}>提及 <span
                    className={`role-identity ${roleToneClass(member.id, roles)}`}>@{member.label}</span></button>
              ))}
              <button type="button" title={"不提及 @" + address.name + "，按普通文字处理"}
                onClick={() => confirmAddress()}>仅作文字</button>
            </div>
          )}
          </div>
          <div className="composer-input-row">
            {expanded && <span id={editHint} className="composer-edit-hint" role="status">
              Enter 换行 · {formatShortcut("Enter")} 发送
            </span>}
            {/* Identical drafts must not share the browser's native undo history. */}
            <textarea key={editorKey}
              ref={area} className="composer-input" rows={1}
              aria-label="输入消息" data-testid="message-body" value={body} disabled={disabled}
              aria-describedby={expanded ? editHint : undefined}
              placeholder={placeholder} aria-autocomplete="list"
              aria-controls={menu ? listId : undefined}
              aria-activedescendant={menu && candidates[current] ? listId + "-" + current : undefined}
              onChange={event => change(event.target.value, event.target.selectionStart)}
              onPaste={event => {
                if (!event.clipboardData.files.length) return;
                event.preventDefault();
                addFiles(event.clipboardData.files);
              }}
              onBlur={() => { setMenu(null); void draft.flush(); }}
              onClick={() => setMenu(null)}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={event => {
                if (event.key === "Tab" && (event.ctrlKey || event.metaKey || event.altKey)) return;
                if (canPark && (event.ctrlKey || event.metaKey) && !event.altKey &&
                    !event.shiftKey && event.key.toLowerCase() === "s") {
                  event.preventDefault();
                  if (!event.repeat && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) swapDraft();
                  return;
                }
                if (disabled || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                if (canReuse && !menu && event.altKey && !event.ctrlKey && !event.metaKey &&
                    !event.shiftKey && event.key === "ArrowUp") {
                  event.preventDefault();
                  if (!event.repeat) openPicker();
                  return;
                }
                // Chromium skips scrolling if Ctrl+End leaves the caret at the
                // same offset, e.g. after scrolling up to compare earlier lines.
                if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key === "End") {
                  event.currentTarget.scrollTop = event.currentTarget.scrollHeight;
                }
                if (event.repeat && event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  return;
                }
                if (menu && !event.shiftKey && candidates.length > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                  event.preventDefault();
                  setActive((current + (event.key === "ArrowDown" ? 1 : -1) + candidates.length) % candidates.length);
                } else if (menu && !event.shiftKey && candidates[current] && (event.key === "Enter" || event.key === "Tab")) {
                  event.preventDefault();
                  addMention(candidates[current], menu);
                } else if (menu && event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setMenu(null);
                } else if (expanded && event.key === "Escape" && !event.repeat) {
                  event.preventDefault();
                  event.stopPropagation();
                  toggleExpanded();
                } else if (event.key === "Enter" && !event.shiftKey &&
                    (!expanded || ((event.ctrlKey || event.metaKey) && !event.altKey))) {
                  event.preventDefault();
                  if (menu) setMenu(null);
                  else if (address) correction.current?.querySelector("button")?.focus();
                  else void submit();
                } else if (menu && ["Home", "End", "ArrowLeft", "ArrowRight", "Tab"].includes(event.key)) {
                  setMenu(null);
                }
              }}
            />
            {!readOnly && <button type="button" className="composer-expand" disabled={disabled}
              aria-label={expanded ? "收起编辑" : "展开编辑"} aria-expanded={expanded}
              title={expanded ? "收起编辑 (Esc)" : "展开编辑"}
              onMouseDown={event => event.preventDefault()}
              onClick={toggleExpanded}>
              <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none"
                strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={expanded ? "M21 9h-6V3m0 6 6-6M3 15h6v6m0-6-6 6" : "M15 3h6v6m0-6-6 6M9 21H3v-6m0 6 6-6"} />
              </svg>
            </button>}
          </div>

          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              <input ref={fileInput} aria-label="attachment" type="file" multiple hidden disabled={disabled}
                onChange={event => { addFiles(event.target.files); event.target.value = ""; }} />
              <button type="button" className="composer-tool-btn file-button" disabled={disabled}
                title="添加附件，也可粘贴或拖入文件" aria-label="添加附件" onClick={() => fileInput.current?.click()}>
                <PaperclipIcon size={17} /><span>附件</span>
              </button>
              <button type="button" className="composer-tool-btn" disabled={disabled}
                title={direct ? "指定一位实施成员" : "提及成员，最多 2 位"} aria-label="@ 提及" aria-expanded={Boolean(menu)} aria-haspopup="listbox"
                onMouseDown={event => event.preventDefault()}
                onClick={() => {
                  const el = area.current;
                  if (!el) return;
                  setActive(0);
                  setMenu(menu ? null : mentionAt(body, el.selectionStart) ?? { start: el.selectionStart, end: el.selectionStart, query: "" });
                  el.focus();
                }}>
                <AtIcon size={16} /><span>成员</span>
              </button>
              {reuse && reuse.latest.length > 0 && <button type="button" className="composer-tool-btn composer-reuse"
                title="复用提问 (Alt+↑)" aria-label="复用提问" aria-haspopup="dialog" aria-expanded={!!picking}
                aria-keyshortcuts="Alt+ArrowUp" disabled={!canReuse}
                onMouseDown={e => e.preventDefault()} onClick={openPicker}>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"
                  strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M3 4v5h5M3.7 9a9 9 0 1 1 .2 6M12 7v5l3 2"/>
                </svg>
              </button>}
              <div className="composer-modes" role="radiogroup" aria-label="工作模式切换" aria-busy={modePending}
                onKeyDown={event => {
                  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) || disabled) return;
                  event.preventDefault();
                  const next = workMode === "plan" ? "build" : "plan";
                  selectMode(next);
                  event.currentTarget.querySelector<HTMLButtonElement>("[data-mode=" + next + "]")?.focus();
                }}>
                <button type="button" role="radio" data-mode="plan" disabled={disabled} aria-checked={workMode === "plan"}
                  tabIndex={workMode === "plan" ? 0 : -1}
                  title={"讨论需求、整理方案，不修改文件 (" + formatShortcut(".") + ")"}
                  onClick={() => selectMode("plan")}>
                  讨论
                </button>
                <button type="button" role="radio" data-mode="build" disabled={disabled} aria-checked={workMode === "build"}
                  tabIndex={workMode === "build" ? 0 : -1}
                  title={"一位成员在副本中修改，你确认后应用 (" + formatShortcut(".") + ")"}
                  onClick={() => selectMode("build")}>
                  快速修改
                </button>
              </div>
              {((canPlan && !!body.trim()) || (canPark && hasDraft && !parked)) && (
                <div className="composer-more"
                  onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMoreOpen(false); }}
                  onKeyDown={event => {
                    if (event.key === "Escape" && moreOpen) {
                      event.preventDefault();
                      setMoreOpen(false);
                      moreButton.current?.focus();
                    }
                  }}>
                  <button type="button" className="composer-tool-btn" ref={moreButton} disabled={disabled}
                    aria-label="更多操作" aria-expanded={moreOpen} title="更多操作"
                    onClick={() => setMoreOpen(open => !open)}>
                    <svg width="17" height="17" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                      <circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/>
                    </svg>
                  </button>
                  {moreOpen && <div className="composer-more-panel">
                    {canPark && !parked && <button type="button" onClick={swapDraft}
                      aria-keyshortcuts="Control+S Meta+S" disabled={swapDisabled}
                      title={"暂存草稿 (" + formatShortcut("S") + ")"}>
                      <PencilIcon size={15}/> 暂存草稿
                    </button>}
                    {canPlan && !!body.trim() && <button type="button" className="composer-plan" onClick={openPlan} disabled={disabled}
                      title="用草稿拟定文件范围和验收条件">
                      <PencilIcon size={15}/> 整理为方案
                    </button>}
                  </div>}
                </div>
              )}
            </div>
            <div className="composer-toolbar-right">
              {!expanded && <span className="composer-enter-hint">Shift + Enter 换行</span>}
              <button type="button" className={"send-circle btn-ink" + (empty ? " is-empty" : "")}
                disabled={disabled || empty || preparing || tooLarge || blocked}
                aria-label="发送" title={expanded ? "发送 (" + formatShortcut("Enter") + ")" : "发送 (Enter)"}
                onClick={() => void submit()}>
                <SendIcon size={16} /><span>{modePending && !modeError ? "保存中" : preparing ? "读取中" : "发送"}</span>
              </button>
            </div>
          </div>

          {(readOnly || missing || warning || error || notice || tooLarge || groupIssue || modeError) && (
            <div className="composer-status-row">
              {modeError && <p role="alert" className="error">{modeError}</p>}
              {readOnly && <p className="hint">恢复副本为只读模式，无法发送消息或修改项目。</p>}
              {missing !== null && (
                <div className="draft-attachments" role="status">
                  <span>{missing.length ? "草稿还缺 " + missing.length + " 个附件" : "请确认草稿原来的附件"}</span>
                  <button type="button" disabled={disabled} onClick={() => fileInput.current?.click()}>重新选择附件</button>
                  <button type="button" disabled={disabled} onClick={() => edit({ missing: null })}>
                    {files.length ? "仅用已选附件" : "不附原文件"}
                  </button>
                  {missing.length > 0 && <p>{missing.map(desc => {
                    const mismatch = files.some(file => file.name === desc.name && file.size !== desc.size);
                    return mismatch && typeof desc.size === "number" ? desc.name + "（原文件 " + desc.size + " 字节）" : desc.name;
                  }).join("、")}</p>}
                </div>
              )}
              {tooLarge && <p role="alert" className="error">消息超过 4 MB，请缩短正文或分批发送附件。</p>}
              {groupIssue && <p role="alert" className="error">{groupIssue}</p>}
              {warning && <p role="alert" className="error">{warning}</p>}
              {error && <p role="alert" className="error">{error}</p>}
              {notice && <p className="hint" role="status">{notice}</p>}
            </div>
          )}
        </div>
      </div>
      {picking && reuse && <QuestionPicker history={reuse} insert={insertQuestion} close={closePicker} />}
    </section>
  );
}
