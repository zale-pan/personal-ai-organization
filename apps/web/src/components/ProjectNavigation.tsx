import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { WorkSummary } from "../../../../packages/graph/work-summary.ts";
import { workProgressText } from "./reviewMessage.ts";
import { chatActivity } from "./timelineActivity.ts";
import { conversationLabels } from "./conversationHints.ts";
import { boardRows, matchRows } from "../features/tasks/boardRows.ts";
import type { ReviewSearchEntry } from "../features/review/ReviewPage.tsx";
import { TasksIcon, AtelierLogo, ChevronDownIcon, CloseIcon, FolderIcon, KeyboardIcon, PencilIcon, PlusIcon, SearchIcon, TrashIcon } from "./Icons.tsx";
import { useFocusTrap } from "../hooks/useFocusTrap.ts";
import { useConversationMarks } from "../hooks/useConversationMarks.ts";
import { type MessageHit, useProjectMessageSearch } from "../hooks/useProjectMessageSearch.ts";
import type { createApiClient } from "../api.ts";
import { formatShortcut, isDesktopPlatform, pickNativeDirectory, type RecentProjectItem } from "../platform.ts";
import type { ConversationItem, State, WorkspaceBinding } from "../types.ts";
import "./ProjectNavigation.css";
import { RecentProjectRow, recentKey } from "./RecentProjectRow.tsx";

const TASK_PAGE = 12;
type ConversationFilter = "all" | "unread" | "working" | "drafts";
type ConversationStatus = Pick<WorkSummary, "group" | "label">;
const statusRank = { attention: 0, running: 1, queued: 2, planned: 3, done: 4 };

// Use local calendar days, including days with a daylight-saving transition.
function useConversationDay() {
  const [day, setDay] = useState(() => new Date());
  useEffect(() => {
    const midnight = new Date(day);
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(() => setDay(new Date()), midnight.getTime() - Date.now());
    return () => window.clearTimeout(timer);
  }, [day]);
  return day;
}

function PinIcon({ filled = false }: { filled?: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"}
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m15 3 6 6-4 1-4 5v4l-8-8h4l5-4zM3 21l6-6"/>
  </svg>;
}

// Leave the full status in the accessible name even in the condensed list.
function WorkMark({ group, label }: { group: WorkSummary["group"]; label: string }) {
  return <small className={"at-nav-status " + group} title={label}>
    <svg width="15" height="15" viewBox="0 0 20 20" stroke="currentColor" fill="none" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {group === "attention" ? <path d="M10 2.5 17.5 10 10 17.5 2.5 10Z M10 7.4V10m0 2.4v.1" />
        : group === "running" ? <path d="M3 9v3m4.6-7v10m4.8-12v14M17 7v6" />
        : group === "queued" ? <path d="M4 3h12M4 17h12M5 3c0 5 3 5 5 7-2 2-5 2-5 7m10-14c0 5-3 5-5 7 2 2 5 2 5 7" />
        : <path d="M5 2.5h7l3.5 3.6v11.4H5z M8 9.5h4m-4 3.5h2" />}
    </svg>
    <span>{label}</span>
  </small>;
}

interface RoleSummary {
  id: string;
  name: string;
  kind: string;
}

function highlight(snippet: string, query: string) {
  const i = snippet.toLocaleLowerCase().indexOf(query);
  return i < 0 ? snippet : <>{snippet.slice(0, i)}<mark>{snippet.slice(i, i + query.length)}</mark>{snippet.slice(i + query.length)}</>;
}

export function ProjectNavigation({
  binding, unobscured, following, api, onMessage, readingScope, onReadBoundary,
  open,
  pinned = false,
  collapsed = false,
  searchFocusSeq = 0,
  bound = true,
  currentName,
  currentRoot,
  currentMode,
  recentProjects,
  onRemoveRecent,
  corruptWarning,
  viewer,
  roles,
  busy,
  conversations = [],
  activeConversationId = null,
  onClose,
  onSwitchProject,
  onViewerChange,
  onOpenSettingsTab,
  onSelectConversation,
  onCreateConversation,
  onRenameConversation,
  onDeleteConversation,
  onOpenShortcutHelp,
  page, work, taskData, approvalCount, onBoard, onWork, draftIds,
}: {
  binding?: WorkspaceBinding | null;
  api: ReturnType<typeof createApiClient>;
  onMessage: (hit: MessageHit, query: string) => void;
  unobscured: boolean;
  following: boolean;
  readingScope?: string;
  onReadBoundary: (value: { scope: string; seen: number } | null) => void;
  page: "chat" | "review" | "tasks" | "inbox";
  work: WorkSummary[];
  taskData?: State;
  draftIds?: ReadonlySet<string>;
  approvalCount: number;
  onBoard: (target:"tasks"|"inbox")=>void;
  onWork: (item: WorkSummary, matchedPath?: string, searchEntry?: ReviewSearchEntry) => void;
  open: boolean;
  pinned?: boolean;
  collapsed?: boolean;
  searchFocusSeq?: number;
  bound?: boolean;
  currentName: string;
  currentRoot: string;
  currentMode: "read-write" | "restored-read-only" | null;
  recentProjects: RecentProjectItem[];
  onRemoveRecent?: (item: RecentProjectItem) => Promise<void>;
  corruptWarning: string | null;
  viewer: string;
  roles: RoleSummary[];
  busy: boolean;
  conversations?: ConversationItem[];
  activeConversationId?: string | null;
  onClose: () => void;
  onSwitchProject: (projectPath: string, name?: string, expectedProjectId?: string | null) => Promise<void>;
  onViewerChange: (viewer: string) => void;
  onOpenSettingsTab: (tab: "members" | "tasks" | "queue" | "storage") => void;
  onSelectConversation?: (conversationId: string, fromKeyboard?: boolean) => void;
  onCreateConversation?: () => Promise<boolean>;
  onRenameConversation?: (id: string, title: string) => Promise<void>;
  onDeleteConversation?: (id: string) => Promise<void>;
  onOpenShortcutHelp?: () => void;
}) {
  const [searchQuery, updateSearchQuery] = useState("");
  const [selection, setSelection] = useState<string>();
  const [taskLimit, setTaskLimit] = useState(TASK_PAGE);
  const [cursors, setCursors] = useState<string[]>([]);
  const [compositionBase, setCompositionBase] = useState<string | null>(null);
  const composing = compositionBase !== null;
  const enterWhenReady = useRef(false);
  const setSearchQuery = (text: string) => {
    setCompositionBase(null);
    updateSearchQuery(text);
    enterWhenReady.current = false;
    setTaskLimit(TASK_PAGE);
    setCursors([]);
    setSelection(text.trim() ? "first" : undefined);
  };
  const [manualPath, setManualPath] = useState("");
  const [manualName, setManualName] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const [navError, setNavError] = useState("");
  useEffect(() => { setNavError(""); }, [activeConversationId]);
  const [switching, setSwitching] = useState(false);
  const [convBusy, setConvBusy] = useState(false);
  const [editingConvId, setEditingConvId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [confirmDeleteConvId, setConfirmDeleteConvId] = useState<string | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const closeDrawer = useRef(onClose);
  closeDrawer.current = onClose;
  const drawerOpener = useRef<Element | null>(null);
  const closeAfterNavigation = () => {
    if (pinned) return;
    // A destination such as a lazy review owns its own initial focus.
    drawerOpener.current = null;
    onClose();
  };
  const inlineEditor = editingConvId ?? confirmDeleteConvId;
  const cancelRename = () => {
    setEditingConvId(null);
    setEditingTitle("");
    setNavError("");
  };
  const lastEditor = useRef<string | null>(null);
  const renameFromTitle = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = lastEditor.current;
    lastEditor.current = inlineEditor;
    if (!previous || inlineEditor || document.activeElement !== document.body) return;
    const row = drawerRef.current?.querySelector<HTMLElement>('[data-conversation-id="' + CSS.escape(previous) + '"]');
    const more = row?.querySelector<HTMLButtonElement>(".nav-conv-more");
    const trigger = more?.offsetWidth && renameFromTitle.current !== previous
      ? more : row?.querySelector<HTMLButtonElement>(".nav-conv-main");
    renameFromTitle.current = null;
    (trigger ?? searchInputRef.current)?.focus({ preventScroll: true });
  }, [inlineEditor]);
  const desktop = isDesktopPlatform();
  const readOnly = currentMode === "restored-read-only";
  const marks = useConversationMarks(readOnly ? null : binding, viewer, conversations,
    page === "chat" && unobscured && following ? activeConversationId : null);
  const opening = useRef<{ scope: string; away: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    if (!readingScope) {
      opening.current = undefined;
      onReadBoundary(null);
      return;
    }
    if (!marks.ready || !activeConversationId) return;
    const current = opening.current?.scope === readingScope ? opening.current : undefined;
    // Losing the window or covering a live conversation is different from
    // scrolling up. History has its own reply cursor and return action.
    if (!unobscured || !marks.visible) {
      if (current && following) current.away = true;
      return;
    }
    if (current && !current.away) return;
    const item = conversations.find(c => c.id === activeConversationId);
    if (!item) return;
    opening.current = { scope: readingScope, away: false };
    if (current && !following) return;
    const seen = marks.previousCount(activeConversationId);
    if (seen !== undefined && seen < item.messageCount) onReadBoundary({ scope: readingScope, seen });
    else if (!current) onReadBoundary(null);
  }, [activeConversationId, conversations, marks, onReadBoundary, readingScope, unobscured, following]);
  const [filter, setFilter] = useState<ConversationFilter>("all");
  const [expanded, setExpanded] = useState<string | null>(null);

  useFocusTrap(drawerRef, open && !pinned);

  // Keep duplicate titles distinguishable even when a filter hides their peers.
  const projectConversations = useMemo(() => conversations.filter(c =>
    c.projectId === binding?.projectId && !c.archivedAt), [conversations, binding?.projectId]);
  const { details: hints, ordinals } = useMemo(() => conversationLabels(projectConversations), [projectConversations]);
  const drafts = useMemo(() => new Set(
    viewer === "owner" && !readOnly && draftIds?.size
      ? projectConversations.filter(c => draftIds.has(c.id)).map(c => c.id) : [],
  ), [viewer, readOnly, projectConversations, draftIds]);

  // A conversation can need a decision on one task and have another still
  // running. Its primary status and its membership in the live list differ.
  const summary = useMemo(() => {
    const visible = new Set(projectConversations.map(c => c.id));
    const byConversation = new Map<string, ConversationStatus>();
    const working = new Map<string, ConversationStatus>();
    const remember = (id: string, status: ConversationStatus) => {
      if (!visible.has(id)) return;
      const { group } = status;
      if (group === "running" || group === "queued") {
        if (!working.has(id) || (group === "running" && working.get(id)?.group === "queued")) working.set(id, status);
      }
      const current = byConversation.get(id);
      if (!current || statusRank[group] < statusRank[current.group]) {
        byConversation.set(id, status);
      }
    };
    let unfinished = 0, attention = 0;
    for (const item of work) {
      if (item.group === "done") continue;
      unfinished++;
      if (item.group === "attention") attention++;
      const status = { group: item.group, label: workProgressText(item).label };
      for (const id of item.conversations) remember(id, status);
    }
    if (taskData && binding && taskData.workspaceBinding === binding) {
      for (const [id, signal] of chatActivity(taskData)) {
        if (signal.phase === "approval" && visible.has(id)) byConversation.set(id, { group: "attention", label: signal.label });
        if (signal.phase === "running" || signal.phase === "waiting") {
          remember(id, { group: signal.phase === "running" ? "running" : "queued", label: signal.label });
        }
      }
    }
    return { byConversation, working, unfinished, attention };
  }, [projectConversations, work, binding, taskData]);
  const filters = [
    { key: "working", label: "进行中", title: "只看进行中和排队中的对话", count: summary.working.size },
    { key: "unread", label: "未读", title: "只看有新消息的对话", count: marks.unread.size },
    { key: "drafts", label: "草稿", title: "只看有未发送草稿的对话", count: drafts.size },
  ] as const;
  const options = filters.filter(option => option.count || option.key === filter);
  const expiredFilter = filter !== "all" && !filters.some(option => option.key === filter && option.count);
  const changeFilter = (next: ConversationFilter) => {
    setFilter(next);
    setSelection(undefined);
    enterWhenReady.current = false;
    setExpanded(null);
  };
  useLayoutEffect(() => {
    if (expiredFilter) {
      // Hand off keyboard focus before the last matching item removes its filter.
      if (drawerRef.current?.querySelector(".nav-conv-filters [aria-pressed=true]:focus")) {
        searchInputRef.current?.focus({ preventScroll: true });
      }
      changeFilter("all");
    }
  }, [expiredFilter]);
  const keepFilter = (id: string | null) => pinned && !!id &&
    ((filter === "working" && summary.working.has(id)) || (filter === "drafts" && drafts.has(id)));
  // Opening the filter from an idle chat is valid. Reconsider it on a
  // conversation switch (including history and shortcuts), not on each poll.
  useLayoutEffect(() => {
    if (!keepFilter(activeConversationId)) changeFilter("all");
  }, [activeConversationId]);
  useLayoutEffect(() => { changeFilter("all"); }, [viewer, binding?.projectId, collapsed, pinned]);

  // Keep the last committed results in place while the IME is choosing a word.
  const committedQuery = (compositionBase ?? searchQuery).trim();
  const normalizedQuery = committedQuery.toLowerCase();
  const filteredConversations = useMemo(() => {
    if (!bound) return [];
    const pinOrder = new Map(marks.pins.map((id, i) => [id, i]));
    const items = projectConversations.filter(conv => (filter !== "unread" || marks.unread.has(conv.id)) &&
      (filter !== "working" || summary.working.has(conv.id)) &&
      (filter !== "drafts" || drafts.has(conv.id)) &&
      (!normalizedQuery || conv.title.toLowerCase().includes(normalizedQuery)));
    return !pinOrder.size ? items : items.sort((a,b) =>
      (pinOrder.get(a.id) ?? pinOrder.size) - (pinOrder.get(b.id) ?? pinOrder.size));
  }, [bound, projectConversations, normalizedQuery, marks.pins, marks.unread, filter, summary.working, drafts]);
  // A hidden editor must not block F2 on another result or reappear on Escape.
  useLayoutEffect(() => {
    if (!inlineEditor || convBusy || filteredConversations.some(item => item.id === inlineEditor)) return;
    if (editingConvId) cancelRename();
    else setConfirmDeleteConvId(null);
  }, [inlineEditor, editingConvId, convBusy, filteredConversations]);

  const day = useConversationDay();
  const conversationGroups = useMemo(() => {
    const today = day.toDateString();
    const previous = new Date(day);
    previous.setDate(day.getDate() - 1);
    const yesterday = previous.toDateString();
    const pins = new Set(marks.pins);
    return filteredConversations.map(item => {
      if (pins.has(item.id)) return "置顶";
      const updated = new Date(item.updatedAt).toDateString();
      if (updated === today) return "今天";
      if (updated === yesterday) return "昨天";
      return "更早";
    });
  }, [day, filteredConversations, marks.pins]);

  const filteredRecent = useMemo(() => {
    const normalizePathKey = (raw: string) =>
      raw.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const currentKey = bound && currentRoot ? normalizePathKey(currentRoot) : "";
    const seen = new Set<string>();
    return recentProjects.filter((item) => {
      if (!item || typeof item.path !== "string" || !item.path.trim()) return false;
      const key = normalizePathKey(item.path);
      if (!key || (currentKey && key === currentKey) || seen.has(key)) return false;
      seen.add(key);
      if (!normalizedQuery) return true;
      const name = item.name?.toLowerCase() ?? "";
      return name.includes(normalizedQuery) || item.path.toLowerCase().includes(normalizedQuery);
    });
  }, [recentProjects, bound, currentRoot, normalizedQuery]);

  const term = !bound || collapsed || (!pinned && !open) ? "" : committedQuery;
  // Use the same viewer-scoped snapshot as the board. Build its index only
  // while searching, and reuse it across keystrokes and result expansion.
  const searching = !!term;
  const taskRows = useMemo(() => {
    if (!searching || !binding || !taskData || taskData.workspaceBinding !== binding) return [];
    return boardRows(viewer === "owner" ? taskData : { ...taskData, taskFilePaths: undefined });
  }, [searching, binding, taskData, viewer]);
  const matches = useMemo(() => term ? matchRows(taskRows, term) : [], [taskRows, term]);
  const visibleTasks = matches.slice(0, taskLimit);
  const moreTasks = matches.length > visibleTasks.length;
  const body = useProjectMessageSearch(api, binding, viewer, term, cursors.at(-1));
  // Look titles up in the current, already viewer-filtered navigation.
  // Late results from a deleted conversation have no title and are dropped.
  const hits = useMemo(() => {
    if (!body.hits.length) return [];
    const names = new Map(projectConversations.map(c => [c.id, c.title]));
    return body.hits.flatMap(hit => {
      const title = names.get(hit.conversationId);
      return title === undefined ? [] : [{ ...hit, title }];
    });
  }, [body.hits, projectConversations]);
  const moreTasksIndex = filteredConversations.length + visibleTasks.length;
  const messageStart = moreTasksIndex + (moreTasks ? 1 : 0);
  const earlierIndex = messageStart + hits.length;
  const newerIndex = earlierIndex + (body.more ? 1 : 0);
  const projectStart = newerIndex + (cursors.length ? 1 : 0);
  const count = summary.attention + approvalCount;
  const projects = term && !body.pending ? filteredRecent : [];
  // Pin a result by identity as soon as it appears. A live reply can reorder
  // conversations or remove a match while the reader is about to press Enter.
  const keys = [
    ...filteredConversations.map(item => "chat:" + item.id),
    ...visibleTasks.map(item => "task:" + item.key),
    ...(moreTasks ? ["more-tasks"] : []),
    ...hits.map(hit => "message:" + hit.id),
    ...(body.more ? ["earlier"] : []), ...(cursors.length ? ["newer"] : []),
    ...projects.map(item => "project:" + recentKey(item)),
  ];
  const totalSelectable = keys.length;
  // Projects remain opt-in, even if the local results disappear.
  const first = selection === "first" ? (projectStart > 0 ? keys[0] : undefined) :
    selection === "first-message" && !body.pending && messageStart < projectStart ? keys[messageStart] : undefined;
  const kbdIndex = selection ? keys.indexOf(first ?? selection) : -1;
  useLayoutEffect(() => {
    if (first) setSelection(first);
    // Once the selected result vanishes, only a fresh keystroke can select it again.
    else if (selection && kbdIndex < 0 && selection !== "first" && selection !== "first-message") setSelection(undefined);
  }, [first, selection, kbdIndex]);
  const moveSelection = (index: number) => setSelection(keys[index]);
  const showMoreTasks = () => {
    setTaskLimit(limit => limit + TASK_PAGE);
    setSelection("task:" + matches[taskLimit].key);
    searchInputRef.current?.focus({ preventScroll: true });
  };
  const openTask = (row: typeof visibleTasks[number], keyboard: boolean) => {
    const review = viewer === "owner" && row.item.review && (row.item.kind === "direct" || row.item.kind === "round");
    const input = searchInputRef.current;
    const trigger = document.activeElement;
    let entered = false;
    // This callback belongs to one review request. The lazy module may arrive
    // after focus or the query has changed, or after navigation was dismissed.
    const entry: ReviewSearchEntry = keyboard ? {
      focusBack: button => {
        if (!button || entered || document.activeElement !== (trigger?.isConnected ? trigger : document.body)) return;
        if (pinned && (!input || input !== searchInputRef.current || input.value !== searchQuery)) return;
        button.focus({ preventScroll: true });
        entered = true;
      },
      restore: () => {
        if (entered && input && input === searchInputRef.current) input.focus();
      },
    } : {};
    if (!keyboard || !review || !pinned) setSearchQuery("");
    onWork(row.item, row.matchedPath || undefined, review ? entry : undefined);
    closeAfterNavigation();
  };

  useLayoutEffect(() => {
    if (searchFocusSeq > 0) {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  }, [searchFocusSeq]);

  useLayoutEffect(() => {
    if (pinned) return;
    if (!open) {
      setFilter("all");
      setSearchQuery("");
      setEditingConvId(null);
      setEditingTitle("");
      setConfirmDeleteConvId(null);
      setExpanded(null);
      setManualOpen(false);
      return;
    }
    // Focus only when opening the drawer. Re-running on editor changes used
    // to take focus straight back from rename and path inputs on mobile.
    drawerOpener.current = document.activeElement;
    const drawer = drawerRef.current;
    searchInputRef.current?.focus({ preventScroll: true });
    return () => {
      const opener = drawerOpener.current;
      drawerOpener.current = null;
      if (opener instanceof HTMLElement && opener.isConnected &&
          (document.activeElement === document.body || drawer?.contains(document.activeElement))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, pinned]);

  useEffect(() => {
    if (pinned || !open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (editingConvId) {
          if (!convBusy) cancelRename();
          return;
        }
        if (confirmDeleteConvId) {
          setConfirmDeleteConvId(null);
          return;
        }
        if (manualOpen) {
          setManualOpen(false);
          return;
        }
        closeDrawer.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pinned, open, editingConvId, confirmDeleteConvId, manualOpen, convBusy]);

  useLayoutEffect(() => {
    if (kbdIndex >= 0 && document.activeElement === searchInputRef.current) {
      drawerRef.current?.querySelector(".kbd-active")?.scrollIntoView({ block: "nearest" });
    }
  }, [kbdIndex, normalizedQuery, cursors, taskLimit]);

  // A jump from search or history may select a conversation far outside
  // the visible list. Don't move the entire panel or steal keyboard focus.
  useLayoutEffect(() => {
    if (page !== "chat" || normalizedQuery || filter === "unread" || collapsed || (!pinned && !open)) return;
    const list = drawerRef.current?.querySelector<HTMLElement>(".nav-conv-list");
    const row = list?.querySelector<HTMLElement>(".nav-conv-row.active");
    if (!list || !row) return;
    const { top, bottom } = list.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < top) list.scrollTop += rect.top - top;
    else if (rect.bottom > bottom) list.scrollTop += rect.bottom - bottom;
  }, [activeConversationId, normalizedQuery, filter, open, page, pinned, collapsed]);

  const prepareSelection = (id: string) => {
    setSearchQuery("");
    if (!keepFilter(id)) setFilter("all");
    setExpanded(null);
  };
  const selectConversation = (id: string, keyboard = false) => {
    prepareSelection(id);
    onSelectConversation?.(id, keyboard);
    closeAfterNavigation();
  };
  const showMessage = (hit: MessageHit) => {
    prepareSelection(hit.conversationId);
    onMessage(hit, term);
    closeAfterNavigation();
  };
  const messagePage = (older: boolean) => {
    const last = body.hits.at(-1);
    if (body.pending || (older && !last)) return;
    setCursors(older && last ? [...cursors, last.id] : cursors.slice(0, -1));
    setSelection("first-message");
    searchInputRef.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    // A fast Enter can precede the first body result. Never let it open a
    // recent project instead, or navigate once focus has left the input.
    if (!enterWhenReady.current || body.pending || composing) return;
    enterWhenReady.current = false;
    if (!messageStart && hits.length && document.activeElement === searchInputRef.current) showMessage(hits[0]);
  }, [body.pending, hits, composing, messageStart]);

  if (!pinned && !open) return null;

  const handleCreateConversation = async () => {
    if (readOnly || convBusy || !onCreateConversation) return;
    setNavError("");
    setConvBusy(true);
    try {
      if (!await onCreateConversation()) return;
      setSearchQuery("");
      closeAfterNavigation();
    } catch (reason) {
      setNavError(reason instanceof Error ? reason.message : "新建对话失败");
    } finally {
      setConvBusy(false);
    }
  };

  const startRename = (conv: ConversationItem, fromTitle = false) => {
    if (readOnly || convBusy) return;
    renameFromTitle.current = fromTitle ? conv.id : null;
    setNavError("");
    setConfirmDeleteConvId(null);
    setEditingConvId(conv.id);
    setEditingTitle(conv.title);
  };

  const commitRename = async (convId: string) => {
    if (convBusy || readOnly || !onRenameConversation) return;
    const trimmed = editingTitle.trim();
    if (!trimmed) {
      setNavError("对话标题不能为空");
      return;
    }
    setNavError("");
    setConvBusy(true);
    try {
      await onRenameConversation(convId, trimmed);
      setEditingConvId(null);
      setEditingTitle("");
    } catch (reason) {
      setNavError(reason instanceof Error ? reason.message : "重命名对话失败");
    } finally {
      setConvBusy(false);
    }
  };

  const handleDeleteConversation = async (convId: string) => {
    if (readOnly || busy || convBusy || !onDeleteConversation) return;
    setNavError("");
    setConvBusy(true);
    try {
      if (editingConvId === convId) {
        setEditingConvId(null);
        setEditingTitle("");
      }
      await onDeleteConversation(convId);
      setConfirmDeleteConvId((prev) => (prev === convId ? null : prev));
    } catch (reason) {
      setNavError(reason instanceof Error ? reason.message : "删除对话失败");
    } finally {
      setConvBusy(false);
    }
  };

  const handleOpenPath = async (targetPath: string, name?: string, expectedProjectId?: string | null) => {
    const trimmed = targetPath.trim();
    if (!trimmed) {
      setNavError("请输入或选择有效的项目目录路径");
      return;
    }
    if (busy) {
      setNavError("当前存在活动任务，已阻止切换项目，请先完成或取消当前任务。");
      return;
    }
    setNavError("");
    setSwitching(true);
    try {
      await onSwitchProject(trimmed, name?.trim() || undefined, expectedProjectId);
      setManualPath("");
      setManualName("");
      setManualOpen(false);
      closeAfterNavigation();
    } catch (reason) {
      setNavError(reason instanceof Error ? reason.message : "切换项目失败");
    } finally {
      setSwitching(false);
    }
  };

  const handleNativePick = async () => {
    if (busy) {
      setNavError("当前存在活动任务，已阻止切换项目。");
      return;
    }
    setNavError("");
    const picked = await pickNativeDirectory("project");
    if (!picked.ok) {
      setNavError(picked.message || "目录选择失败");
      return;
    }
    if (picked.cancelled || !picked.path) {
      return;
    }
    await handleOpenPath(picked.path);
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing) {
      event.stopPropagation();
      return;
    }
    enterWhenReady.current = false;
    if (event.key==="Escape" && searchQuery) {
      event.preventDefault();
      event.stopPropagation();
      setSearchQuery("");
      return;
    }
    if (event.key === "Escape" && filter !== "all") {
      event.preventDefault();
      event.stopPropagation();
      changeFilter("all");
      return;
    }
    if (event.key === "Enter" && body.pending && messageStart === 0 &&
        (selection === "first" || selection === "first-message")) {
      enterWhenReady.current = true;
      event.preventDefault();
      return;
    }
    if (totalSelectable === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection((kbdIndex + 1) % totalSelectable);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(kbdIndex <= 0 ? totalSelectable - 1 : kbdIndex - 1);
    } else if (event.key === "Enter" && kbdIndex >= 0 && kbdIndex < totalSelectable) {
      event.preventDefault();
      if (kbdIndex < filteredConversations.length) {
        const conv = filteredConversations[kbdIndex];
        if (conv) selectConversation(conv.id, true);
      } else {
        const row = visibleTasks[kbdIndex - filteredConversations.length];
        if (row) { openTask(row, true); return; }
        if (moreTasks && kbdIndex === moreTasksIndex) { showMoreTasks(); return; }
        const hit = hits[kbdIndex - messageStart];
        if (hit) { showMessage(hit); return; }
        if (body.more && kbdIndex === earlierIndex) { messagePage(true); return; }
        if (cursors.length && kbdIndex === newerIndex) { messagePage(false); return; }
        const proj = projects[kbdIndex - projectStart];
        if (proj && selection === "project:" + recentKey(proj)) {
          void handleOpenPath(proj.path, proj.name, proj.projectId ?? null);
        }
      }
    }
  };

  const unfinishedCount = summary.unfinished;
  const navBody = (
    <div className={pinned ? "sidebar-scroll" : "nav-drawer-body"}>
      <div className="nav-section nav-top-section">
        <details
          className="toc-switcher-fold"
          open={Boolean(term && filteredRecent.length > 0) || manualOpen || undefined}
        >
          <summary className="toc-switcher-summary" title={currentRoot}>
            <FolderIcon size={16} />
            <h2 className="sidebar-workspace-name toc-project-title">
              {bound ? currentName : "尚未打开项目"}
            </h2>
            <span>切换项目</span>
            <ChevronDownIcon size={12} />
          </summary>
          {currentRoot && <span className="sidebar-workspace-path" title={currentRoot}>{currentRoot}</span>}
          <div className="toc-switcher-body">
            <div className="toc-switcher-tools">
              {desktop && (
                <button
                  type="button"
                  className="nav-section-action"
                  disabled={switching || busy}
                  onClick={() => void handleNativePick()}
                >
                  <FolderIcon size={12} />
                  <span>打开文件夹</span>
                </button>
              )}
              <button
                type="button"
                className={`nav-section-action${manualOpen ? " active" : ""}`}
                aria-expanded={manualOpen}
                onClick={() => setManualOpen((prev) => !prev)}
              >
                <span>输入路径</span>
              </button>
              {onOpenShortcutHelp && (
                <button
                  type="button"
                  className="nav-section-action toc-shortcut-link"
                  onClick={onOpenShortcutHelp}
                >
                  <KeyboardIcon size={12} />
                  <span>快捷键</span>
                </button>
              )}
            </div>

            {manualOpen && (
              <div className="sidebar-path-drawer toc-path-form" role="region" aria-label="通过路径打开项目">
                <input
                  type="text"
                  className="ctrl sidebar-path-input"
                  aria-label="switch-project-path"
                  placeholder="输入项目目录绝对路径，按 Enter 打开"
                  autoFocus
                  disabled={switching}
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && manualPath.trim()) {
                      e.preventDefault();
                      void handleOpenPath(manualPath, manualName);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setManualOpen(false);
                    }
                  }}
                />
                <input
                  type="text"
                  className="ctrl sidebar-path-input"
                  aria-label="switch-project-name"
                  placeholder="项目名称（可选）"
                  disabled={switching}
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && manualPath.trim()) {
                      e.preventDefault();
                      void handleOpenPath(manualPath, manualName);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      setManualOpen(false);
                    }
                  }}
                />
                <div className="sidebar-path-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    disabled={switching || !manualPath.trim()}
                    onClick={() => void handleOpenPath(manualPath, manualName)}
                  >
                    {switching ? "切换中…" : "打开目录"}
                  </button>
                  <button
                    type="button"
                    className="nav-section-action"
                    disabled={switching}
                    onClick={() => setManualOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {filteredRecent.length === 0 ? (
              <p className="meta nav-recent-empty">{normalizedQuery ? "无匹配项目" : "暂无最近项目"}</p>
            ) : (
              <div className="nav-recent-list" aria-label="最近项目列表">
                {filteredRecent.map((item, idx) => <RecentProjectRow key={recentKey(item)} item={item} recent={recentProjects}
                  active={projectStart + idx === kbdIndex} busy={switching}
                  open={() => void handleOpenPath(item.path, item.name, item.projectId ?? null)}
                  remove={onRemoveRecent && (() => { setNavError(""); return onRemoveRecent(item); })} />)}
              </div>
            )}
          </div>
        </details>
        {currentMode === "restored-read-only" && <span className="at-warning">恢复只读</span>}
        <div className="nav-search-wrap">
          <SearchIcon size={14} className="nav-search-icon" />
          <input
            ref={searchInputRef}
            type="search"
            className="nav-search-input"
            aria-label="搜索对话或项目"
            placeholder="对话、消息、任务"
            title="搜索对话、消息、任务、文件名或项目"
            onCompositionStart={() => { enterWhenReady.current = false; setCompositionBase(searchQuery); }}
            onCompositionEnd={event => setSearchQuery(event.currentTarget.value)}
            onBlur={event => {
              enterWhenReady.current = false;
              if (composing) setSearchQuery(event.currentTarget.value);
            }}
            value={searchQuery}
            onChange={event => composing ? updateSearchQuery(event.target.value) : setSearchQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {!searchQuery && (
            <kbd className="nav-search-kbd" aria-hidden="true">{formatShortcut("K")}</kbd>
          )}
        </div>
        {corruptWarning && (
          <div className="error" role="alert">
            {corruptWarning}
          </div>
        )}
        {navError && (
          <div className="error" role="alert">
            {navError}
          </div>
        )}
      </div>

      {bound && <div className="at-nav">
        {!readOnly && <button type="button" className="at-start-chat" aria-label="新建"
          title={`新建对话 (${formatShortcut("N")})`} disabled={convBusy || !onCreateConversation}
          onClick={()=>void handleCreateConversation()}>
          <PlusIcon/> 新对话
          <kbd aria-hidden="true">{formatShortcut("N")}</kbd>
        </button>}
        <button type="button" aria-current={page==="inbox"?"page":undefined} onClick={()=>{onBoard("inbox");closeAfterNavigation();}}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 14l4-10h10l4 10v5H3zM3 14h5l2 2h4l2-2h5"/></svg>
          待我处理 <span aria-hidden="true" hidden={!count} className="at-count hot">{count}</span></button>
        <button type="button" aria-current={page==="tasks"?"page":undefined} onClick={()=>{onBoard("tasks");closeAfterNavigation();}}><TasksIcon/>项目任务
          <span aria-hidden="true" hidden={!unfinishedCount} className="at-count" title="未完成任务">{unfinishedCount}</span></button>
      </div>}
      {bound && (!normalizedQuery || filteredConversations.length > 0 || filter !== "all") && (
        <div className="nav-section nav-conv-section" aria-label="对话列表区域" onKeyDown={event => {
          if (filter === "all" || event.key !== "Escape" || inlineEditor || expanded ||
              event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.stopPropagation();
          changeFilter("all");
          searchInputRef.current?.focus({ preventScroll: true });
        }}>
          {marks.temporary && marks.pins.length > 0 && <span className="meta" role="status">本机存储不可用，置顶只在本次打开时有效。</span>}
          <div className="nav-conv-list" aria-label="对话列表" data-filter={filter}>
            <div className="nav-section-head"><span>{conversationGroups[0] ?? "对话"}</span>
              {options.length > 0 && <div className="nav-conv-filters" role="group" aria-label="筛选对话">
                {options.map(({ key, label, title, count }) => {
                  const active = filter === key;
                  const name = count + " 个" + label;
                  return <button key={key} type="button" className={"nav-" + key + "-filter"}
                    aria-pressed={active} aria-label={active ? "显示全部" : name}
                    title={active ? "显示全部对话" : title}
                    onClick={() => changeFilter(active ? "all" : key)}>
                    {active ? "显示全部" : options.length < 3 ? name :
                      (options.some(option => option.count > 9) ? "" : count + " ") + label}
                  </button>;
                })}
              </div>}
            </div>
            {filteredConversations.length === 0 ? (
              <p className="meta nav-recent-empty">无匹配对话</p>
            ) : filteredConversations.map((conv, idx) => {
              const isActive = page === "chat" && conv.id === activeConversationId;
              const status = (filter === "working" ? summary.working : summary.byConversation).get(conv.id);
              const isEditing = editingConvId === conv.id;
              const isConfirmingDelete = confirmDeleteConvId === conv.id;
              const isKbdActive = idx === kbdIndex;
              const isPinned = marks.pins.includes(conv.id);
              const hasDraft = drafts.has(conv.id);
              const unread = marks.unread.get(conv.id);
              const hint = hints.get(conv.id);
              const ordinal = ordinals.get(conv.id);
              const isExpanded = expanded === conv.id;
              const pinLabel = isPinned ? "取消置顶" : "置顶对话";
              return (
                <Fragment key={conv.id}>
                {idx > 0 && conversationGroups[idx] !== conversationGroups[idx - 1] && (
                  <div className="nav-section-head nav-day-heading">{conversationGroups[idx]}</div>
                )}
                <div
                  data-conversation-id={conv.id}
                  data-unread={unread}
                  data-pinned={isPinned || undefined}
                  data-expanded={isExpanded || undefined}
                  onBlur={event => {
                    if (isExpanded && !event.currentTarget.contains(event.relatedTarget)) setExpanded(null);
                  }}
                  className={`nav-conv-row ${isActive ? "active" : ""} ${isEditing ? "editing" : ""} ${isConfirmingDelete ? "confirming is-confirming" : ""} ${isKbdActive ? "kbd-active" : ""}`}
                >
                  {isEditing ? (
                    <div className="nav-conv-edit">
                      <input
                        type="text"
                        className="ctrl nav-conv-edit-input"
                        aria-label="重命名对话标题"
                        autoFocus
                        onFocus={event => { if (renameFromTitle.current === conv.id) event.currentTarget.select(); }}
                        readOnly={convBusy}
                        value={editingTitle}
                        onChange={(e) => { setEditingTitle(e.target.value); setNavError(""); }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitRename(conv.id);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            if (!convBusy) cancelRename();
                          }
                        }}
                      />
                      <div className="nav-conv-edit-actions">
                        <button
                          type="button"
                          className="nav-conv-action-btn"
                          disabled={convBusy || !editingTitle.trim()}
                          onClick={() => void commitRename(conv.id)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="nav-conv-action-btn"
                          disabled={convBusy}
                          onClick={cancelRename}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="nav-conv-main"
                        aria-current={isActive ? "true" : undefined}
                        aria-keyshortcuts={!readOnly && onRenameConversation ? "F2" : undefined}
                        aria-description={[hint, isPinned && "已置顶", hasDraft && "有未发送的草稿", unread && unread + " 条新消息"].filter(Boolean).join("，") || undefined}
                        onKeyDown={event => {
                          if (event.key !== "F2" || !onRenameConversation || readOnly || convBusy || inlineEditor ||
                              event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat ||
                              event.nativeEvent.isComposing || event.keyCode === 229) return;
                          event.preventDefault();
                          startRename(conv, true);
                        }}
                        onClick={() => selectConversation(conv.id)}
                      >
                        {isPinned && <span className="nav-pin-mark" title="已置顶"><PinIcon filled /></span>}
                        {hasDraft ? <span className="nav-draft-mark" title="有未发送的草稿" aria-hidden="true">
                          <PencilIcon size={13} />
                        </span> : null}
                        <span className="nav-conv-label">
                          <span className="nav-conv-name">
                            <span className="nav-conv-title" title={hint ? conv.title + " · " + hint : conv.title}>{conv.title}</span>
                            {ordinal && <span className="nav-conv-ordinal" aria-hidden="true">{ordinal}</span>}
                          </span>
                          {status && <WorkMark {...status} />}
                        </span>
                        {unread && <span className="nav-unread-count" title={unread + " 条新消息"} aria-hidden="true">
                          {unread > 99 ? "99+" : unread}
                        </span>}
                      </button>
                      {!readOnly && !isConfirmingDelete && <button className="nav-conv-more" type="button"
                        aria-label={"更多操作 " + conv.title} aria-expanded={isExpanded}
                        onClick={() => setExpanded(isExpanded ? null : conv.id)}>···</button>}
                      {!readOnly && (
                        <div className={`nav-conv-actions ${isConfirmingDelete ? "confirming" : ""}`}>
                          {isConfirmingDelete ? (
                            <>
                              <button
                                type="button"
                                className="nav-conv-action-btn danger confirm"
                                disabled={busy || convBusy}
                                onClick={() => void handleDeleteConversation(conv.id)}
                              >
                                {convBusy ? "删除中…" : "确认删除"}
                              </button>
                              <button
                                type="button"
                                className="nav-conv-action-btn"
                                autoFocus
                                disabled={convBusy}
                                onClick={() => setConfirmDeleteConvId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <>
                              {marks.ready && <button type="button" className="nav-conv-action-btn icon-only"
                                title={pinLabel} aria-label={pinLabel + " " + conv.title} disabled={convBusy}
                                onClick={event => {
                                  const button = event.currentTarget;
                                  // A pin can move the row away from the pointer. Don't
                                  // leave the title hidden behind its action strip.
                                  const target = event.detail === 0 ? button :
                                    button.closest(".nav-conv-row")?.querySelector<HTMLButtonElement>(".nav-conv-main") ?? button;
                                  marks.togglePin(conv.id);
                                  requestAnimationFrame(() => {
                                    if (!target.isConnected) return;
                                    target.focus({ preventScroll: true });
                                    target.scrollIntoView({ block: "nearest" });
                                  });
                                }}>
                                <PinIcon filled={isPinned} />
                              </button>}
                              <button
                                type="button"
                                className="nav-conv-action-btn icon-only"
                                title="重命名 (F2)"
                                aria-label="重命名"
                                disabled={convBusy}
                                onClick={() => startRename(conv)}
                              >
                                <PencilIcon size={13} />
                              </button>
                              <button
                                type="button"
                                className="nav-conv-action-btn icon-only danger"
                                title="删除"
                                aria-label="删除"
                                disabled={busy || convBusy}
                                onClick={() => setConfirmDeleteConvId(conv.id)}
                              >
                                <TrashIcon size={13} />
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
                </Fragment>
              );
            })}
          </div>
        </div>
      )}

      {!!matches.length && <div className="nav-message-results at-hits" role="group" aria-label="匹配任务">
        <div className="nav-section-head">任务 · {matches.length}</div>
        {visibleTasks.map((row, i) => {
          const source = row.sources.find(c => c.name.toLowerCase().includes(normalizedQuery));
          const hint = row.matchedPath || source?.name || row.label;
          return <button type="button" key={row.key}
            title={row.title + " · " + hint}
            className={kbdIndex === filteredConversations.length + i ? "kbd-active" : ""}
            onClick={event => openTask(row, event.detail === 0)}>
            <span>{highlight(row.title, normalizedQuery)}</span>
            {row.matchedPath ? <span className="nav-hit-path">
              <bdi dir="ltr">{highlight(hint, normalizedQuery.replaceAll("\\", "/"))}</bdi>
            </span> : <span>{highlight(hint, normalizedQuery)}</span>}
          </button>;
        })}
        {moreTasks && <button type="button" className={kbdIndex === moreTasksIndex ? "kbd-active" : ""}
          onClick={showMoreTasks}>显示更多任务（剩余 {matches.length - visibleTasks.length}）</button>}
      </div>}
      {term && <section className="nav-message-results" aria-label="匹配消息" aria-busy={body.pending}>
        <div className="nav-section-head" role="status">
          {body.pending ? "查找消息中…" : body.error || (hits.length ? "消息" : "无匹配消息")}
        </div>
        {hits.map((hit, i) => <button type="button" key={hit.id}
          aria-description={hints.get(hit.conversationId)}
          className={kbdIndex === messageStart + i ? "kbd-active" : ""} onClick={() => showMessage(hit)}>
          <span>{highlight(hit.snippet, normalizedQuery)}</span>
          <span className="nav-conv-name">
            <span>{hit.title}</span>
            {ordinals.has(hit.conversationId) &&
              <span className="nav-conv-ordinal" aria-hidden="true">{ordinals.get(hit.conversationId)}</span>}
          </span>
        </button>)}
        {!body.pending && (!!cursors.length || body.more) && <div className="nav-message-pager">
          {body.more && <button type="button" className={kbdIndex === earlierIndex ? "kbd-active" : ""}
            onClick={() => messagePage(true)}>更早的消息</button>}
          {!!cursors.length && <button type="button" className={kbdIndex === newerIndex ? "kbd-active" : ""}
            onClick={() => messagePage(false)}>返回上页</button>}
        </div>}
      </section>}
    </div>
  );

  if (pinned) {
    return (
      <aside ref={drawerRef} hidden={collapsed} className="sidebar-fixed" aria-label="项目与工作区导航">
        {navBody}
      </aside>
    );
  }

  return (
    <>
      <div className="nav-backdrop" onClick={onClose} aria-hidden="true" />
      <aside ref={drawerRef} className="float-nav-drawer" role="dialog" aria-modal="true" aria-label="项目与工作区导航">
        <div className="nav-section-head nav-drawer-brand">
          <div className="sidebar-brand">
            <AtelierLogo size={20} />
            <span className="sidebar-brand-name">Atelier</span>
          </div>
          <button type="button" className="btn btn-ghost plan-dialog-close" onClick={onClose} aria-label="关闭项目导航" title="关闭 (Esc)">
            <CloseIcon size={16} />
          </button>
        </div>
        {navBody}
      </aside>
    </>
  );
}
