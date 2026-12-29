import { TaskBoard, type Board, type BoardBookmark } from "./features/tasks/DeferredTaskBoard.tsx";
import { AssistantButton, type AssistantEntry } from "./features/delegation/AssistantButton.tsx";
import { AwaySummary } from "./features/away/AwaySummary.tsx";
import { useAwaySummary } from "./features/away/useAwaySummary.ts";
import type { PlanSession } from "./features/delegation/PlanSupervision.tsx";
import type { ReviewDraft, ReviewKind, ReviewSnapshot } from "../../../packages/contracts/review.ts";
import type { WorkSummary } from "../../../packages/graph/work-summary.ts";
import { ReviewPage, type ReviewSession } from "./features/review/DeferredReview.tsx";
import type { ReviewSearchEntry } from "./features/review/ReviewPage.tsx";
import { reviewRoute, type ReviewQueueEntry } from "./features/review/reviewQueue.ts";
import { outcomeIndex } from "./features/review/outcomeIndex.ts";
import { ExecutionPreview, planAccessIssue, usePlanReadiness } from "./features/workbench/ExecutionPreview.tsx";
import { ConversationSearch } from "./features/workbench/ConversationSearch.tsx";
import { highlightMessage } from "./features/workbench/messageHighlight.ts";
import "./features/workbench/workbench.css";
import { taskProgressGraph } from "./components/TaskFlow.tsx";
import { conversationTaskChoices } from "./components/TaskChoice.tsx";
import { TaskMessages } from "./components/TaskMessages.tsx";
import { reviewMessageText } from "./components/reviewMessage.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChatComposer, messageRequest, type ComposerMessage } from "./components/ChatComposer.tsx";
import { AtelierLogo, MenuIcon, SearchIcon, MoonIcon, PanelRightIcon, SettingsIcon, SunIcon } from "./components/Icons.tsx";
import { WorkspaceWelcome } from "./components/WorkspaceWelcome.tsx";
import { InspectorDrawer, StudioInspector } from "./components/StudioInspector.tsx";
import { PlanDraftDialog } from "./components/PlanDraftDialog.tsx";
import { openPlanEdit, persistChatPlan, rememberPlanEdit, type ChatPlanDraft, type PlanEdit } from "./features/workbench/planEditing.ts";
import { HandoffDialog, type HandoffSubmitPayload } from "./components/HandoffDialog.tsx";
import { captureHandoffHit, startPublicHandoff, taskDigest, type HandoffHit, type HandoffSources } from "./components/handoffSources.ts";
import { ConversationHistory } from "./components/ConversationHistory.tsx";
import { RecentConversations } from "./components/RecentConversations.tsx";
import { ConversationOverlay } from "./components/useConversationOverlay.ts";
import { ShortcutHelpDialog } from "./components/ShortcutHelpDialog.tsx";
import { ChatTimeline, type PendingTimelineMessage, type TimelineMessage } from "./components/ChatTimeline.tsx";
import { chatActivity, timelineActivity } from "./components/timelineActivity.ts";
import { manualQueueBlocker } from "./discussion-status.ts";
import { ProjectNavigation } from "./components/ProjectNavigation.tsx";
import { type PlanSummary } from "./components/PlanCard.tsx";
import {
  resolveDevRoundDisplayStatus,
  type CandidateDiffPreviewData,
  type DevelopmentRoundSummary,
} from "./components/DevelopmentRound.tsx";
import type { LoadedRoundSummary } from "./components/TaskFlow.tsx";
import {
  bootstrapDesktop,
  browserDraftIds,
  clearDesktopCredential,
  formatShortcut,
  getDesktopCredentialsStatus,
  flushActiveDrafts,
  installDesktopDraftFlushBridge,
  pendingWarning,
  registerDraftFlushHandler,
  registerPendingCount,
  isDesktopPlatform,
  listDesktopRecentProjects,
  pickNativeDirectory,
  readDesktopNavigation,
  recordDesktopRecentProject,
  saveDesktopCredential,
  syncDesktopTitleBarTheme,
  type RecentProjectItem,
} from "./platform.ts";
import { useWorkspaceUpdates } from "./workspace/useWorkspaceUpdates.ts";
import { useTimelineWindow } from "./workspace/useTimelineWindow.ts";
import { useConversationModes } from "./workspace/useConversationModes.ts";
import { createApiClient } from "./api.ts";
import { restoreDesktopAppearance, toggleDesktopInspector, useAppearanceWarning, useTheme } from "./theme.ts";
import type {
  Attachment,
  BackendProbeTarget,
  ContextDeliveryProjectionItem,
  ConversationItem,
  Message,
  MessagePage,
  ModelApiBackendId,
  Run,
  State,
  WorkspaceBinding,
} from "./types.ts";
import { GroupSettings } from "./components/DeferredSettings.tsx";
import { providerStatusLabel } from "./components/settings/providerStatus.ts";
import { resolveSpaceRecoveryState } from "./components/settings/spaceRecovery.ts";
import { cleanupResult, spaceCandidates } from "./components/settings/spaceSummary.ts";
import type {
  AgentApprovalSummary,
  AgentRequestSummary,
  AgentSessionSummary,
  BackendCapabilityItem,
  BackendProbeResultItem,
  BackupRestoreLocator,
  CodexStatusSummary,
  DiscussionSummary,
  KnowledgeSummary,
  MemberRuntimeSnapshotSummary,
  ModelApiCredentialView,
  QueueJob,
  SettingsTabId,
  SpaceExecutionResult,
  SpacePlan,
  SpaceSnapshot,
} from "./components/GroupSettings.tsx";

export type { ContextDeliveryProjectionItem } from "./types.ts";

export type WorkMode = "plan" | "build";

interface PendingMessage extends PendingTimelineMessage {
  viewer: string;
  payload: ReturnType<typeof messageRequest>;
}

const tokenKey = "pa_token";
const locatorKey = "pa_backup_restore_locator";
const workModeKey = "pa_work_mode";

function loadInitialWorkMode(): WorkMode {
  try {
    return localStorage.getItem(workModeKey) === "build" ? "build" : "plan";
  } catch {
    return "plan";
  }
}
const TERMINAL_RUN_STATES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted_unknown",
]);

function makeOpId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 12)}`;
}

function loadInitialLocator(): BackupRestoreLocator {
  const defaults: BackupRestoreLocator = {
    originalRoot: "",
    backupIncludePaths: "",
    backupDestination: "",
    backupOperationId: makeOpId("bk"),
    completedBackupOperationId: "",
    backupPath: "",
    backupManifestHash: "",
    restoreTarget: "",
    restoreOperationId: makeOpId("rst"),
    lastRestoredTarget: "",
  };
  try {
    const raw = localStorage.getItem(locatorKey);
    if (!raw) {
      localStorage.setItem(locatorKey, JSON.stringify(defaults));
      return defaults;
    }
    const parsed = JSON.parse(raw) as Partial<BackupRestoreLocator>;
    const merged: BackupRestoreLocator = {
      ...defaults,
      backupRecoveryRequired: parsed.backupRecoveryRequired === true,
      restoreRecoveryRequired: parsed.restoreRecoveryRequired === true,
      originalRoot: typeof parsed.originalRoot === "string" ? parsed.originalRoot : "",
      backupIncludePaths: typeof parsed.backupIncludePaths === "string" ? parsed.backupIncludePaths : "",
      backupDestination: typeof parsed.backupDestination === "string" ? parsed.backupDestination : "",
      backupOperationId: typeof parsed.backupOperationId === "string" && parsed.backupOperationId ? parsed.backupOperationId : defaults.backupOperationId,
      completedBackupOperationId: typeof parsed.completedBackupOperationId === "string" ? parsed.completedBackupOperationId : "",
      backupPath: typeof parsed.backupPath === "string" ? parsed.backupPath : "",
      backupManifestHash: typeof parsed.backupManifestHash === "string" ? parsed.backupManifestHash : "",
      restoreTarget: typeof parsed.restoreTarget === "string" ? parsed.restoreTarget : "",
      restoreOperationId: typeof parsed.restoreOperationId === "string" && parsed.restoreOperationId ? parsed.restoreOperationId : defaults.restoreOperationId,
      lastRestoredTarget: typeof parsed.lastRestoredTarget === "string" ? parsed.lastRestoredTarget : "",
    };
    localStorage.setItem(locatorKey, JSON.stringify(merged));
    return merged;
  } catch {
    return defaults;
  }
}

function requestError(reason: unknown, fallback: string) {
  if (reason instanceof TypeError && /failed to fetch|network|load failed/i.test(reason.message)) {
    return "暂时无法连接本地服务，请检查连接后重试。";
  }
  return reason instanceof Error ? reason.message : fallback;
}

function dispatchNotice(result: {dispatch?: {status?: string; reason?: string}}) {
  return result.dispatch?.status === "blocked"
    ? "消息已保存，暂未投递。" + (result.dispatch.reason || "请检查成员连接与协作配置。")
    : "";
}

function focusComposer() {
  document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus({ preventScroll: true });
}

function bindingKey(binding?: WorkspaceBinding | null): string {
  if (!binding) return "";
  return `${binding.epoch}:${binding.instanceId}:${binding.projectId}:${binding.workspaceMode}`;
}

function WorkbenchBrand() {
  return <div className="atelier-topbar-brand">
    <AtelierLogo size={18} />
    <span className="atelier-topbar-title">ATELIER</span>
  </div>;
}

function ProjectTransition({ status, error, retry }: { status: string; error?: string; retry?: () => void }) {
  return <main className="workbench at-workspace project-transition">
    <header className="atelier-topbar"><WorkbenchBrand /></header>
    <div className="project-transition-content">
      {error ? <>
        <h1>项目暂时无法显示</h1>
        <p role="alert">{error}</p>
        <button type="button" className="btn btn-primary" onClick={retry}>重新加载项目</button>
      </> : <p role="status">{status}</p>}
    </div>
  </main>;
}

export function App() {
  const { preference: themePreference, resolved: theme, setTheme, toggleTheme, inspectorOpen } = useTheme();
  const appearanceWarning = useAppearanceWarning();
  const desktopMode = isDesktopPlatform();
  const [token, setToken] = useState(() => (desktopMode ? "" : localStorage.getItem(tokenKey) ?? ""));
  const [tokenInput, setTokenInput] = useState(token);
  const [desktopBootstrapping, setDesktopBootstrapping] = useState(desktopMode);
  const [board, setBoard] = useState<Board | null>(null);
  const [assistant, setAssistant] = useState<AssistantEntry | null>(null);
  const [awayOpen, setAwayOpen] = useState(false);
  const [planSession, setPlanSession] = useState<PlanSession>();
  type BoardReview = {
    binding: WorkspaceBinding;
    source: BoardBookmark;
    entries: ReviewQueueEntry[];
    focused?: boolean;
    revisionKey?: string;
  };
  type ReviewTarget = { kind: ReviewKind; id: string; initialPath?: string; sequence?: BoardReview; refreshKey?: string };
  const [review, setReview] = useState<(ReviewTarget & { back?: ReviewTarget; searchEntry?: ReviewSearchEntry }) | null>(null);
  const reviewSession = useRef(new Map<string, ReviewSession>());
  // Each visit to the board starts its own queue. A detour through the
  // assistant may open another entry without moving the queue's cursor.
  const reviewVisit = useRef<{ source: BoardBookmark; opened: Set<string>; focused?: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    if (!review?.sequence && !review?.back?.sequence) reviewVisit.current = undefined;
  }, [review]);
  const recordOpenedReview = useCallback(() => {
    const sequence = review?.sequence ?? review?.back?.sequence;
    const visit = reviewVisit.current;
    if (!review || !sequence || !visit || visit.source !== sequence.source) return;
    const entry = sequence.entries.find(entry => entry.kind === review.kind && entry.id === review.id);
    // Only a successfully loaded review can supersede the first search hit.
    if (entry) visit.opened.add(entry.key);
  }, [review]);
  const [findOpen, setFindOpen] = useState<boolean | {
    id: string; query: string; conversationId: string; request: string;
  }>(false);
  const findInput = useRef<HTMLInputElement>(null);
  const [revision, setRevision] = useState<ReviewDraft>();
  const [draftTaskId, setDraftTaskId] = useState<string>();
  const [anchor, setAnchor] = useState<{ kind: string; id: string; scope?: string; taskQuery?: string } | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const navToggle = useRef<HTMLButtonElement>(null);
  const [navSearchFocusSeq, setNavSearchFocusSeq] = useState(0);
  const [isDesktopViewport, setIsDesktopViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 960 : true,
  );
  const [isWideViewport, setIsWideViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1280 : true,
  );
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const toggleInspector = useCallback(() => {
    if (isWideViewport) {
      toggleDesktopInspector();
    } else {
      setMobileInspectorOpen((prev) => !prev);
    }
  }, [isWideViewport]);
  const [bindingBusy, setBindingBusy] = useState(false);
  const openingWorkspace = useRef(false);
  const retryingProject = useRef(false);
  const [opening, setOpening] = useState<{ binding?: WorkspaceBinding; role: string; error?: string; retry?: boolean }>();
  useLayoutEffect(() => {
    if (!opening || opening.error) return;
    // Inert content can still have shortcuts registered on document or window.
    const blockShortcuts = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", blockShortcuts, true);
    return () => window.removeEventListener("keydown", blockShortcuts, true);
  }, [opening]);
  const autoOpenTriedRef = useRef(false);
  const pairInFlightRef = useRef<Promise<{ ok: true; token: string } | { ok: false; error: string }> | null>(null);
  const projectPathInputRef = useRef<HTMLInputElement | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("members");
  const [showAssignments, setShowAssignments] = useState(false);
  const [connectionTarget, setConnectionTarget] = useState<ModelApiBackendId | "codex-cli">();
  const [recentProjects, setRecentProjects] = useState<RecentProjectItem[]>([]);
  const [desktopCorruptWarning, setDesktopCorruptWarning] = useState<string | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [actionError, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const error = actionError || loadError;
  const clearErrors = () => { setError(""); setLoadError(""); };
  const [settings, setSettings] = useState(false);
  const [viewer, setViewer] = useState("owner");
  const [projectPath, setProjectPath] = useState("");
  const [projectName, setProjectName] = useState("");
  const [pendingMessages, renderPendingMessages] = useState<PendingMessage[]>([]);
  const pendingRef = useRef(pendingMessages);
  const setPendingMessages = (change: PendingMessage[] | ((list: PendingMessage[]) => PendingMessage[])) => {
    const next = typeof change === "function" ? change(pendingRef.current) : change;
    pendingRef.current = next;
    renderPendingMessages(next);
  };
  useLayoutEffect(() => registerPendingCount(() => pendingRef.current.length), []);
  useLayoutEffect(() => {
    // Electron already negotiates close via the main process. A second
    // beforeunload there would make an explicit discard impossible.
    if (desktopMode || !pendingMessages.length) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!pendingRef.current.length) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [desktopMode, pendingMessages.length]);
  const [conversationSwitching, setConversationSwitching] = useState(false);
  const [busyDirectBuildId, setBusyDirectBuildId] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState("");
  const [runLogs, setRunLogs] = useState("");
  const [roundTask, setRoundTask] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [selectedRoundId, setSelectedRoundId] = useState("");
  const [runTask, setRunTask] = useState("");
  const [runRound, setRunRound] = useState("");
  const [ack, setAck] = useState("");
  const [queueTask, setQueueTask] = useState("");
  const [queueRound, setQueueRound] = useState("");
  const [queueBusy, setQueueBusy] = useState(false);
  const [queueStatus, setQueueStatus] = useState("");
  const [codexBusy, setCodexBusy] = useState(false);
  const [codexStatusMessage, setCodexStatusMessage] = useState("");
  const [collabBusy, setCollabBusy] = useState(false);
  const [collabStatusMessage, setCollabStatusMessage] = useState("");
  const [contextDeliveries, setContextDeliveries] = useState<{
    available: boolean;
    items: ContextDeliveryProjectionItem[];
  }>({ available: true, items: [] });
  const [memberRuntime, setMemberRuntime] = useState<MemberRuntimeSnapshotSummary | null>(null);
  const [locator, setLocator] = useState<BackupRestoreLocator>(() => loadInitialLocator());
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupStatus, setBackupStatus] = useState("");
  const [restoreStatus, setRestoreStatus] = useState("");
  const [spaceSnapshot, setSpaceSnapshot] = useState<SpaceSnapshot | null>(null);
  const [spaceSelectedIds, setSpaceSelectedIds] = useState<string[]>([]);
  const [spacePlan, setSpacePlan] = useState<SpacePlan | null>(null);
  const [spaceResult, setSpaceResult] = useState<SpaceExecutionResult | null>(null);
  const [spaceStatus, setSpaceStatus] = useState("");
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [selectedRecoveryOpId, setSelectedRecoveryOpId] = useState("");
  const [backendCapabilities, setBackendCapabilities] = useState<BackendCapabilityItem[]>([]);
  const [modelCredentials, setModelCredentials] = useState<
    Record<"openai-api" | "deepseek-api", ModelApiCredentialView> | null
  >(null);
  const [credentialsBusy, setCredentialsBusy] = useState(false);
  const [credentialsMessage, setCredentialsMessage] = useState("");
  const [probeResults, setProbeResults] = useState<Record<string, BackendProbeResultItem>>({});
  const [probeBusy, setProbeBusy] = useState(false);
  const capabilityRead = useRef(0);
  const roleSaves = useRef(new Set<string>());
  const loadSeq = useRef(0);
  const loadInFlightRef = useRef(false);
  const snapshotSeq = useRef<number | undefined>(undefined);
  const readController = useRef<AbortController | null>(null);
  const summaryController = useRef<AbortController | null>(null);
  const projectRead = useRef<{
    key: string;
    token: string;
    viewer: string;
    seq?: number;
    controller: AbortController;
  } | null>(null);
  useEffect(() => () => {
    readController.current?.abort();
    summaryController.current?.abort();
    projectRead.current?.controller.abort();
  }, []);
  const viewerRef = useRef("owner");
  const selectedRef = useRef("");
  const runSeq = useRef(0);
  const spaceSeq = useRef(0);
  const queueSeq = useRef(0);
  const [loadedViewer, setLoadedViewer] = useState("owner");
  const lastViewer = useRef("owner");
  const lastSelection = useRef("");
  const savingSelection = useRef(Promise.resolve());
  useLayoutEffect(() => {
    if (!desktopMode) return;
    return registerDraftFlushHandler(async () => {
      // The old binding must still be active while the desktop process checks this write.
      await savingSelection.current;
      return { ok: true, saved: false, dirty: false };
    });
  }, [desktopMode]);
  const boardBookmark = useRef<BoardBookmark | null>(null);
  const latestWork = useRef(state?.workSummary);
  useLayoutEffect(() => { latestWork.current = state?.workSummary; }, [state?.workSummary]);
  const inspecting = !!review && viewer === "owner" && loadedViewer === viewer;
  const outcomes = useMemo(() => inspecting && state ? outcomeIndex(state) : undefined, [inspecting, state]);
  useLayoutEffect(() => {
    if (!review?.sequence || review.sequence.source.page !== board) return;
    const { source, entries } = review.sequence;
    const entry = entries.find(entry => entry.kind === review.kind && entry.id === review.id);
    if (!entry) return;
    const index = source.order.indexOf(entry.key);
    // Restore the original file/preview only on its own row. The other
    // entries share the board filters and scroll anchor, not that file.
    boardBookmark.current = index < 0 || index === source.index ? source :
      { ...source, index, taskId: entry.taskId, focus: "row", preview: undefined };
  }, [board, review]);
  const [draftIds, setDraftIds] = useState<ReadonlySet<string>>(new Set());
  const flagDraft = useCallback((id: string, present: boolean) => {
    setDraftIds(previous => {
      if (previous.has(id) === present) return previous;
      const updated = new Set(previous);
      if (present) updated.add(id);
      else updated.delete(id);
      return updated;
    });
  }, []);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const api = useMemo(() => createApiClient(() => tokenRef.current), []);
  const bindingRef = useRef<WorkspaceBinding | null>(null);
  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);
  const [workMode, setWorkMode] = useState<WorkMode>(() => loadInitialWorkMode());
  const modes = useConversationModes();
  const [activeConversationId, setActiveConversationId] = useState<string | undefined>(undefined);
  const [boardReturn, setBoardReturn] = useState<{
    bookmark: BoardBookmark; conversationId: string; scope: string;
  } | null>(null);
  const conversationScope = JSON.stringify([bindingKey(state?.workspaceBinding), viewer]);
  const [composerTarget, setComposerTarget] = useState<{ scope: string; id?: string }>();
  const [historyTaskId, setHistoryTaskId] = useState<string>();
  const returnTarget = boardReturn?.scope === conversationScope &&
    boardReturn.conversationId === activeConversationId ? boardReturn : null;
  useLayoutEffect(() => {
    // Creating, archiving or handing off a conversation may change the selection outside the sidebar.
    if (boardReturn && !returnTarget) setBoardReturn(null);
  }, [boardReturn, returnTarget]);
  const activeConversationIdRef = useRef<string | undefined>(undefined);
  const taskHighlight = useRef<(() => void) | undefined>(undefined);
  const releaseTaskHighlight = useCallback(() => {
    taskHighlight.current?.();
    taskHighlight.current = undefined;
  }, []);
  const timeline = useTimelineWindow({
    api,
    viewer,
    seeking: typeof findOpen === "object" && findOpen.conversationId === activeConversationId,
    binding: state?.workspaceBinding,
    conversationId: !conversationSwitching && loadedViewer === viewer
      ? activeConversationId ?? state?.activeConversationId ?? state?.conversations?.[0]?.id : undefined,
    messages: state?.messages,
    messagePage: state?.messagePage,
    closeSearch: () => setFindOpen(false),
    onNavigate: releaseTaskHighlight,
  });
  // Returning to a conversation may briefly mount the latest page before
  // restoring an older anchor. Only the reader can confirm it followed the end.
  const [followingScope, setFollowingScope] = useState<string | null>(null);
  useLayoutEffect(() => setHistoryTaskId(undefined), [timeline.scope, board, review]);
  // Task search borrows the find highlight, never the conversation-wide query.
  // Release expanded code, filename marks and ranges when leaving the hit.
  useLayoutEffect(() => releaseTaskHighlight, [
    releaseTaskHighlight, timeline.scope, timeline.paging.goLatest, timeline.returned, findOpen, historyTaskId, board, review,
  ]);
  const [readBoundary, setReadBoundary] = useState<{ scope: string; seen: number } | null>(null);
  const onFollowingChange = useCallback((following: boolean) => {
    setFollowingScope(following ? timeline.scope : null);
  }, [timeline.scope]);
  const lastHandoffHit = useRef<HandoffHit | undefined>(undefined);
  useLayoutEffect(() => { lastHandoffHit.current = undefined; }, [timeline.scope, timeline.paging.goLatest, timeline.returned]);
  useLayoutEffect(() => { if (findOpen) lastHandoffHit.current = undefined; }, [findOpen]);
  const [handoffDraft, setHandoffDraft] = useState<{
    content: string;
    sourceMessageIds?: string[];
    single?: boolean;
    sources?: HandoffSources;
  } | null>(null);
  const [starterPrompt, setStarterPrompt] = useState<{ text: string; seq: number } | null>(null);
  const quoteInComposer = useRef<((text: string) => boolean) | null>(null);
  const [mentionInsert, setMentionInsert] = useState<{ roleId: string; roleName: string; seq: number } | null>(null);
  const handleMentionRole = useCallback((role: { id: string; name: string }) => {
    setMentionInsert((prev) => ({
      roleId: role.id,
      roleName: role.name,
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, []);
  const focusAfterSwitch = useRef(false);
  // A background snapshot can finish while the create POST is in flight.
  // Keep the original draft locked independently of conversationSwitching.
  const [creatingConversation, setCreatingConversation] = useState(false);
  const creation = useRef<symbol | null>(null);
  function leaveCreation() {
    if (!creation.current) return;
    creation.current = null;
    setCreatingConversation(false);
    focusAfterSwitch.current = false;
  }
  const onComposerReady = useCallback(() => {
    if (!focusAfterSwitch.current) return;
    focusAfterSwitch.current = false;
    focusComposer();
  }, []);
  function resetNavigation() {
    leaveCreation();
    boardBookmark.current = null;
    setBoardReturn(null);
    focusAfterSwitch.current = false;
    setBoard(null);
    setReview(null);
    setFindOpen(false);
    setAnchor(null);
    setRevision(undefined);
    planEdits.current.clear();
    currentPlanEdit.current = undefined;
    setPlanEdit(undefined);
    setDraftMessage(null);
    setDraftTaskId(undefined);
    setMobileInspectorOpen(false);
    setRoundTask("");
    setSelectedTaskId("");
    setSelectedRoundId("");
    setSelectedRun("");
    setRunLogs("");
    selectedRef.current = "";
    ++runSeq.current;
    setHandoffDraft(null);
    setError("");
    reviewSession.current.clear();
    setStarterPrompt(null);
    setMentionInsert(null);
  }
  useEffect(() => {
    if (!anchor || conversationSwitching || board || review || !state) return;
    if (anchor.scope && anchor.scope !== timeline.scope) { setAnchor(null); return; }
    if (anchor.kind === "msg" && timeline.paging.busy) return;
    const target = anchor.kind + ":" + anchor.id;
    const frame = requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>('[data-entry-id="'+CSS.escape(target)+'"]' +
        (anchor.kind === "msg" ? "" : ',[data-entry-id^="'+CSS.escape(target)+':v"]'));
      if (card) {
        releaseTaskHighlight();
        if (anchor.kind === "msg" && anchor.taskQuery) {
          taskHighlight.current = highlightMessage(card, anchor.taskQuery);
        } else if (anchor.kind === "msg") {
          card.scrollIntoView({ block: "start" });
          if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
            card.animate([{ backgroundColor: "var(--bg-pane-active)" }, { backgroundColor: "transparent" }], 900);
          }
        } else {
          card.scrollIntoView({ block: "center" });
          card.focus({preventScroll:true});
        }
      }
      setAnchor(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [anchor, conversationSwitching, board, review, state, timeline.scope, timeline.paging.busy, releaseTaskHighlight]);
  const planEdits = useRef(new Map<string, PlanEdit>());
  const currentPlanEdit = useRef<PlanEdit | undefined>(undefined);
  const [planEdit, setPlanEdit] = useState<PlanEdit>();
  const [draftMessage, setDraftMessage] = useState<TimelineMessage | null>(null);
  const planReadiness = usePlanReadiness(state, api.postJson, loadedViewer === viewer && viewer === "owner" &&
    (!!draftMessage || !!state?.collaboration?.plans?.some(plan => plan.state === "draft")), settings);
  const planPrivacy = planAccessIssue(draftMessage?.audience, planReadiness);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [recentOpen, setRecentOpen] = useState(false);
  const [readerCount, setReaderCount] = useState(0);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const settingsOpenerRef = useRef<HTMLElement | null>(null);
  const prevSettingsRef = useRef(false);

  const updateLocator = useCallback((patch: Partial<BackupRestoreLocator>) => {
    setLocator((previous) => {
      const next = { ...previous, ...patch };
      try { localStorage.setItem(locatorKey, JSON.stringify(next)); } catch { /* ignore storage errors */ }
      return next;
    });
  }, []);

  const load = async (
    activeToken = tokenRef.current,
    role = viewerRef.current,
    conversationId = activeConversationIdRef.current,
    switchOnly = false,
    openingTarget?: { binding?: WorkspaceBinding },
  ) => {
    if (openingWorkspace.current && !openingTarget) return;
    if (!activeToken || role !== viewerRef.current || activeToken !== tokenRef.current) return;
    const seq = ++loadSeq.current;
    if (switchOnly) setLoadError("");
    const modeVersion = modes.version.current;
    readController.current?.abort();
    summaryController.current?.abort();
    const { signal } = readController.current = new AbortController();
    loadInFlightRef.current = true;
    try {
      const stale = () => signal.aborted || seq !== loadSeq.current || viewerRef.current !== role || tokenRef.current !== activeToken;
      const owner = role === "owner";
      const changedViewer = lastViewer.current !== role;
      const prefetch = desktopMode && owner && (!!openingTarget || !conversationId || changedViewer);
      let navigation = prefetch ? await readDesktopNavigation() : null;
      if (stale()) return;
      const expected = openingTarget?.binding;
      if (expected && (navigation?.projectId !== expected.projectId || navigation?.root !== expected.root ||
          expected.workspaceMode !== "read-write")) navigation = null;
      const requested = navigation?.conversationId ?? (openingTarget || (desktopMode && changedViewer) ? undefined : conversationId);
      let payload = await api.fetchState(role, activeToken, requested, signal);
      if (stale()) return;
      const prevKey = bindingKey(bindingRef.current);
      const nextKey = bindingKey(payload.workspaceBinding ?? null);
      if (expected && (!payload.bound || bindingKey(expected) !== nextKey || payload.workspaceBinding?.root !== expected.root)) {
        throw new Error("项目已切换，请重新核实。");
      }
      let preserveSelection = false;
      if (prevKey !== nextKey || changedViewer) {
        const binding = payload.workspaceBinding;
        let drafts: string[] = [];
        if (owner && payload.bound && binding?.workspaceMode === "read-write") {
          const visible = new Set(payload.conversations?.filter(c => !c.archivedAt && c.projectId === binding.projectId).map(c => c.id));
          if (desktopMode) {
            // The service can rebind between IPC and HTTP (also on reconnect).
            // Only use the owner's saved selection and badges for this project.
            if (!prefetch || navigation?.projectId !== binding.projectId || navigation?.root !== binding.root) {
              navigation = await readDesktopNavigation();
            }
            if (stale()) return;
            const matches = navigation?.projectId === binding.projectId && navigation?.root === binding.root;
            preserveSelection = !matches && !!window.desktopAPI?.recent?.resume;
            const saved = matches ? navigation?.conversationId : undefined;
            if (matches) drafts = navigation?.draftIds?.filter(id => visible.has(id)) ?? [];
            const desired = saved && visible.has(saved) ? saved : undefined;
            if ((desired && payload.activeConversationId !== desired) ||
                (!desired && prevKey !== nextKey && requested && visible.has(requested))) {
              payload = await api.fetchState(role, activeToken, desired, signal);
              if (stale()) return;
              if (bindingKey(payload.workspaceBinding) !== nextKey || payload.workspaceBinding?.root !== binding.root ||
                  (desired && payload.activeConversationId !== desired)) throw new Error("项目或对话已变化，请重新加载。");
            }
          } else drafts = browserDraftIds(binding.root, binding.projectId, [...visible]);
        }
        setDraftIds(new Set(drafts));
        lastViewer.current = role;
      }
      if (openingTarget && payload.bound && (!payload.workspaceBinding || !payload.conversations?.some(c =>
          !c.archivedAt && c.projectId === payload.workspaceBinding?.projectId && c.id === payload.activeConversationId))) {
        throw new Error("无法核实项目中的当前对话。");
      }
      bindingRef.current = payload.workspaceBinding ?? null;
      if (prevKey !== nextKey) {
        resetNavigation();
        modes.reset();
        ++capabilityRead.current;
        setCredentialsMessage("");
        setProbeResults({});
        spaceSeq.current += 1;
        queueSeq.current += 1;
        setSpaceSnapshot(null);
        setSpaceSelectedIds([]);
        setSpacePlan(null);
        setSpaceResult(null);
        setSpaceStatus("");
        setSelectedRecoveryOpId("");
        setSpaceBusy(false);
        setQueueTask("");
        setQueueRound("");
        setQueueStatus("");
        setQueueBusy(false);
        setCodexStatusMessage("");
        setCodexBusy(false);
        setCollabStatusMessage("");
        setCollabBusy(false);
        setBusyDirectBuildId(null);
        setPendingMessages([]);
        setConversationSwitching(false);
        setContextDeliveries({ available: true, items: [] });
        setMemberRuntime(null);
        setHandoffDraft(null);
      }
      if (payload.bound) {
        payload.conversations = modes.reconcile(payload.conversations, modeVersion);
        const resolvedConvId = payload.activeConversationId ?? payload.conversations?.[0]?.id ?? undefined;
        const mode = payload.conversations?.find(c => c.id === resolvedConvId)?.mode;
        if (mode && (prevKey !== nextKey || resolvedConvId !== activeConversationIdRef.current)) setWorkMode(mode);
        if (resolvedConvId !== activeConversationIdRef.current) {
          activeConversationIdRef.current = resolvedConvId;
          setActiveConversationId(resolvedConvId);
        }
      } else {
        activeConversationIdRef.current = undefined;
        setActiveConversationId(undefined);
      }
      // The unscoped initial HTTP response may contain messages from every chat.
      if (payload.activeConversationId && payload.messages) {
        payload.messages = payload.messages.filter(m => (m.conversationId ?? "default") === payload.activeConversationId);
      }
      snapshotSeq.current = payload.changeSeq;
      setState(payload);
      setConversationSwitching(false);
      setLoadedViewer(role);
      // These two resources are project-wide. Share a successful or pending
      // read only across pure conversation switches within the same revision.
      const prior = projectRead.current;
      const reuse = switchOnly && payload.bound && nextKey && prior?.key === nextKey &&
        prior.viewer === role && prior.token === activeToken && prior.seq === payload.changeSeq;
      if (!reuse) {
        prior?.controller.abort();
        projectRead.current = null;
      }
      if (payload.bound && !reuse) {
        const controller = new AbortController();
        const read = { key: nextKey, token: activeToken, viewer: role, seq: payload.changeSeq, controller };
        projectRead.current = read;
        void Promise.all([
          api.fetchContextDeliveries(role, payload.workspaceBinding, activeToken, controller.signal),
          api.fetchMemberRuntime(payload.workspaceBinding, activeToken, controller.signal),
        ]).then(([delData, rtData]) => {
          if (controller.signal.aborted || role !== viewerRef.current || activeToken !== tokenRef.current ||
              bindingKey(bindingRef.current) !== nextKey) return;
          if (delData) setContextDeliveries({
            available: delData.available !== false,
            items: Array.isArray(delData.items) ? delData.items : [],
          });
          if (rtData) setMemberRuntime(rtData);
          if (!delData || !rtData) projectRead.current = null;
        });
      } else if (!payload.bound) {
        setContextDeliveries({ available: true, items: [] });
        setMemberRuntime(null);
      }
      const selected = payload.activeConversationId;
      const selectionKey = JSON.stringify([nextKey, selected]);
      if (preserveSelection) lastSelection.current = selectionKey;
      if (!preserveSelection && payload.bound && desktopMode && owner && payload.workspaceBinding?.workspaceMode === "read-write" &&
          selected && payload.conversations?.some(c => !c.archivedAt && c.projectId === payload.workspaceBinding?.projectId && c.id === selected) &&
          (prevKey !== nextKey || lastSelection.current !== selectionKey)) {
        lastSelection.current = selectionKey;
        const write = recordDesktopRecentProject({
          path: payload.workspaceBinding.root, projectId: payload.workspaceBinding.projectId,
          name: payload.workspace?.name, conversationId: selected, viewer: "owner",
        });
        savingSelection.current = write.catch(() => {});
        void write.then(async () => {
          if (prevKey === nextKey) return;
          const recent = await listDesktopRecentProjects();
          if (bindingKey(bindingRef.current) !== nextKey) return;
          setRecentProjects(recent.items);
          if (recent.corrupted) setDesktopCorruptWarning(`桌面状态文件已损坏（${recent.corruptReason ?? "格式错误"}），已保留原文件。`);
        }).catch(() => {
          if (lastSelection.current !== selectionKey || bindingKey(bindingRef.current) !== nextKey) return;
          lastSelection.current = "";
          setDesktopCorruptWarning("无法保存最近打开的对话，下次可能需要手动选择。");
        });
      }
      if (payload.bound && prevKey !== nextKey) {
        if (payload.workspaceMode === "read-write" && payload.workspaceBinding?.root) {
          updateLocator({ originalRoot: payload.workspaceBinding.root });
        } else if (payload.workspaceMode === "restored-read-only" && payload.restoreInfo) {
          updateLocator({
            originalRoot: payload.restoreInfo.sourceRoot,
            lastRestoredTarget: payload.restoreInfo.targetRoot,
          });
        }
      }
      setLoadError("");
    } catch (reason) {
      if (signal.aborted || seq !== loadSeq.current || viewerRef.current !== role || tokenRef.current !== activeToken) return;
      if (openingTarget) throw reason;
      setLoadError(requestError(reason, "加载失败"));
    } finally {
      if (seq === loadSeq.current) loadInFlightRef.current = false;
    }
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (desktopMode) {
      document.documentElement.dataset.desktop = "1";
    } else {
      delete document.documentElement.dataset.desktop;
    }
    syncDesktopTitleBarTheme(theme);
  }, [desktopMode, theme]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 960px)");
    const update = () => {
      setIsDesktopViewport(mq.matches);
      if (mq.matches) setNavOpen(false);
    };
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 1280px)");
    const update = () => {
      setIsWideViewport(mq.matches);
      if (mq.matches) setMobileInspectorOpen(false);
    };
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (desktopMode) {
      let active = true;
      const uninstallFlushBridge = installDesktopDraftFlushBridge();
      void (async () => {
        try {
          const boot = await bootstrapDesktop();
          if (!active) return;
          if (boot?.appearance) restoreDesktopAppearance(boot.appearance);
          const recent = await listDesktopRecentProjects();
          if (!active) return;
          setRecentProjects(recent.items);
          if (recent.corrupted) {
            setDesktopCorruptWarning(`桌面状态文件已损坏（${recent.corruptReason ?? "格式错误"}），已保留原文件。`);
          }
          if (boot?.sessionToken) {
            tokenRef.current = boot.sessionToken;
            setToken(boot.sessionToken);
            await load(boot.sessionToken);
            if (active && !bindingRef.current && !autoOpenTriedRef.current && recent.items.length > 0) {
              autoOpenTriedRef.current = true;
              const firstRecent = recent.items.find(
                (item) => Boolean(item && typeof item.path === "string" && item.path.trim()),
              );
              if (firstRecent) {
                try {
                  const derivedName =
                    firstRecent.name?.trim() ||
                    firstRecent.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ||
                    "我的个人项目";
                  await changeWorkspace({
                    path: firstRecent.path,
                    name: derivedName,
                    expectedProjectId: firstRecent.projectId ?? null,
                  });
                } catch (reason) {
                  if (active) setError(requestError(reason, "无法打开最近项目，请重新选择项目目录。"));
                }
              }
            }
          } else {
            setError("桌面宿主未能返回本地服务启动信息，请重新启动应用。");
          }
        } catch (reason) {
          if (active) setError(reason instanceof Error ? reason.message : "桌面初始化失败");
        } finally {
          if (active) setDesktopBootstrapping(false);
        }
      })();
      return () => {
        active = false;
        uninstallFlushBridge();
      };
    }
    let pairPromise = pairInFlightRef.current;
    if (!pairPromise && typeof window !== "undefined") {
      const pairCode = new URLSearchParams(window.location.search).get("pair")?.trim() ?? "";
      if (pairCode) {
        window.history.replaceState(null, "", window.location.pathname);
        pairPromise = (async () => {
          try {
            const response = await fetch("/api/auth/pair", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: pairCode }),
            });
            const payload = (await response.json().catch(() => ({}))) as {
              token?: string;
              error?: string;
            };
            if (!response.ok || typeof payload.token !== "string" || !payload.token) {
              return { ok: false as const, error: payload.error || "配对码无效或已过期" };
            }
            return { ok: true as const, token: payload.token };
          } catch (reason) {
            return {
              ok: false as const,
              error: reason instanceof Error ? reason.message : "配对失败，请重新获取配对码",
            };
          }
        })();
        pairInFlightRef.current = pairPromise;
      }
    }
    if (pairPromise) {
      let active = true;
      void pairPromise.then(async (result) => {
        if (!active) return;
        pairInFlightRef.current = null;
        if (!result.ok) {
          setError(result.error);
          return;
        }
        try {
          localStorage.setItem(tokenKey, result.token);
        } catch {
          /* ignore storage errors */
        }
        tokenRef.current = result.token;
        setToken(result.token);
        setTokenInput(result.token);
        setError("");
        await load(result.token);
      });
      return () => {
        active = false;
      };
    }
    if (token) void load(token);
  }, []);

  const isBoundWorkspace = Boolean(token && state?.bound && state?.workspaceBinding);
  const hasActiveSession = Boolean(token && state);
  const shortcutHandlersRef = useRef<{
    hasDialogModal: boolean;
    navOpen: boolean;
    settingsOpen: boolean;
    canEditWorkspace: boolean;
    canCreateConversation: boolean;
    find: () => void;
    toggleNav: () => void;
    toggleDesktopNav?: () => void;
    toggleSettings: () => void;
    toggleWorkMode: () => void;
    toggleShortcutHelp: () => void;
    createConversation: () => void;
  } | null>(null);
  useEffect(() => {
    if (!hasActiveSession) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      const handlers = shortcutHandlersRef.current;
      if (!handlers) return;

      const target = event.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable),
      );
      const isComposerInput = Boolean(target?.classList.contains("composer-input"));

      // Bare `?` outside inputs opens shortcut help
      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key === "?") {
        if (isEditable || handlers.hasDialogModal || document.querySelector("dialog[open]")) return;
        event.preventDefault();
        handlers.toggleShortcutHelp();
        return;
      }

      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (handlers.hasDialogModal || document.querySelector("dialog[open]")) return;

      const key = event.key.toLowerCase();

      if (!event.shiftKey && event.key === "/") {
        event.preventDefault();
        handlers.toggleShortcutHelp();
        return;
      }

      if (!event.shiftKey && key === "f" && !handlers.navOpen && !handlers.settingsOpen) {
        event.preventDefault();
        handlers.find();
        return;
      }
      if (!event.shiftKey && key === "k") {
        event.preventDefault();
        handlers.toggleNav();
        return;
      }
      if (!event.shiftKey && key === "b" && event.keyCode !== 229 && handlers.toggleDesktopNav &&
          !handlers.settingsOpen && (!isEditable || isComposerInput || target?.classList.contains("nav-search-input"))) {
        event.preventDefault();
        if (!event.repeat) handlers.toggleDesktopNav();
        return;
      }

      if (isEditable && !isComposerInput) return;

      if (!event.shiftKey && event.key === ",") {
        event.preventDefault();
        handlers.toggleSettings();
        return;
      }

      if (handlers.navOpen || handlers.settingsOpen) return;

      if (!event.shiftKey && event.key === ".") {
        if (!handlers.canEditWorkspace) return;
        event.preventDefault();
        handlers.toggleWorkMode();
        return;
      }

      if (key === "n") {
        if (!handlers.canCreateConversation) return;
        event.preventDefault();
        handlers.createConversation();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [hasActiveSession]);

  const hasActiveQueueJob = Boolean(
    state?.bound &&
      (state.queue ?? []).some((job) => job.state === "starting" || job.state === "running"),
  );

  const directBuilds = state?.directBuilds ?? [];
  const hasActiveDirectBuild = directBuilds.some((b) => b.state === "running");
  const hasActiveCollaboration = Boolean(
    state?.bound &&
      ((state.collaboration?.discussions ?? []).some((d) => d.state === "running") ||
        (state.collaboration?.plans ?? []).some((p) => p.state === "review_pending") ||
        (state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).some(
          (dr) => resolveDevRoundDisplayStatus(dr, state.queue).isActivelyRunning,
        )),
  );

  const refreshWorkbench = async () => {
    if (openingWorkspace.current) return;
    const binding = bindingKey(bindingRef.current);
    const modeVersion = modes.version.current;
    const role = viewerRef.current;
    if (!binding || loadedViewer !== role) return load();
    const { signal } = summaryController.current = new AbortController();
    try {
      const path = "/api/workbench" + (role === "owner" ? "" : "?roleId=" + encodeURIComponent(role));
      const delta = await api.fetchJson<State>(path, signal);
      if (signal.aborted || role !== viewerRef.current || bindingKey(bindingRef.current) !== binding) return;
      if (!delta.bound || bindingKey(delta.workspaceBinding) !== binding ||
          !delta.conversations?.some(c => c.id === activeConversationIdRef.current) || !delta.workSummary) {
        return load();
      }
      // Only replace the fields covered by this projection. A workbench
      // response must never overwrite timeline, binding, or viewer state.
      const conversations = modes.reconcile(delta.conversations, modeVersion);
      setState(previous => !previous || signal.aborted ? previous : {
        ...previous,
        workSummary: delta.workSummary,
        conversations,
        queue: delta.queue,
        queueAcknowledgedIds: delta.queueAcknowledgedIds,
        runs: delta.runs,
        changeSeq: delta.changeSeq,
      });
    } catch {
      if (!signal.aborted) await load();
    }
  };

  const { connected: sseConnected, catchUp, caughtUp } = useWorkspaceUpdates({
    token,
    bound: isBoundWorkspace,
    queueActive: hasActiveQueueJob,
    collaborating: hasActiveCollaboration || hasActiveDirectBuild || collabBusy,
    busy: () => openingWorkspace.current || loadInFlightRef.current,
    snapshotSeq: () => snapshotSeq.current,
    readState: () => load(),
    readWorkbench: refreshWorkbench,
  });
  const away = useAwaySummary(isBoundWorkspace && loadedViewer === viewer && !loadError ? state : null,
    viewer, catchUp, caughtUp);

  const refreshCapabilitiesAndCredentials = useCallback(async (activeToken = tokenRef.current) => {
    if (!activeToken) return;
    const read = ++capabilityRead.current;
    const [backends, credentials, desktopRes] = await Promise.all([
      api.fetchBackendCapabilities(activeToken),
      api.fetchBackendCredentials(activeToken),
      desktopMode ? getDesktopCredentialsStatus().catch(() => null) : Promise.resolve(null),
    ]);
    if (read !== capabilityRead.current || activeToken !== tokenRef.current) return;
    if (backends) {
      setBackendCapabilities(backends);
    }
    if (credentials) {
      const merged = {} as Record<ModelApiBackendId, ModelApiCredentialView>;
      for (const id of ["openai-api", "deepseek-api"] as const) {
        const srv = credentials[id];
        const desk = desktopRes?.ok ? desktopRes.credentials?.[id] : undefined;
        const source =
          srv.configured && desk?.configured
            ? "desktop-encrypted"
            : srv.source;
        merged[id] = {
          configured: srv.configured,
          source,
          maskedKey: srv.maskedKey,
          baseUrl: srv.baseUrl,
        };
      }
      setModelCredentials(merged);
    }
  }, [api, desktopMode]);

  useEffect(() => {
    if (!token || state?.bound === undefined) return;
    void refreshCapabilitiesAndCredentials(token);
  }, [token, settings, state?.bound, state?.workspaceBinding?.projectId, refreshCapabilitiesAndCredentials]);

  const retireCredentialProbe = (backend: ModelApiBackendId) => {
    ++capabilityRead.current;
    setProbeResults(previous => {
      const next = { ...previous };
      delete next[backend];
      if (backend === "deepseek-api") delete next["deepseek-harness"];
      return next;
    });
  };

  const saveCredentialAction = async (input: {
    backend: ModelApiBackendId;
    apiKey?: string;
    baseUrl?: string | null;
  }): Promise<boolean> => {
    if (!token || probeBusy || credentialsBusy) return false;
    const expected = bindingKey(bindingRef.current);
    const current = () => expected === bindingKey(bindingRef.current) && token === tokenRef.current;
    setCredentialsBusy(true);
    setCredentialsMessage("");
    try {
      const res = await api.saveBackendCredential(input);
      if (!current()) return false;
      if (!res.ok) {
        setCredentialsMessage(`保存失败：${res.error ?? `HTTP ${res.status}`}`);
        return false;
      }
      let desktopNotice = "";
      retireCredentialProbe(input.backend);
      if (desktopMode) {
        const deskRes = await saveDesktopCredential(input);
        if (!current()) return false;
        if (!deskRes.ok) {
          desktopNotice = deskRes.message
            ? `（${deskRes.message} 已仅应用到本次会话）`
            : "（无法写入桌面加密存储，已仅应用到本次会话）";
        }
      }
      if (res.backends) {
        setBackendCapabilities(res.backends);
      }
      await refreshCapabilitiesAndCredentials(token);
      if (!current()) return false;
      setCredentialsMessage(`${input.backend === "openai-api" ? "OpenAI API" : "DeepSeek API"} 凭据已保存${desktopNotice}`);
      return true;
    } catch (err) {
      if (current()) setCredentialsMessage(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setCredentialsBusy(false);
    }
  };

  const clearCredentialAction = async (backend: ModelApiBackendId): Promise<void> => {
    if (!token || probeBusy || credentialsBusy) return;
    const expected = bindingKey(bindingRef.current);
    const current = () => expected === bindingKey(bindingRef.current) && token === tokenRef.current;
    setCredentialsBusy(true);
    setCredentialsMessage("");
    try {
      if (desktopMode) {
        await clearDesktopCredential(backend).catch(() => undefined);
        if (!current()) return;
      }
      const res = await api.clearBackendCredential(backend);
      if (!current()) return;
      if (!res.ok) {
        setCredentialsMessage(`清除失败：${res.error ?? `HTTP ${res.status}`}`);
        return;
      }
      retireCredentialProbe(backend);
      if (res.backends) {
        setBackendCapabilities(res.backends);
      }
      await refreshCapabilitiesAndCredentials(token);
      if (!current()) return;
      setCredentialsMessage(`${backend === "openai-api" ? "OpenAI API" : "DeepSeek API"} 已清除`);
    } catch (err) {
      if (current()) setCredentialsMessage(`清除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCredentialsBusy(false);
    }
  };

  const probeBackendsAction = async (backend: BackendProbeTarget = "all"): Promise<void> => {
    if (!token || probeBusy || credentialsBusy) return;
    const expected = bindingKey(bindingRef.current);
    const current = () => expected === bindingKey(bindingRef.current) && token === tokenRef.current;
    setProbeBusy(true);
    setCredentialsMessage("");
    try {
      const res = await api.probeBackend(backend);
      if (!current()) return;
      if (!res.ok) {
        setCredentialsMessage(`探测失败：${res.error ?? `HTTP ${res.status}`}`);
        return;
      }
      if (res.results) {
        setProbeResults((prev) => ({ ...prev, ...res.results }));
      }
      if (res.backends) {
        ++capabilityRead.current;
        setBackendCapabilities(res.backends);
      }
    } catch (err) {
      if (current()) setCredentialsMessage(`探测失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProbeBusy(false);
    }
  };

  useEffect(() => {
    selectedRef.current = selectedRun;
    runSeq.current += 1;
    const generation = runSeq.current;
    setRunLogs("");
    if (!selectedRun || !token) return;

    let active = true;
    let inFlight = false;
    let stopped = false;
    let logOffset = 0;
    const decoder = new TextDecoder("utf-8");
    let timer: ReturnType<typeof setInterval> | null = null;

    const stopPolling = () => {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const read = async () => {
      if (!active || stopped || inFlight) return;
      inFlight = true;
      try {
        const runsRequest = api.fetchRuns(token);
        const logsRequest = api.fetchRunLogs(selectedRun, logOffset, token);
        const latest = await runsRequest;
        if (!active || generation !== runSeq.current || selectedRef.current !== selectedRun) return;
        setState((previous) => previous ? { ...previous, runs: latest } : previous);

        const data = await logsRequest;
        if (!active || generation !== runSeq.current || selectedRef.current !== selectedRun) return;

        if (data.materialsCleaned) {
          setRunLogs(data.cleanupNote ?? "原运行材料已清理");
          stopPolling();
          return;
        }

        const bytes = data.bytes_base64
          ? Uint8Array.from(atob(data.bytes_base64), (c) => c.charCodeAt(0))
          : new Uint8Array(0);
        if (bytes.length > 0) {
          const chunkText = decoder.decode(bytes, { stream: true });
          if (chunkText) {
            setRunLogs((previous) => previous + chunkText);
          }
        }
        if (typeof data.next_offset === "number" && data.next_offset >= logOffset) {
          logOffset = data.next_offset;
        } else {
          logOffset += bytes.length;
        }

        const currentRun = latest.find((r) => r.id === selectedRun);
        if (currentRun && TERMINAL_RUN_STATES.has(currentRun.state) && bytes.length === 0) {
          const tail = decoder.decode();
          if (tail) {
            setRunLogs((previous) => previous + tail);
          }
          stopPolling();
        }
      } catch (reason) {
        if (active && generation === runSeq.current) {
          setError(reason instanceof Error ? reason.message : "Run 读取失败");
        }
      } finally {
        inFlight = false;
      }
    };

    void read();
    timer = setInterval(() => {
      void read();
    }, 500);
    return () => {
      active = false;
      stopPolling();
    };
  }, [selectedRun, token]);

  const connect = async () => {
    if (!desktopMode) {
      localStorage.setItem(tokenKey, tokenInput);
    }
    tokenRef.current = tokenInput;
    setToken(tokenInput);
    viewerRef.current = viewer;
    await load(tokenInput);
  };

  const post = (path: string, payload: unknown) => {
    if (["/api/messages", "/api/tasks", "/api/rounds", "/api/candidates"].includes(path) && state?.workspaceBinding) {
      return api.postJson(path, { ...payload as object, workspaceBinding: state.workspaceBinding });
    }
    return api.postJson(path, payload);
  };

  // Once the server has rebound, keep the old project inaccessible until we can verify
  // the replacement. A retry must only read state, never initialize another directory.
  async function loadOpenedProject(target: { binding?: WorkspaceBinding; role: string; retry?: boolean }) {
    viewerRef.current = target.role;
    setViewer(target.role);
    setOpening(target);
    try {
      await load(tokenRef.current, target.role, undefined, false, target);
      openingWorkspace.current = false;
      setOpening(undefined);
    } catch (reason) {
      setOpening({ ...target, error: requestError(reason, "无法读取项目，请重试。") });
      throw reason;
    }
  }

  const changeWorkspace = async (target: {
    path: string; name?: string; expectedProjectId?: string | null; expectedWorkspaceMode?: WorkspaceBinding["workspaceMode"];
  }, role = viewerRef.current) => {
    if (openingWorkspace.current) throw new Error("正在打开项目，请稍候。");
    leaveCreation();
    openingWorkspace.current = true;
    setOpening({ role });
    readController.current?.abort();
    summaryController.current?.abort();
    let submitted = false;
    let next: { workspaceBinding: WorkspaceBinding };
    try {
      // Drain the old project's saves while the desktop process still accepts its binding.
      const binding = bindingKey(bindingRef.current);
      const saved = await flushActiveDrafts({ confirmPendingSeparately: true });
      if (!saved.ok) throw new Error("未切换项目。" + (saved.error || "请先保存或复制当前草稿。"));
      if (binding !== bindingKey(bindingRef.current)) throw new Error("当前项目已更改，请重新选择。");
      const count = pendingRef.current.length;
      if (count && !window.confirm(pendingWarning(count) + "\n仍要放弃重试并切换项目吗？")) {
        throw new Error("已保留当前项目，请返回原对话重试或移除未确认的消息。");
      }
      submitted = true;
      next = await api.postJson("/api/workspace", target);
    } catch (reason) {
      const status = (reason as { status?: number })?.status;
      if (!submitted || (status && status < 500)) {
        openingWorkspace.current = false;
        setOpening(undefined);
        if (conversationSwitching) void load();
      } else {
        // The POST response may have been lost after a successful switch.
        setOpening({ role, error: "未能确认项目是否已打开，请重新读取当前项目。" });
      }
      throw reason;
    }
    await loadOpenedProject({ binding: next.workspaceBinding, role });
  };

  const bind = async (overridePath?: string, overrideName?: string, expectedProjectId?: string | null) => {
    setBindingBusy(true);
    try {
      const targetPath = (overridePath ?? projectPath).trim();
      if (!targetPath) throw new Error("请输入项目目录");
      const derivedName = (overridePath ? overrideName : projectName)?.trim() ||
        targetPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "我的项目";
      clearErrors();
      await changeWorkspace({
        path: targetPath,
        name: derivedName,
        expectedProjectId,
      }, "owner");
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "绑定失败";
      setError(message);
      throw new Error(message);
    } finally {
      setBindingBusy(false);
    }
  };

  const pendingScopeActive = (item: PendingMessage) => item.viewer === viewerRef.current &&
    bindingKey(item.payload.workspaceBinding) === bindingKey(bindingRef.current) &&
    item.conversationId === activeConversationIdRef.current;

  const deliverPending = async (item: PendingMessage) => {
    let result: Message & Parameters<typeof dispatchNotice>[0];
    try {
      result = await api.postJson("/api/messages", item.payload);
    } catch (reason) {
      const error = requestError(reason, "未能确认消息已保存");
      setPendingMessages(list => list.map(entry => entry.tempId === item.tempId
        ? { ...entry, status: "failed", error } : entry));
      return false;
    }

    // A successful POST is final. A slow or failed refresh must neither block
    // closing nor offer another send. Keep just the public message fields while
    // waiting for the next snapshot, deduplicating an earlier SSE response.
    setPendingMessages(list => list.filter(entry => entry.tempId !== item.tempId));
    if (pendingScopeActive(item)) {
      const { id, conversationId, body, author, roleId, createdAt, attachments } = result;
      if (id && conversationId === item.conversationId && !result.audience?.length) {
        timeline.paging.acknowledgeOwn(id);
        setState(current => {
          if (!current || current.activeConversationId !== conversationId ||
              bindingKey(current.workspaceBinding) !== bindingKey(item.payload.workspaceBinding) ||
              current.messages?.some(m => m.id === id)) return current;
          const delivered = { id, conversationId, body, author, roleId, createdAt, attachments };
          return { ...current, messages: [...current.messages ?? [], delivered] };
        });
      }
      void load();
    }
    return { saved: true, notice: dispatchNotice(result) };
  };

  const send = async (message: ComposerMessage, requestId: string) => {
    if (timeline.paging.after) timeline.paging.latestPage();
    const targetConversationId =
      activeConversationIdRef.current ?? state?.activeConversationId ?? state?.conversations?.[0]?.id ?? "default";
    const tempId = makeOpId("pending");
    const createdAt = new Date().toISOString();
    const pendingItem: PendingMessage = {
      tempId,
      conversationId: targetConversationId,
      body: message.body,
      createdAt,
      status: "sending",
      attachments: message.attachments.map(({ name, mime }) => ({ name, mime })),
      viewer,
      payload: messageRequest(message, requestId, effectiveWorkMode, targetConversationId, state?.workspaceBinding),
    };
    setPendingMessages((prev) => [...prev, pendingItem]);
    return deliverPending(pendingItem);
  };

  const retryPendingMessage = (tempId: string) => {
    const target = pendingRef.current.find(item => item.tempId === tempId);
    if (!target || target.status !== "failed" || !pendingScopeActive(target)) return;
    setPendingMessages((prev) =>
      prev.map((item) => (item.tempId === tempId ? { ...item, status: "sending", error: undefined } : item)),
    );
    void deliverPending(target).then(result => {
      if (result && result.notice && pendingScopeActive(target)) setError(result.notice);
    });
  };

  const dismissPendingMessage = (tempId: string) => {
    setPendingMessages(list => list.filter(item =>
      item.tempId !== tempId || item.status !== "failed" || !pendingScopeActive(item)));
  };

  const discardDirectBuildAction = async (build: { id: string }) => {
    setBusyDirectBuildId(build.id);
    setError("");
    try {
      await post(`/api/direct-builds/${encodeURIComponent(build.id)}/discard`, {});
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "放弃改动失败");
    } finally {
      setBusyDirectBuildId((current) => (current === build.id ? null : current));
    }
  };

  const saveMember = async (path: string, payload: object) => {
    const expected = bindingKey(state?.workspaceBinding);
    const current = () => expected === bindingKey(bindingRef.current) &&
      viewer === viewerRef.current && token === tokenRef.current;
    const request = expected + path;
    if (!current()) throw new Error("项目已切换，请重新打开成员设置。");
    if (roleSaves.current.has(request)) throw new Error("正在保存，请稍候。");
    roleSaves.current.add(request);
    try {
      await post(path, payload);
      if (current()) await load();
    } finally {
      roleSaves.current.delete(request);
    }
  };
  const addRole = (name: string, kind: string, agentConfig: string, model?: string, effort?: string) =>
    saveMember("/api/roles", {
      name, kind, agentConfig,
      ...(agentConfig !== "none" ? { backend: agentConfig } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
  const updateRoleConfig = async (
    roleId: string,
    config: { backend: string; provider?: string | null; model?: string | null; effort?: string | null },
  ) => saveMember(`/api/roles/${encodeURIComponent(roleId)}/config`, config);
  const deleteRoleAction = async (roleId: string) => {
    try {
      await api.deleteRole(roleId);
      if (viewerRef.current === roleId) {
        viewerRef.current = "owner";
        setViewer("owner");
        await load(tokenRef.current, "owner");
      } else {
        await load();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除成员失败");
    }
  };
  const createTask = async (title: string, dependsOnTaskIds?: string[]) => {
    const payload = { title, requestId: crypto.randomUUID(), dependsOnTaskIds };
    await post("/api/tasks", payload);
    await load();
  };
  const fetchCandidateDiff = (candidateId: string): Promise<CandidateDiffPreviewData> =>
    api.fetchCandidateDiff(candidateId);
  const fetchRoundSummary = async (roundId: string): Promise<LoadedRoundSummary> => {
    const requestViewer = viewerRef.current;
    const { ok, status, body } = await api.fetchRoundSummaryRaw(roundId, requestViewer);
    if (!ok || !body.locator || typeof body.markdown !== "string") {
      if (viewerRef.current === requestViewer) {
        await load(token, requestViewer);
      }
      throw new Error(body.error ?? `读取摘要失败 (${status})`);
    }
    return {
      roundId: body.locator.roundId,
      version: body.locator.version,
      result: body.locator.result,
      markdown: body.markdown,
      verifiedBody: true,
    };
  };
  const createRound = async (taskId: string, title: string) => {
    await post("/api/rounds", { taskId, title, requestId: crypto.randomUUID() });
    await load();
  };
  const startRun = async (taskId: string, roundId: string, acknowledgeUnknownRunId?: string) => {
    try {
      const run = await post("/api/runs", {
        taskId, roundId, backend: "local-diagnostic", requestId: crypto.randomUUID(),
        acknowledgeUnknownRunId,
      }) as Run;
      setSelectedRun(run.id); setRunLogs(""); await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "启动失败"); }
  };
  const cancelRun = async (id: string) => {
    try { await post(`/api/runs/${id}/cancel`, {}); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "取消失败"); }
  };

  const checkCodex = async () => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const checked = await post("/api/providers/codex/check", {
        workspaceBinding: state.workspaceBinding,
      }) as CodexStatusSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`Codex 检查：${providerStatusLabel(checked.status)} (${checked.status})${checked.reason ? ` - ${checked.reason}` : ""}`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "检查 Codex 连接失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const runCollabAction = async (label: string, fn: () => Promise<void>) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCollabBusy(true);
    setCollabStatusMessage("");
    setError("");
    try {
      await fn();
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCollabStatusMessage(`${label}完成`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const msg = reason instanceof Error ? reason.message : `${label}失败`;
      setCollabStatusMessage(msg);
      await load();
      setError(msg);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCollabBusy(false);
      }
    }
  };

  const saveCollabConfig = (input: {
    implementationRoleId: string;
    reviewRoleId: string;
    discussionRoleId: string | null;
  }) =>
    runCollabAction("保存协作配置并准备成员", async () => {
      const saved = await post("/api/collaboration/config", {
        workspaceBinding: state?.workspaceBinding,
        expectedRevision: state?.collaboration?.config.revision ?? 0,
        requestId: crypto.randomUUID(),
        implementationRoleId: input.implementationRoleId,
        reviewRoleId: input.reviewRoleId,
        discussionRoleId: input.discussionRoleId,
      }) as { revision?: number };
      const prepared = await post("/api/collaboration/members/prepare", {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision: typeof saved?.revision === "number" ? saved.revision : (state?.collaboration?.config.revision ?? 0) + 1,
      }) as MemberRuntimeSnapshotSummary;
      if (prepared && prepared.projectId === state?.workspaceBinding?.projectId) {
        setMemberRuntime(prepared);
      }
    });

  const prepareMembersAction = () =>
    runCollabAction("准备项目成员讨论环境", async () => {
      const prepared = await post("/api/collaboration/members/prepare", {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision: memberRuntime?.configRevision ?? state?.collaboration?.config.revision ?? 0,
      }) as MemberRuntimeSnapshotSummary;
      if (prepared && prepared.projectId === state?.workspaceBinding?.projectId) {
        setMemberRuntime(prepared);
      }
    });

  const rebuildMemberAction = (input: {
    roleId: string;
    expectedGeneration: number;
    expectedConfigVersion: number;
  }) =>
    runCollabAction("重建成员会话", async () => {
      const res = await post(`/api/collaboration/members/${encodeURIComponent(input.roleId)}/rebuild`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedGeneration: input.expectedGeneration,
        expectedConfigVersion: input.expectedConfigVersion,
      }) as { runtime?: MemberRuntimeSnapshotSummary };
      if (res?.runtime && res.runtime.projectId === state?.workspaceBinding?.projectId) {
        setMemberRuntime(res.runtime);
      }
    });

  const createDiscussionAction = (input: {
    taskId: string;
    roundId: string;
    candidateId: string;
    participantRoleIds: string[];
    maxTurns: number;
    body: string;
  }) =>
    runCollabAction("创建只读讨论", async () => {
      const msg = await post("/api/messages", {
        roleId: null,
        author: "user",
        body: input.body,
        mentions: input.participantRoleIds,
        requestId: crypto.randomUUID(),
        ...(activeConversationIdRef.current ? { conversationId: activeConversationIdRef.current } : {}),
      }) as { id: string };
      await post("/api/collaboration/discussions", {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        messageId: msg.id,
        taskId: input.taskId,
        roundId: input.roundId,
        candidateId: input.candidateId,
        participantRoleIds: input.participantRoleIds,
        visibility: [],
        maxTurns: input.maxTurns,
      });
    });

  const startDiscussionAction = (disc: DiscussionSummary) =>
    runCollabAction("启动协作", async () => {
      await post(`/api/collaboration/discussions/${encodeURIComponent(disc.id)}/start`, {
        workspaceBinding: state?.workspaceBinding,
        expectedRevision: disc.revision,
        requestId: crypto.randomUUID(),
      });
    });

  const resumeDiscussionAction = (disc: DiscussionSummary, rebuildSession: boolean) =>
    runCollabAction("继续协作", async () => {
      await post(`/api/collaboration/discussions/${encodeURIComponent(disc.id)}/resume`, {
        workspaceBinding: state?.workspaceBinding,
        expectedRevision: disc.revision,
        requestId: crypto.randomUUID(),
        rebuildSession,
      });
    });

  const cancelDiscussionAction = (disc: DiscussionSummary) =>
    runCollabAction("取消协作", async () => {
      await post(`/api/collaboration/discussions/${encodeURIComponent(disc.id)}/cancel`, {
        workspaceBinding: state?.workspaceBinding,
        expectedRevision: disc.revision,
        requestId: crypto.randomUUID(),
      });
    });

  const saveChatPlan = async (draft: ChatPlanDraft) => {
    if (!state?.workspace || !state.workspaceBinding || viewer !== "owner" || isRestoredReadOnly || !planEdit) {
      throw new Error("请在项目拥有者视角中创建方案");
    }
    if (draft.reviewNow && planPrivacy) throw new Error(planPrivacy);
    const source = revision?.reviewSource;
    if (source?.recoveryToken && !planEdit.progress?.unconfirmed) {
      // Avoid creating an abandoned round if the file changed while editing.
      // An uncertain save must instead replay its original request unchanged.
      const current = await api.fetchJson<ReviewSnapshot>("/api/reviews/" + source.kind + "/" +
        encodeURIComponent(source.id) + "?viewerRoleId=owner");
      if (current.id !== source.id || current.kind !== source.kind || current.digest !== source.digest ||
          current.targetRoot !== state.workspaceBinding.root || current.recovery?.token !== source.recoveryToken ||
          current.supersededByPlanId || current.closed) {
        throw new Error("项目已有更新，请刷新审查后再重做。");
      }
    }
    const saved = await persistChatPlan(planEdit, draft, {
      binding: state.workspaceBinding, messageId: draftMessage?.id, revision, post,
      fetchState: () => api.fetchState("owner", token),
      assertActive: () => {
        if (currentPlanEdit.current !== planEdit || planEdit.scope !== bindingKey(bindingRef.current) || viewerRef.current !== "owner" ||
            (planEdit.openedFrom ?? planEdit.conversation) !== activeConversationIdRef.current || token !== tokenRef.current) {
          throw new Error("对话或项目已切换，请回到原对话重新打开方案。");
        }
      },
    });
    if (review?.sequence && revision) {
      // Saving a revision finishes this item's decision. Stay here so the
      // reviewer can verify the result before choosing another task.
      setReview(current => current === review && current.sequence
        ? { ...current, sequence: { ...current.sequence, revisionKey: saved.planId } } : current);
    } else if (review) {
      const origin = draftMessage?.conversationId ?? state.workSummary?.find(w=>w.kind===review.kind && w.id===review.id)?.conversations[0];
      if (origin && origin!==currentConversationId) selectConversationAction(origin);
      setReview(null);
      setBoard(null);
    }
    if (!review?.sequence || !revision) setAnchor({kind:"plan",id:saved.planId});
    if (draft.reviewNow && saved.state === "draft" && viewerRef.current === "owner" &&
        bindingKey(bindingRef.current) === bindingKey(state.workspaceBinding)) {
      await reviewPlanAction(saved, true);
    } else {
      await load();
    }
  };

  const createPlanAction = (input: {
    taskId: string;
    roundId: string;
    candidateId: string;
    title: string;
    body: string;
    paths: string[];
    acceptance: string[];
  }) =>
    runCollabAction("创建方案草案", async () => {
      const cand = state?.candidates?.find((c) => c.candidateId === input.candidateId);
      const inputHashes = cand?.inputHashes ?? [];
      await post("/api/collaboration/plans", {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        taskId: input.taskId,
        roundId: input.roundId,
        candidateId: input.candidateId,
        title: input.title,
        body: input.body,
        paths: input.paths.map((p) => ({ path: p, operation: "modify" as const })),
        inputs: inputHashes,
        acceptance: input.acceptance.map((a, idx) => ({ id: `A${idx + 1}`, assertion: a })),
        visibility: [],
      });
    });

  const reviewPlanAction = (plan: PlanSummary, justSaved = false) =>
    runCollabAction("提交独立审核", async () => {
      try {
        const issue = planAccessIssue(plan.visibility, planReadiness);
        if (issue) throw new Error(issue);
        if (!planReadiness.ready) throw new Error(planReadiness.error || "请先核对实施人和审核人的配置。");
        await post(`/api/collaboration/plans/${encodeURIComponent(plan.planId)}/review`, {
          workspaceBinding: state?.workspaceBinding,
          requestId: crypto.randomUUID(),
          version: plan.version,
          fingerprint: plan.fingerprint,
          maxTurns: 1,
        });
      } catch (reason) {
        if (!justSaved) throw reason;
        throw new Error("方案已保存，请在方案卡核对送审状态。" + (reason instanceof Error ? reason.message : ""));
      }
    });

  const decidePlanAction = (plan: PlanSummary, decision: "approve" | "reject", reason?: string) =>
    runCollabAction(decision === "approve" ? "批准并推进方案" : "驳回方案", async () => {
      await post(`/api/collaboration/plans/${encodeURIComponent(plan.planId)}/decision`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        version: plan.version,
        fingerprint: plan.fingerprint,
        expectedRevision: plan.revision,
        decision,
        ...(reason && reason.trim() ? { reason: reason.trim() } : {}),
        viewerRoleId: viewerRef.current,
      });
      if (decision === "approve") await beginApprovedPlan(plan);
    });

  const createKnowledgeAction = (text: string) =>
    runCollabAction("记录经验草稿", async () => {
      const firstMsg = state?.messages?.[0];
      if (!firstMsg) throw new Error("请先发送至少一条消息后再引用为经验来源");
      await post("/api/collaboration/knowledge", {
        workspaceBinding: state?.workspaceBinding,
        text,
        sourceRefs: [{ kind: "message", id: firstMsg.id, version: 1 }],
        visibility: [],
        requestId: crypto.randomUUID(),
      });
    });

  const confirmKnowledgeAction = (item: KnowledgeSummary) =>
    runCollabAction("确认经验生效", async () => {
      await post(`/api/collaboration/knowledge/${encodeURIComponent(item.id)}/confirm`, {
        workspaceBinding: state?.workspaceBinding,
        expectedVersion: item.version,
        requestId: crypto.randomUUID(),
      });
    });

  const invalidateKnowledgeAction = (item: KnowledgeSummary, reason: string) =>
    runCollabAction("作废经验", async () => {
      await post(`/api/collaboration/knowledge/${encodeURIComponent(item.id)}/invalidate`, {
        workspaceBinding: state?.workspaceBinding,
        expectedVersion: item.version,
        requestId: crypto.randomUUID(),
        reason,
      });
    });

  const executeFrozenRound = async (round: DevelopmentRoundSummary) => {
    if (viewerRef.current !== "owner" || bindingKey(bindingRef.current) !== bindingKey(state?.workspaceBinding)) return;
    await post(`/api/development/rounds/${encodeURIComponent(round.id)}/execute`, {
      workspaceBinding: state?.workspaceBinding,
      expectedRevision: round.revision,
      manifestHash: round.manifestHash,
      confirmed: true,
      viewerRoleId: "owner",
    });
  };

  const beginApprovedPlan = async (plan: PlanSummary) => {
    if (viewerRef.current !== "owner" || bindingKey(bindingRef.current) !== bindingKey(state?.workspaceBinding)) return;
    const frozen = await post("/api/development/rounds", {
      workspaceBinding: state?.workspaceBinding,
      requestId: `atelier-freeze-${plan.planId}-${plan.version}`,
      planId: plan.planId,
      version: plan.version,
      fingerprint: plan.fingerprint,
      viewerRoleId: "owner",
    }) as DevelopmentRoundSummary;
    if (frozen.state === "frozen") await executeFrozenRound(frozen);
  };

  const freezeAndDispatchPlanAction = (plan: PlanSummary) =>
    runCollabAction("实施与独立验收", () => beginApprovedPlan(plan));

  const dispatchDevelopmentRoundAction = (round: DevelopmentRoundSummary) =>
    runCollabAction("实施与独立验收", () => executeFrozenRound(round));

  const verifyDevelopmentRoundAction = (round: DevelopmentRoundSummary) =>
    runCollabAction("执行独立验收", async () => {
      let expectedRevision = round.revision;
      if (round.state === "dispatched") {
        const submitted = await post(`/api/development/rounds/${encodeURIComponent(round.id)}/submit`, {
          workspaceBinding: state?.workspaceBinding,
          requestId: crypto.randomUUID(),
          expectedRevision: round.revision,
          manifestHash: round.manifestHash,
          viewerRoleId: viewerRef.current,
        }) as DevelopmentRoundSummary;
        expectedRevision = submitted.revision;
      }
      await post(`/api/development/rounds/${encodeURIComponent(round.id)}/verify`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision,
        manifestHash: round.manifestHash,
        viewerRoleId: viewerRef.current,
      });
    });

  const retryDevelopmentRoundAction = (round: DevelopmentRoundSummary) =>
    runCollabAction("开启修正轮", async () => {
      const retry = await post(`/api/development/rounds/${encodeURIComponent(round.id)}/retry`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: `atelier-retry-${round.id}`,
        expectedRevision: round.revision,
        manifestHash: round.manifestHash,
        viewerRoleId: viewerRef.current,
      }) as DevelopmentRoundSummary;
      if (retry.state === "frozen") await executeFrozenRound(retry);
    });

  const rollbackAdoption = (kind: "round" | "direct", id: string, paths: string[]) =>
    runCollabAction("回退采纳", async () => {
      const resource = kind === "round" ? "rounds" : "direct-builds";
      await post(`/api/development/${resource}/${encodeURIComponent(id)}/rollback`, {
        workspaceBinding: state?.workspaceBinding, viewerRoleId: viewerRef.current, confirmed: true, paths,
      });
    });

  const closeDevelopmentRoundAction = (round: DevelopmentRoundSummary) =>
    runCollabAction("收尾关轮", async () => {
      await post(`/api/development/rounds/${encodeURIComponent(round.id)}/close`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision: round.revision,
        manifestHash: round.manifestHash,
        confirmed: true,
        viewerRoleId: viewerRef.current,
      });
    });

  const recoverDevelopmentRoundClosureAction = (round: DevelopmentRoundSummary) =>
    runCollabAction("恢复收尾", async () => {
      const opId = round.closure?.operationId;
      if (!opId) throw new Error("当前轮次没有可恢复的收尾操作");
      await post(`/api/development/rounds/${encodeURIComponent(round.id)}/close/recover`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: opId,
        expectedRevision: round.revision,
        manifestHash: round.manifestHash,
        confirmed: true,
        viewerRoleId: viewerRef.current,
      });
    });

  const submitCodexTask = async (input: {
    taskId: string;
    roundId: string;
    roleId: string;
    candidateId: string;
    sessionId: string | null;
    model: string;
    prompt: string;
  }) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const agentReq = await post("/api/agent-requests", {
        workspaceBinding: state.workspaceBinding,
        requestId: crypto.randomUUID(),
        taskId: input.taskId,
        roundId: input.roundId,
        roleId: input.roleId,
        candidateId: input.candidateId,
        sessionId: input.sessionId,
        model: input.model,
        prompt: input.prompt,
      }) as AgentRequestSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const job = await post("/api/queue", {
        workspaceBinding: state.workspaceBinding,
        taskId: input.taskId,
        roundId: input.roundId,
        backend: "codex-app-server",
        backendVersion: state.codexStatus?.backendVersion ?? "0.169.0-alpha.11.1-adapter.1",
        requestId: crypto.randomUUID(),
        agentRequestId: agentReq.id,
      }) as QueueJob;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`Codex 任务已入队：#${job.sequence} (${job.state})`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "提交 Codex 任务失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const decideApproval = async (
    approval: AgentApprovalSummary,
    decision: "accept" | "decline" | "cancel",
  ) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const updated = await post(`/api/agent-approvals/${encodeURIComponent(approval.id)}/decision`, {
        workspaceBinding: state.workspaceBinding,
        requestId: crypto.randomUUID(),
        threadId: approval.threadId,
        turnId: approval.turnId,
        attempt: approval.attempt,
        decision,
      }) as AgentApprovalSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`审批已提交：${updated.decision ?? decision} (${updated.state})`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "提交审批失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const closeAgentSession = async (sessionId: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setCodexBusy(true);
    setCodexStatusMessage("");
    try {
      const closed = await post(`/api/agent-sessions/${encodeURIComponent(sessionId)}/close`, {
        workspaceBinding: state.workspaceBinding,
      }) as AgentSessionSummary;
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setCodexStatusMessage(`会话已关闭：${closed.id.slice(0, 8)} (${closed.status})`);
      await load();
    } catch (reason) {
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "关闭会话失败";
      setCodexStatusMessage(message);
      setError(message);
    } finally {
      if (bindingKey(bindingRef.current) === expectedKey) {
        setCodexBusy(false);
      }
    }
  };

  const enqueueJob = async (taskId: string, roundId: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post("/api/queue", {
        workspaceBinding: state.workspaceBinding,
        taskId,
        roundId,
        backend: "local-diagnostic",
        backendVersion: "1",
        requestId: crypto.randomUUID(),
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`已加入队列：#${job.sequence} (${job.state})`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "加入队列失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const startNextQueue = async (expectedJobId?: string) => {
    if (!state?.workspaceBinding) return;
    if (expectedJobId && (viewerRef.current !== "owner" || bindingKey(bindingRef.current) !== bindingKey(state.workspaceBinding) ||
        manualQueueBlocker(state, viewer)?.id !== expectedJobId)) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const started = await post("/api/queue/start", {
        workspaceBinding: state.workspaceBinding,
        expectedJobId,
      }) as QueueJob | null;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      if (started?.runId) {
        setSelectedRun(started.runId);
        setRunLogs("");
      }
      setQueueStatus(started ? `已启动队列项 #${started.sequence}` : "队列为空");
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = expectedJobId ? "未能启动这项任务，请核对最新的执行队列。" :
        reason instanceof Error ? reason.message : "启动队列失败";
      setQueueStatus(message);
      setError(message);
      if (expectedJobId) await load();
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const cancelQueueJob = async (id: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post(`/api/queue/${encodeURIComponent(id)}/cancel`, {
        workspaceBinding: state.workspaceBinding,
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`队列项 #${job.sequence} 已更新为 ${job.state}`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "取消队列失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const recoverQueueJob = async (id: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post(`/api/queue/${encodeURIComponent(id)}/recover`, {
        workspaceBinding: state.workspaceBinding,
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`恢复结果：#${job.sequence} -> ${job.state}`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "恢复队列失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const acknowledgeQueueJob = async (id: string) => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const job = await post(`/api/queue/${encodeURIComponent(id)}/acknowledge`, {
        workspaceBinding: state.workspaceBinding,
        requestId: crypto.randomUUID(),
        allowNewExecution: true,
      }) as QueueJob;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      setQueueStatus(`已确认未知结果：#${job.sequence}`);
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "确认未知结果失败";
      setQueueStatus(message);
      setError(message);
    } finally {
      if (queueSeq.current === generation && bindingKey(bindingRef.current) === expectedKey) {
        setQueueBusy(false);
      }
    }
  };

  const createBackupAction = async (forceNew = false, destinationOverride?: string) => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const shouldRotate =
      forceNew ||
      !locator.backupOperationId ||
      (Boolean(locator.completedBackupOperationId) && locator.completedBackupOperationId === locator.backupOperationId);
    const opId = shouldRotate ? makeOpId("bk") : locator.backupOperationId;
    const rawRoot = (state.workspaceBinding.root ?? locator.originalRoot ?? "").trim().replace(/[\\/]+$/, "");
    const resolvedDestination =
      (destinationOverride ?? locator.backupDestination).trim() || (rawRoot ? `${rawRoot}-backups` : "");
    if (
      opId !== locator.backupOperationId ||
      locator.completedBackupOperationId ||
      (resolvedDestination && resolvedDestination !== locator.backupDestination.trim())
    ) {
      updateLocator({
        backupOperationId: opId,
        completedBackupOperationId: "",
        ...(resolvedDestination ? { backupDestination: resolvedDestination } : {}),
      });
    }
    const includeProjectPaths = locator.backupIncludePaths
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/backups/create", {
        workspaceBinding: state.workspaceBinding,
        projectId: state.workspace.projectId,
        operationId: opId,
        destinationRoot: resolvedDestination,
        includeProjectPaths,
      }) as { backupPath: string; manifestHash: string; backupId: string; counts: { logicalFiles: number; uniqueBlobs: number } };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({
        backupOperationId: opId,
        completedBackupOperationId: opId,
        backupRecoveryRequired: false,
        backupPath: res.backupPath,
        backupManifestHash: res.manifestHash,
      });
      setBackupStatus(`备份完成：${res.backupId}（文件 ${res.counts.logicalFiles}，对象 ${res.counts.uniqueBlobs}）`);
    } catch (reason) {
      const err = reason as Error & { code?: string };
      if (err.code === "RECOVERY_REQUIRED") {
        updateLocator({ backupRecoveryRequired: true });
        setBackupStatus("检测到未完成备份，请点击“继续备份”完成恢复。");
      }
      setError(err.message ?? "创建备份失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const verifyBackupAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/backups/verify", {
        workspaceBinding: state.workspaceBinding,
        backupPath: locator.backupPath.trim(),
        expectedProjectId: state.workspace.projectId,
        expectedManifestHash: locator.backupManifestHash.trim(),
      }) as { backupId: string; manifestHash: string; counts: { logicalFiles: number; uniqueBlobs: number } };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      setBackupStatus(`校验通过：${res.backupId}（文件 ${res.counts.logicalFiles}，对象 ${res.counts.uniqueBlobs}）`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "校验备份失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const recoverBackupAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const opId = locator.backupOperationId;
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/backups/recover", {
        workspaceBinding: state.workspaceBinding,
        projectId: state.workspace.projectId,
        operationId: opId,
        destinationRoot: locator.backupDestination.trim(),
      }) as { backupPath: string; manifestHash: string; backupId: string; counts: { logicalFiles: number; uniqueBlobs: number } };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({
        backupOperationId: opId,
        completedBackupOperationId: opId,
        backupRecoveryRequired: false,
        backupPath: res.backupPath,
        backupManifestHash: res.manifestHash,
      });
      setBackupStatus(`已继续并完成备份：${res.backupId}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "继续备份失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const createRestoreAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/restores/create", {
        workspaceBinding: state.workspaceBinding,
        operationId: locator.restoreOperationId.trim(),
        backupPath: locator.backupPath.trim(),
        expectedProjectId: state.workspace.projectId,
        expectedManifestHash: locator.backupManifestHash.trim(),
        targetRoot: locator.restoreTarget.trim(),
      }) as { restoreId: string; targetRoot: string };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({ lastRestoredTarget: res.targetRoot, restoreRecoveryRequired: false });
      setRestoreStatus(`恢复完成（只读副本）：${res.targetRoot}`);
    } catch (reason) {
      const err = reason as Error & { code?: string };
      if (err.code === "RECOVERY_REQUIRED") {
        updateLocator({ restoreRecoveryRequired: true });
        setRestoreStatus("检测到未完成恢复，请点击“继续恢复”。");
      }
      setError(err.message ?? "恢复到新目录失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const recoverRestoreAction = async () => {
    if (!state?.workspace || !state.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    setBackupBusy(true);
    setError("");
    try {
      const res = await post("/api/restores/recover", {
        workspaceBinding: state.workspaceBinding,
        operationId: locator.restoreOperationId.trim(),
        backupPath: locator.backupPath.trim(),
        expectedProjectId: state.workspace.projectId,
        expectedManifestHash: locator.backupManifestHash.trim(),
        targetRoot: locator.restoreTarget.trim(),
      }) as { restoreId: string; targetRoot: string };
      if (bindingKey(bindingRef.current) !== expectedKey) return;
      updateLocator({ lastRestoredTarget: res.targetRoot, restoreRecoveryRequired: false });
      setRestoreStatus(`已继续并完成恢复（只读副本）：${res.targetRoot}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "继续恢复失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const openRestoredAction = async () => {
    const target = (locator.lastRestoredTarget || locator.restoreTarget).trim();
    if (!target) return;
    setBackupBusy(true);
    setError("");
    spaceSeq.current += 1;
    try {
      await changeWorkspace({
        path: target, expectedProjectId: state?.workspaceBinding?.projectId ?? null, expectedWorkspaceMode: "restored-read-only",
      });
      setSettingsTab("storage");
      setSelectedRun("");
      setRunLogs("");
      setRestoreStatus(`已打开恢复副本：${target}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "打开恢复副本失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const returnOriginalAction = async () => {
    const original = (state?.restoreInfo?.sourceRoot || locator.originalRoot).trim();
    if (!original) return;
    setBackupBusy(true);
    setError("");
    spaceSeq.current += 1;
    try {
      await changeWorkspace({
        path: original, expectedProjectId: state?.workspaceBinding?.projectId ?? null, expectedWorkspaceMode: "read-write",
      });
      setSettingsTab("storage");
      setSelectedRun("");
      setRunLogs("");
      setRestoreStatus(`已返回原工作区：${original}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "返回原工作区失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const changeViewer = (value: string) => {
    if (viewerRef.current === value) return;
    setAssistant(null);
    resetNavigation();
    setLoadError("");
    setContextDeliveries({ available: true, items: [] });
    setMemberRuntime(null);
    viewerRef.current = value;
    setViewer(value);
    void load(token, value);
  };

  const refreshSpace = useCallback(async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!token || !activeBinding) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    try {
      const { ok, payload } = await api.fetchSpaceManage();
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      if (payload.workspaceBinding && bindingKey(payload.workspaceBinding) !== expectedKey) return;
      if (!ok) {
        setSpaceStatus(payload.error ?? "空间统计加载失败");
        return;
      }
      setSpaceSnapshot(payload);
      setSpaceSelectedIds((previous) =>
        previous.filter((id) => payload.entries.some((e) => e.resourceId === id && e.presence !== "cleaned")),
      );
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "空间统计加载失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  }, [api, token, state?.workspaceBinding]);

  const toggleSpaceResource = (resourceId: string) => {
    setSpaceSelectedIds((previous) =>
      previous.includes(resourceId)
        ? previous.filter((item) => item !== resourceId)
        : [...previous, resourceId],
    );
  };

  const releaseConsumerAction = async (
    resourceId: string,
    consumerId: string,
    expectedLifecycleVersion: number,
  ) => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!state?.workspace || !activeBinding) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      await post("/api/storage/release", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        operationId: makeOpId("rel"),
        resourceId,
        consumerId,
        expectedLifecycleVersion,
      });
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpacePlan(null);
      setSpaceStatus(`已释放引用：${consumerId}`);
      await refreshSpace();
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      const err = reason as Error;
      setSpaceStatus(err.message ?? "释放引用失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const planSpaceCleanupAction = async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!state?.workspace || !activeBinding || spaceSelectedIds.length === 0) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      const plan = await post("/api/storage/plan", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        operationId: makeOpId("plan"),
        resourceIds: spaceSelectedIds,
      }) as SpacePlan;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpacePlan(plan);
      setSpaceResult(null);
      setSpaceStatus(
        plan.status === "ready"
          ? `已生成清理计划：${plan.targets.length} 项就绪`
          : `清理计划被阻塞：${plan.blocked.map((b) => b.reasons.join("/")).join("；")}`,
      );
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "生成清理计划失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const executeSpaceCleanupAction = async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!state?.workspace || !activeBinding || !spacePlan) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    const execReq = {
      operationId: spacePlan.operationId,
      planId: spacePlan.planId,
      expectedPlanHash: spacePlan.planHash,
    };
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      const res = await post("/api/storage/execute", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        ...execReq,
        confirmed: true,
      }) as SpaceExecutionResult;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceResult(res);
      if (res.status === "cleaned") {
        setSelectedRecoveryOpId("");
        setSpacePlan(null);
        setSpaceSelectedIds([]);
        setSpaceStatus(`清理完成：已清理 ${res.cleanedResourceIds.length} 项`);
      } else {
        setSelectedRecoveryOpId(res.operationId);
        setSpaceStatus(`部分或受阻清理：请处理阻塞项后点击“继续清理”`);
      }
      await refreshSpace();
      await load();
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "确认清理失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const spaceOperationsSource = spaceSnapshot?.operations ?? state?.spaceOperations;
  const spaceRecovery = resolveSpaceRecoveryState(
    spaceOperationsSource,
    state?.workspace?.projectId,
    selectedRecoveryOpId,
  );

  const recoverSpaceCleanupAction = async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    const activeLocator = spaceRecovery.activeLocator;
    if (!state?.workspace || !activeBinding || !activeLocator || spaceRecovery.malformedError) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      const res = await post("/api/storage/recover", {
        workspaceBinding: activeBinding,
        projectId: activeLocator.projectId,
        operationId: activeLocator.operationId,
        planId: activeLocator.planId,
        expectedPlanHash: activeLocator.expectedPlanHash,
        confirmed: true,
      }) as SpaceExecutionResult;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceResult(res);
      if (res.status === "cleaned") {
        setSelectedRecoveryOpId("");
        setSpacePlan(null);
        setSpaceSelectedIds([]);
        setSpaceStatus(`继续清理完成：已清理 ${res.cleanedResourceIds.length} 项`);
      } else {
        setSelectedRecoveryOpId(res.operationId);
        setSpaceStatus(cleanupResult(res, 0));
      }
      await refreshSpace();
      await load();
    } catch (reason) {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus(reason instanceof Error ? reason.message : "继续清理失败");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const oneClickSpaceCleanupAction = async () => {
    const activeBinding = bindingRef.current ?? state?.workspaceBinding;
    if (!state?.workspace || !activeBinding || !spaceSnapshot || spaceBusy || isRestoredReadOnly) return;
    const expectedKey = bindingKey(activeBinding);
    const displayed = new Set(spaceCandidates(spaceSnapshot).map(entry => entry.resourceId));
    if (!displayed.size) return;
    const seq = ++spaceSeq.current;
    const current = () => spaceSeq.current === seq && bindingKey(bindingRef.current) === expectedKey;
    const readSnapshot = async () => {
      const { ok, payload } = await api.fetchSpaceManage();
      if (!current()) return;
      if (!ok || !payload.workspaceBinding || bindingKey(payload.workspaceBinding) !== expectedKey ||
          payload.projectId !== activeBinding.projectId) throw new Error("无法确认项目空间状态");
      setSpaceSnapshot(payload);
      return payload;
    };
    setSpaceBusy(true);
    setSpaceStatus("");
    let resultMessage = "";
    try {
      const snapshot = await readSnapshot();
      if (!snapshot || !current()) return;
      // One plan accepts at most 100 resources. Never silently include new entries.
      const candidates = spaceCandidates(snapshot).filter(entry => displayed.has(entry.resourceId)).slice(0, 100);
      if (!candidates.length) {
        setSpaceStatus("缓存状态已变化，本次未清理。");
        return;
      }

      const candidateIds: string[] = [];
      for (const entry of candidates) {
        if (!current()) return;
        const activeConsumers = entry.consumers.filter((c) => c.state === "active");
        let ready = true;
        for (const consumer of activeConsumers) {
          const version = snapshot.roundVersions?.[consumer.roundId];
          if (!version) { ready = false; break; }
          try {
            await post("/api/storage/release", {
              workspaceBinding: activeBinding,
              projectId: state.workspace.projectId,
              operationId: makeOpId("rel"),
              resourceId: entry.resourceId,
              consumerId: consumer.consumerId,
              expectedLifecycleVersion: version,
            });
            if (!current()) return;
          } catch {
            ready = false;
            break;
          }
        }
        if (ready) candidateIds.push(entry.resourceId);
      }
      if (!current()) return;
      if (candidateIds.length === 0) {
        setSpaceStatus("缓存仍被占用或暂时无法清理，请稍后重试。");
        await readSnapshot();
        return;
      }

      let plan = await post("/api/storage/plan", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        operationId: makeOpId("plan"),
        resourceIds: candidateIds,
      }) as SpacePlan;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;

      if (plan.status !== "ready" && plan.targets.length > 0) {
        plan = await post("/api/storage/plan", {
          workspaceBinding: activeBinding,
          projectId: state.workspace.projectId,
          operationId: makeOpId("plan"),
          resourceIds: plan.targets.map((target) => target.resourceId),
        }) as SpacePlan;
        if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      }

      if (plan.status !== "ready" || plan.targets.length === 0) {
        setSpaceStatus("当前暂无可安全清理的缓存");
        await readSnapshot();
        return;
      }

      const res = await post("/api/storage/execute", {
        workspaceBinding: activeBinding,
        projectId: state.workspace.projectId,
        operationId: plan.operationId,
        planId: plan.planId,
        expectedPlanHash: plan.planHash,
        confirmed: true,
      }) as SpaceExecutionResult;
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;

      setSpaceResult(res);
      setSpacePlan(null);
      setSpaceSelectedIds([]);
      setSelectedRecoveryOpId(res.status === "cleaned" ? "" : res.operationId);
      resultMessage = cleanupResult(res, candidates.length);
      const after = await readSnapshot();
      if (!current() || !after) return;
      const more = spaceCandidates(after).length;
      setSpaceStatus(res.status === "cleaned" && more
        ? `${cleanupResult(res, 0)}，还有 ${more} 项可继续清理。`
        : resultMessage);
      await load();
    } catch {
      if (!current()) return;
      setSpaceSnapshot(null);
      setSpaceStatus(resultMessage ? `${resultMessage}，请刷新空间统计。` : "未能确认清理结果，请刷新空间统计。");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const openSettingsFrom = useCallback(
    (opener: HTMLElement | null, target?: { taskId: string; roundId?: string; tab?: SettingsTabId; connection?: ModelApiBackendId | "codex-cli" }) => {
      settingsOpenerRef.current = opener ?? settingsBtnRef.current;
      setShowAssignments(opener?.dataset.settingsSection === "assignments");
      setConnectionTarget(target?.connection ?? (opener?.dataset.settingsSection === "connections" ? "deepseek-api" : undefined));
      if (target?.taskId) {
        setSelectedTaskId(target.taskId);
        setSelectedRoundId(target.roundId ?? "");
        setSettingsTab("tasks");
      } else if (target?.tab) {
        setSettingsTab(target.tab);
      }
      setSettings(true);
    },
    [],
  );

  useLayoutEffect(() => {
    if (prevSettingsRef.current && !settings) {
      const active = document.activeElement;
      if (!active || active === document.body || !document.contains(active)) {
        const opener = settingsOpenerRef.current && document.contains(settingsOpenerRef.current)
          ? settingsOpenerRef.current
          : settingsBtnRef.current;
        opener?.focus();
      }
    }
    prevSettingsRef.current = settings;
  }, [settings]);

  const closeSettings = useCallback(() => {
    setSettings(false);
    setSettingsTab(tab => tab === "blocker" ? "members" : tab);
  }, []);

  const transition = opening && <ProjectTransition status="正在打开项目…" error={opening.error} retry={() => {
    if (retryingProject.current || !opening.error) return;
    retryingProject.current = true;
    setError("");
    void loadOpenedProject({ binding: opening.binding, role: opening.role, retry: true })
      .catch(() => {}).finally(() => { retryingProject.current = false; });
  }} />;
  if (opening && (opening.error || opening.retry || !state || loadedViewer !== viewer)) {
    shortcutHandlersRef.current = null;
    return transition;
  }
  if (desktopBootstrapping) return <ProjectTransition status="正在连接本地服务…" />;
  if (!token) {
    return (
      <main className="login">
        <div className="login-brand">
          <AtelierLogo size={28} />
          <h1>Atelier</h1>
        </div>
        <p>首次使用：输入本机会话令牌。令牌只保存在浏览器本地，不写入 URL、日志或数据库。</p>
        {error && <p role="alert" className="error">{error}</p>}
        <form
          className="login-form"
          onSubmit={(event) => {
            event.preventDefault();
            void connect();
          }}
        >
          <input aria-label="session-token" placeholder="输入本机会话令牌" value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} />
          <p className="login-hint">可在启动本地服务的终端输出中获取令牌，按 Enter 即可连接。</p>
          <button type="submit">连接</button>
        </form>
      </main>
    );
  }
  if (!state) {
    return (
      <main className="login">
        <div className="login-brand">
          <AtelierLogo size={28} />
          <h1>Atelier</h1>
        </div>
        {error && <p role="alert" className="error">{error}</p>}
        <p>令牌可能无效，可直接更正后重试。</p>
        <form
          className="login-form"
          onSubmit={(event) => {
            event.preventDefault();
            void connect();
          }}
        >
          <input aria-label="session-token" placeholder="输入本机会话令牌" value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} />
          <p className="login-hint">输入有效会话令牌后按 Enter 重新连接。</p>
          <button type="submit">使用新令牌连接</button>
        </form>
      </main>
    );
  }
  const isBound = Boolean(state.bound);
  if (loadedViewer !== viewer) {
    shortcutHandlersRef.current = null;
    return <main className="login">
      <p role="status">{loadError || "正在切换视角…"}</p>
      {loadError && <button type="button" onClick={() => void load()}>重新加载</button>}
      {viewer !== "owner" && <button type="button" onClick={() => changeViewer("owner")}>返回我的视角</button>}
    </main>;
  }
  const validRecentProjects = recentProjects.filter(
    (item) => Boolean(item && typeof item.path === "string" && item.path.trim()),
  );
  const removeRecent = window.desktopAPI?.recent?.remove ? async (item: RecentProjectItem) => {
    try {
      const result = await window.desktopAPI!.recent.remove!({ path: item.path, projectId: item.projectId ?? null });
      const latest = await listDesktopRecentProjects();
      setRecentProjects(latest.items);
      if (!result.ok) throw new Error(result.message || "未能移除最近记录。");
      setError("");
    } catch (reason) {
      setError(requestError(reason, "未能移除最近记录。"));
    }
  } : undefined;
  const isRestoredReadOnly = isBound && state.workspaceMode === "restored-read-only";
  const queueBlocker = loadedViewer === viewer && !bindingBusy && !loadError ? manualQueueBlocker(state, viewer) : undefined;
  const handleOpenProjectFolder = () => {
    if (desktopMode) {
      void pickNativeDirectory("project").then((picked) => {
        if (picked.ok && !picked.cancelled && picked.path) {
          setProjectPath(picked.path);
          void bind(picked.path).catch(() => undefined);
        } else if (!picked.ok && picked.message) {
          setError(picked.message);
        }
      });
      return;
    }
    window.setTimeout(() => {
      projectPathInputRef.current?.focus();
    }, 0);
  };
  const conversations: ConversationItem[] = state.conversations ?? [];
  const currentConversationId =
    activeConversationId ?? state.activeConversationId ?? conversations[0]?.id ?? null;
  const readAttachment = async (attachment: Attachment, signal: AbortSignal, maxBytes?: number) => {
    const current = () => !signal.aborted && viewer === viewerRef.current &&
      bindingKey(state.workspaceBinding) === bindingKey(bindingRef.current) &&
      currentConversationId === activeConversationIdRef.current;
    if (!current()) throw new DOMException("", "AbortError");
    const blob = await api.fetchAttachmentBlob(attachment.sha256, viewer, signal, maxBytes);
    if (!current()) throw new DOMException("", "AbortError");
    if (!blob) throw new Error("附件已丢失或损坏");
    return blob;
  };
  const currentConversation: ConversationItem | null =
    conversations.find((c) => c.id === currentConversationId) ?? conversations[0] ?? null;
  const activeMessageCount = state.messagePage && currentConversation
    ? currentConversation.messageCount : state.messages?.length ?? 0;
  const syncedConversations: ConversationItem[] = state.messagePage ? conversations : conversations.map((c) =>
    c.id === currentConversationId ? { ...c, messageCount: activeMessageCount } : c,
  );
  const waitingForConversation = conversationSwitching || (!!state.activeConversationId && state.activeConversationId !== currentConversationId);
  const findTarget = typeof findOpen === "object" && findOpen.conversationId === currentConversationId ? findOpen : undefined;
  const selection = currentConversationId ? modes.snapshot.get(currentConversationId) : undefined;
  const modePending = Boolean(selection?.desired || selection?.uncertain);
  const effectiveWorkMode: WorkMode = isRestoredReadOnly ? "plan" : selection?.desired ?? currentConversation?.mode ?? workMode;
  const syncLocalWorkMode = (nextMode: WorkMode) => {
    if (isRestoredReadOnly) return;
    setWorkMode(nextMode);
    try {
      localStorage.setItem(workModeKey, nextMode);
    } catch {
      /* ignore storage errors */
    }
  };
  const changeWorkMode = (nextMode: WorkMode) => {
    const workspaceBinding = state.workspaceBinding;
    const id = currentConversationId;
    if (isRestoredReadOnly || !workspaceBinding || !id || waitingForConversation || bindingBusy || creatingConversation ||
        id !== activeConversationIdRef.current || bindingKey(workspaceBinding) !== bindingKey(bindingRef.current) ||
        (!selection && currentConversation?.mode === nextMode)) return;
    void modes.change({
      id,
      next: nextMode,
      save: async mode => {
        const { conversation } = await api.updateConversation(id, { mode, workspaceBinding });
        if (conversation.id !== id || conversation.projectId !== workspaceBinding.projectId || conversation.mode !== mode) {
          throw new Error("对话模式未保存");
        }
        return conversation.mode;
      },
      read: async () => {
        const path = "/api/workbench" + (viewer === "owner" ? "" : "?roleId=" + encodeURIComponent(viewer));
        const data = await api.fetchJson<State>(path);
        return bindingKey(data.workspaceBinding) === bindingKey(workspaceBinding)
          ? data.conversations?.find(conversation => conversation.id === id)?.mode : undefined;
      },
      commit: mode => {
        if (bindingKey(bindingRef.current) !== bindingKey(workspaceBinding)) return;
        if (activeConversationIdRef.current === id) syncLocalWorkMode(mode);
        setState(previous => previous && bindingKey(previous.workspaceBinding) === bindingKey(workspaceBinding)
          ? { ...previous, conversations: previous.conversations?.map(c => c.id === id ? { ...c, mode } : c) }
          : previous);
      },
    });
  };

  const selectConversationAction = (conversationId: string, fromKeyboard = false, origin?: BoardBookmark | null) => {
    leaveCreation();
    setBoardReturn(origin && origin.page === board ? { bookmark: origin, scope: conversationScope, conversationId } : null);
    boardBookmark.current = null;
    focusAfterSwitch.current = fromKeyboard;
    setBoard(null); setReview(null); setMobileInspectorOpen(false); setFindOpen(false); setAnchor(null);
    if (conversationId === activeConversationIdRef.current) {
      if (waitingForConversation) void load();
      else if (fromKeyboard) { focusAfterSwitch.current = false; requestAnimationFrame(focusComposer); }
      return;
    }
    setStarterPrompt(null);
    setMentionInsert(null);
    activeConversationIdRef.current = conversationId;
    setActiveConversationId(conversationId);
    const target = conversations.find((c) => c.id === conversationId);
    if (target) {
      syncLocalWorkMode(target.mode);
    }
    setConversationSwitching(true);
    void load(tokenRef.current, viewerRef.current, conversationId, true);
  };

  const canCreateConversation = isBound && !isRestoredReadOnly && !creatingConversation &&
    !bindingBusy && !backupBusy && !waitingForConversation && !modePending;
  const createConversationAction = async () => {
    const binding = state.workspaceBinding;
    if (!binding || !canCreateConversation || creation.current) return false;
    const request = Symbol();
    const owner = () => creation.current === request && viewerRef.current === viewer &&
      bindingKey(bindingRef.current) === bindingKey(binding);
    creation.current = request;
    setCreatingConversation(true);
    setError("");
    try {
      const {conversation: conv} = await api.createConversation({ mode: effectiveWorkMode, workspaceBinding: binding });
      if (!owner() || activeConversationIdRef.current !== currentConversationId) return false;
      setBoard(null); setReview(null); setFindOpen(false);
      setMentionInsert(null); setStarterPrompt(null);
      focusAfterSwitch.current = true;
      activeConversationIdRef.current = conv.id;
      setActiveConversationId(conv.id);
      syncLocalWorkMode(conv.mode);
      setConversationSwitching(true);
      await load(tokenRef.current, viewerRef.current, conv.id);
      return owner() && activeConversationIdRef.current === conv.id;
    } catch (error) {
      if (!owner()) return false;
      throw error;
    } finally {
      if (creation.current === request) {
        creation.current = null;
        setCreatingConversation(false);
      }
    }
  };

  const renameConversationAction = async (id: string, title: string) => {
    const binding = state.workspaceBinding;
    if (!binding || bindingKey(binding) !== bindingKey(bindingRef.current)) return;
    await api.renameConversation(id, title, binding);
    if (bindingKey(binding) === bindingKey(bindingRef.current)) await load();
  };

  const deleteConversationAction = async (id: string) => {
    const binding = state.workspaceBinding;
    if (!binding || bindingKey(binding) !== bindingKey(bindingRef.current)) return;
    const pending = pendingRef.current.filter(item => item.conversationId === id);
    if (pending.length && !window.confirm(pendingWarning(pending.length) + "\n仍要放弃重试并删除对话吗？")) return;
    const res = await api.deleteConversation(id, binding);
    if (bindingKey(binding) !== bindingKey(bindingRef.current)) return;
    if (pending.length) {
      const discarded = new Set(pending.map(item => item.tempId));
      setPendingMessages(items => items.filter(item => !discarded.has(item.tempId)));
    }
    const nextId =
      activeConversationIdRef.current === id || !activeConversationIdRef.current
        ? res.fallbackConversationId
        : activeConversationIdRef.current;
    const switched = nextId !== activeConversationIdRef.current;
    if (switched) {
      activeConversationIdRef.current = nextId;
      setActiveConversationId(nextId);
      const fallback = conversations.find((c) => c.id === nextId);
      if (fallback) {
        syncLocalWorkMode(fallback.mode);
      }
      setConversationSwitching(true);
    }
    try {
      await load(tokenRef.current, viewerRef.current, nextId);
    } finally {
      if (switched && activeConversationIdRef.current === nextId) {
        setConversationSwitching(false);
      }
    }
  };

  const submitHandoffAction = async (payload: HandoffSubmitPayload) => {
    const fromId = currentConversation?.id ?? currentConversationId ?? "default";
    const expected = bindingKey(state.workspaceBinding);
    const isCurrentSource = () => viewerRef.current === viewer && bindingKey(bindingRef.current) === expected &&
      activeConversationIdRef.current === fromId;
    if (!isCurrentSource()) throw new Error("当前项目或对话已更改，请重新流转。");
    const res = await api.handoffConversation(fromId, { ...payload, workspaceBinding: state.workspaceBinding });
    if (!isCurrentSource()) return;
    const target = res.targetConversation;
    activeConversationIdRef.current = target.id;
    setActiveConversationId(target.id);
    syncLocalWorkMode(target.mode);
    setConversationSwitching(true);
    try {
      await load(tokenRef.current, viewerRef.current, target.id);
    } finally {
      if (activeConversationIdRef.current === target.id) {
        setConversationSwitching(false);
      }
    }
  };
  const latestPlanById = new Map<string, PlanSummary>();
  const reviewPlans = new Map<string, PlanSummary>();
  for (const plan of state.collaboration?.plans ?? []) {
    latestPlanById.set(plan.planId, plan);
    if (plan.reviewDiscussionId) reviewPlans.set(plan.reviewDiscussionId, plan);
  }
  const latestPlans = [...latestPlanById.values()];
  const developmentRounds = state.developmentRounds ?? state.collaboration?.developmentRounds ?? [];
  const activeMessageIds = new Set((state.messages ?? [])
    .filter(m => (m.conversationId ?? "default") === currentConversationId).map(m => m.id));
  const conversationBuilds = directBuilds.filter(build => build.conversationId === currentConversationId);
  const links = state.graph?.taskConversations ?? {};
  const activeTaskIds = new Set(Object.keys(links).filter(id => links[id].includes(currentConversationId ?? "default")));
  const linkedWork = (state.workSummary ?? []).filter(w => w.conversations.includes(currentConversationId ?? "default"));
  for (const work of linkedWork) if (work.taskId) activeTaskIds.add(work.taskId);
  // Keep legacy tasks accessible without guessing a cross-chat link from similar text.
  for (const [id, binding] of Object.entries(state.graph?.messageBindings ?? {})) {
    if (!links[binding.taskId] && activeMessageIds.has(id)) activeTaskIds.add(binding.taskId);
  }
  const conversationPlans = latestPlans.filter(plan =>
    activeTaskIds.has(plan.taskId) ||
    (plan.sourceMessageId ? activeMessageIds.has(plan.sourceMessageId) :
      !links[plan.taskId] && currentConversationId === "default" && activeMessageIds.size > 0),
  );
  for (const plan of conversationPlans) activeTaskIds.add(plan.taskId);
  const progressGraph = taskProgressGraph(state.graph, latestPlans, developmentRounds);
  const linkedTasks = (state.graph?.nodes ?? []).filter(n => n.kind === "task" &&
    links[n.id]?.includes(currentConversationId ?? "default"));
  // Quick changes own an internal execution task. Only a visible, unambiguous
  // source binding can associate them with the task picked in this chat.
  const directTasks = new Map<string, string>();
  for (const build of directBuilds) {
    const task = state.graph?.messageBindings?.[build.messageId]?.taskId;
    if (task && build.conversationId === currentConversationId && linkedTasks.some(t => t.id === task)) {
      directTasks.set(build.id, task);
    }
  }
  const taskOptions = conversationTaskChoices(linkedTasks, linkedWork, directTasks, state);
  const taskLabels = new Map(taskOptions.map(t => [t.id, t.label]));
  const targetScope = JSON.stringify([conversationScope, currentConversationId]);
  const focusTaskId = !waitingForConversation && composerTarget?.scope === targetScope &&
    taskOptions.some(t => t.id === composerTarget.id) ? composerTarget.id : undefined;
  const conversationDevRounds = developmentRounds.filter(dr => activeTaskIds.has(dr.taskId));
  // Include older versions and triggers reached by paging or search. The latest
  // visible page alone may contain neither the request nor its source message.
  const reviewRequests = new Map<string, { version: number; state: string }>();
  for (const discussion of state.collaboration?.discussions ?? []) {
    const plan = reviewPlans.get(discussion.id);
    if (!plan || !activeTaskIds.has(plan.taskId) || plan.taskId !== discussion.taskId ||
        plan.roundId !== discussion.roundId || plan.candidateId !== discussion.candidateId ||
        !discussion.triggerMessageId || discussion.triggerMessageId === plan.sourceMessageId) continue;
    reviewRequests.set(discussion.triggerMessageId, {
      version: plan.version,
      state: discussion.state === "completed" && plan.state === "draft" ? "incomplete" : discussion.state,
    });
  }
  const discussions = (state.collaboration?.discussions ?? []).filter(d =>
    d.triggerMessageId
      ? activeMessageIds.has(d.triggerMessageId) || linkedWork.some(w => w.kind === "discussion" && w.id === d.id)
      : activeTaskIds.has(d.taskId),
  );
  const pendingApprovalsCount = (state.agentApprovals ?? []).filter((a) => a.state === "pending").length;
  const viewerRole = viewer === "owner" ? null : state.roles?.find((r) => r.id === viewer);
  const viewerDisplayName =
    viewer === "owner" ? "项目拥有者" : viewerRole?.name ?? `未知成员#${viewer.slice(0, 6)}`;
  const hasBanner = Boolean(isRestoredReadOnly || error || desktopCorruptWarning || appearanceWarning || viewer !== "owner");
  const hasActiveWork = hasActiveQueueJob || hasActiveCollaboration || hasActiveDirectBuild;
  const sseTone = sseConnected ? "live" : hasActiveWork ? "reconnecting" : "idle";
  const sseTooltip = sseConnected ? "实时连接已就绪" : "正在重连…";
  const activity = waitingForConversation || bindingBusy || isRestoredReadOnly || !state.workspaceBinding || loadError
    ? undefined : timelineActivity({
      discussions, plans: conversationPlans, rounds: conversationDevRounds, builds: conversationBuilds,
      jobs: state.queue, approvals: state.agentApprovals, projectId: state.workspaceBinding.projectId,
    });
  const isHostBusy = Boolean(
    hasActiveQueueJob ||
      hasActiveCollaboration ||
      hasActiveDirectBuild ||
      (state.runs ?? []).some((r) => r.state === "created" || r.state === "running"),
  );

  const chatVisible = !board && !review;
  const toggleDesktopNav = isBound && chatVisible && isDesktopViewport ? () => {
    if (!navCollapsed && document.activeElement?.closest(".sidebar-fixed")) navToggle.current?.focus();
    setNavCollapsed(value => !value);
  } : undefined;
  shortcutHandlersRef.current = {
    hasDialogModal: Boolean(readerCount || draftMessage || handoffDraft || shortcutHelpOpen || mobileInspectorOpen),
    navOpen: !isDesktopViewport && navOpen,
    settingsOpen: settings,
    canEditWorkspace: Boolean(isBound && !isRestoredReadOnly),
    canCreateConversation,
    find: () => {
      if (!isBound || board || review) return;
      if (!findOpen) setFindOpen(true);
      else {
        // A repeated shortcut should keep the hit selected by project search.
        findInput.current?.focus({ preventScroll: true });
        findInput.current?.select();
      }
    },
    toggleDesktopNav,
    toggleNav: () => {
      if (!isBound) {
        if (desktopMode) document.querySelector<HTMLButtonElement>(".unbound-open-pill")?.focus();
        else projectPathInputRef.current?.focus();
        return;
      }
      if (isDesktopViewport) {
        if (chatVisible) setNavCollapsed(false);
        setNavSearchFocusSeq((prev) => prev + 1);
      } else {
        setNavOpen((prev) => !prev);
      }
    },
    toggleSettings: () => {
      if (settings) {
        closeSettings();
      } else {
        setNavOpen(false);
        const opener = document.activeElement;
        openSettingsFrom(opener instanceof HTMLElement && opener !== document.body ? opener : null,
          { taskId: "", tab: isBound ? settingsTab : "members" });
      }
    },
    toggleWorkMode: () => {
      // Use the same explicit choice as a click, including the active draft's intent.
      const next = effectiveWorkMode === "plan" ? "build" : "plan";
      const button = document.querySelector<HTMLButtonElement>(`.composer-modes [data-mode="${next}"]`);
      if (button) button.click();
      else changeWorkMode(next);
    },
    toggleShortcutHelp: () => {
      setNavOpen(false);
      setShortcutHelpOpen((prev) => !prev);
    },
    createConversation: () => {
      void createConversationAction().catch(e => setError(e.message));
    },
  };

  const work = loadedViewer === viewer ? state.workSummary ?? [] : [];
  const conversationWork = work.filter(w => w.conversations.includes(currentConversationId ?? "default") &&
    (!focusTaskId || w.taskId === focusTaskId || (w.kind === "direct" && directTasks.get(w.id) === focusTaskId)));
  const openBoard = (page: Board, restore?: BoardBookmark) => {
    leaveCreation();
    setBoardReturn(null);
    if (!review || board !== page) boardBookmark.current = restore ?? null;
    setBoard(page); setReview(null); setFindOpen(false); setMobileInspectorOpen(false); setNavOpen(false);
  };
  const ownsReview = (binding: WorkspaceBinding) => viewerRef.current === "owner" && viewer === "owner" &&
    !openingWorkspace.current && binding.root === bindingRef.current?.root &&
    bindingKey(binding) === bindingKey(bindingRef.current);
  const resumeReview = (kind: ReviewKind, id: string) => {
    // Keep a single return point for the batch, even across several detours.
    if (!review || review.back?.sequence || (review.kind === kind && review.id === id)) return review?.back;
    const visit = reviewVisit.current;
    const sequence = review.sequence;
    if (!visit || visit.source !== sequence?.source) return { kind: review.kind, id: review.id };
    return {
      kind: review.kind, id: review.id,
      initialPath: visit.opened.has(review.kind + ":" + review.id) ? undefined : review.initialPath,
      sequence: { ...sequence, focused: visit.focused },
    };
  };
  const openReview = (kind:ReviewKind,id:string,initialPath?:string,back?:ReviewTarget,searchEntry?:ReviewSearchEntry,
    sequence?: BoardReview) => {
    if (!state.workspaceBinding || !ownsReview(state.workspaceBinding)) return;
    leaveCreation();
    const same = review?.kind === kind && review.id === id;
    const returning = back?.sequence && back.kind === kind && back.id === id ? back : undefined;
    setReview({kind,id,initialPath: initialPath ?? returning?.initialPath, back: returning ? undefined : back,
      searchEntry: searchEntry ?? (same && initialPath ? {} : undefined),
      sequence: sequence ?? (same ? review.sequence : returning?.sequence)});
    setFindOpen(false); setMobileInspectorOpen(false); setNavOpen(false);
  };
  const openGraph = (item?:WorkSummary) => openSettingsFrom(null,{taskId:item?.taskId ?? "",roundId:item?.roundId,tab:"tasks"});
  const openWork = (item:WorkSummary,fromAssistant = false, origin?: BoardBookmark | null, initialPath?: string,
    entries?: ReviewQueueEntry[]) => {
    if (item.review && viewer==="owner" && (item.kind==="direct" || item.kind==="round")) {
      const back = fromAssistant ? resumeReview(item.kind, item.id) : review?.back;
      let sequence: BoardReview | undefined;
      if (entries && origin) {
        const binding = state.workspaceBinding;
        if (!binding || !ownsReview(binding) || binding.workspaceMode !== "read-write" || isRestoredReadOnly || origin.page !== board ||
            !latestWork.current?.includes(item)) return;
        sequence = { binding, source: origin, entries };
        reviewVisit.current = { source: origin, opened: new Set() };
      }
      openReview(item.kind,item.id,initialPath,back,undefined,sequence);
      return;
    }
    const target = item.conversations.find(id=>id===currentConversationId)
      ?? item.conversations.find(id => conversations.some(c => c.id === id));
    if (!target || item.kind==="task" || item.kind==="job") { openGraph(item); return; }
    if (target === currentConversationId && chatVisible && !waitingForConversation) {
      // This is a jump within the open timeline, including its narrow drawer.
      // Don't discard a task board's return bookmark by reselecting the chat.
      timeline.paging.markOrigin();
      setMobileInspectorOpen(false);
      setFindOpen(false);
    } else selectConversationAction(target, false, origin);
    setAnchor({kind:item.kind==="direct"?"direct-build":item.kind==="discussion"?"disc":item.kind,id:item.id});
  };
  const sequence = review?.sequence;
  const route = sequence && review && board === sequence.source.page && !isRestoredReadOnly && !loadError &&
    ownsReview(sequence.binding) ? reviewRoute(sequence.entries, review, work) : undefined;
  const continuous = sequence && review && route ? {
    ...route.neighbors, choices: route.choices, focused: sequence.focused, revisionKey: sequence.revisionKey,
    onFocusedChange: (focused: boolean) => {
      if (reviewVisit.current?.source === sequence.source) reviewVisit.current.focused = focused;
    },
    move: (entry: ReviewQueueEntry, focused: boolean, sharedPath?: string) => {
      // A queued keyboard or click callback may outlive its original card.
      // Recheck against the latest committed project and work projection.
      const visit = reviewVisit.current;
      if (!ownsReview(sequence.binding) || !latestWork.current || visit?.source !== sequence.source) return;
      const live = reviewRoute(sequence.entries, review, latestWork.current);
      if (!live?.choices.some(choice => choice.entry === entry)) return;
      if (sharedPath) {
        const peers = outcomes?.files.get(outcomes.pathKey(sharedPath))?.items;
        if (!peers?.some(item => item.key === review.kind + ":" + review.id) ||
            !peers.some(item => item.key === entry.key && item.path === sharedPath)) return;
      }
      const initialPath = sharedPath ?? (visit.opened.has(entry.key) ? undefined : entry.initialPath);
      setReview(current => current !== review ? current : {
        kind: entry.kind, id: entry.id, initialPath,
        sequence: { ...sequence, focused, revisionKey: undefined },
      });
    },
  } : undefined;
  const startPlan = (message:TimelineMessage,taskId?:string,rev?:ReviewDraft) => {
    if (rev?.reviewSource.recoveryToken && currentPlanEdit.current) return;
    if (isRestoredReadOnly || viewer!=="owner") { setError("请切换到项目拥有者视角创建方案"); return; }
    if (!currentConversationId || !state.workspaceBinding || (!rev && message.conversationId && message.conversationId !== currentConversationId)) {
      setError("对话已切换，请重新打开方案。");
      return;
    }
    const nextEdit = openPlanEdit(planEdits.current, bindingKey(state.workspaceBinding), message.conversationId ?? currentConversationId, message, taskId, rev);
    nextEdit.openedFrom = currentConversationId;
    currentPlanEdit.current = nextEdit;
    setPlanEdit(nextEdit);
    setDraftTaskId(taskId); setRevision(rev); setDraftMessage(message);
  };
  const showAttachedInspector = chatVisible && isBound && isWideViewport && inspectorOpen;
  const showDrawerInspector = chatVisible && isBound && !isWideViewport && mobileInspectorOpen;
  const navigationBlocked = !chatVisible || readerCount > 0 || !!assistant || awayOpen || settings || shortcutHelpOpen ||
    !!draftMessage || !!handoffDraft || (!isDesktopViewport && navOpen) || showDrawerInspector ||
    bindingBusy || backupBusy || creatingConversation;
  const showInspector = showAttachedInspector || showDrawerInspector;
  const jumpToMessage = (id?: string, taskQuery?: string) => {
    if (id) timeline.paging.markOrigin();
    setMobileInspectorOpen(false);
    setFindOpen(false);
    setAnchor(id ? { kind: "msg", id, scope: timeline.scope, taskQuery } : null);
    if (!id) timeline.paging.latestPage();
    else if (!timeline.messages.some(m => m.id === id)) void timeline.paging.reveal(id);
  };
  const outline = !waitingForConversation && timeline.messages.length ? {
    scope: timeline.scope + ":" + timeline.returned, messages: timeline.messages, earlier: timeline.earlierQuestions,
    history: !!timeline.paging.before, newer: !!timeline.paging.after, busy: !!timeline.paging.busy,
    jump: jumpToMessage,
  } : undefined;
  const activeConversationIndex = currentConversation
    ? Math.max(0, syncedConversations.findIndex((c) => c.id === currentConversation.id))
    : 0;
  const folioNumber = `P.${String(activeConversationIndex + 1).padStart(2, "0")}`;
  // Reading a bookmark or reusing a question must not move the timeline.
  const readMessage = async (id: string, signal: AbortSignal) => {
    const expected = state.workspaceBinding;
    if (!expected || waitingForConversation || loadedViewer !== viewer || !currentConversationId || signal.aborted)
      throw new Error("对话不可用。");
    const params = new URLSearchParams({ around: id, limit: "1" });
    if (viewer !== "owner") params.set("roleId", viewer);
    const page = await api.fetchJson<{ workspaceBinding: WorkspaceBinding; conversationId: string; messages: Message[] }>(
      `/api/conversations/${encodeURIComponent(currentConversationId)}/messages?${params}`, signal);
    const message = page.messages[0];
    if (signal.aborted || viewerRef.current !== viewer || activeConversationIdRef.current !== currentConversationId ||
        page.conversationId !== currentConversationId || (message?.conversationId ?? "default") !== currentConversationId ||
        [page.workspaceBinding, bindingRef.current].some(b => b?.root !== expected.root || bindingKey(b) !== bindingKey(expected)) ||
        page.messages.length !== 1 || message?.id !== id) throw new Error("消息已不可用。");
    return message;
  };
  const readTaskMessages = async (taskId: string, signal: AbortSignal, before?: string, limit = 16, taskQuery?: string) => {
    const params = new URLSearchParams({ taskId, limit: String(limit) });
    if (before) params.set("before", before);
    if (taskQuery) params.set("taskQuery", taskQuery);
    if (viewer !== "owner") params.set("roleId", viewer);
    if (!currentConversationId || !taskLabels.has(taskId)) throw new Error("任务已不可用。");
    const result = await api.fetchJson<{
      conversationId: string; messages: Message[]; workspaceBinding: WorkspaceBinding; messagePage: MessagePage;
    }>(`/api/conversations/${encodeURIComponent(currentConversationId)}/messages?${params}`, signal);
    const key = bindingKey(result.workspaceBinding);
    if (signal.aborted || key !== bindingKey(state.workspaceBinding) || key !== bindingKey(bindingRef.current) ||
        viewer !== viewerRef.current || result.conversationId !== currentConversationId ||
        currentConversationId !== activeConversationIdRef.current ||
        result.messages.some(m => (m.conversationId ?? "default") !== currentConversationId)) {
      throw new Error("对话或项目已切换，请重新打开。");
    }
    return result;
  };
  const readTaskPage = async (id: string, signal: AbortSignal, before?: string, query?: string) => {
    const page = await readTaskMessages(id, signal, before, 16, query);
    const reviews = new Set((state.collaboration?.plans ?? []).flatMap(p => p.reviewResultMessageId ? [p.reviewResultMessageId] : []));
    const replies = new Set(conversationDevRounds.flatMap(r => r.reviewResultMessageId ? [r.reviewResultMessageId] : []));
    return { ...page, messages: page.messages.map(message => ({
      ...message, body: reviewMessageText(message, reviews, replies),
    })) };
  };
  const openHandoffDialog = () => {
    if (!currentConversation || waitingForConversation || isRestoredReadOnly) return;
    const hit = lastHandoffHit.current;
    setHandoffDraft(startPublicHandoff(state, currentConversation.id, timeline.messages, !!timeline.paging.after,
      hit?.scope === timeline.scope ? hit : undefined));
  };

  return (
    <ConversationOverlay.Provider value={setReaderCount}>
    {transition}
    <main inert={!!opening} style={opening ? { display: "none" } : undefined}
      className={`workbench at-workspace ${isBound ? "bound":"welcome"} ${settings ? "settings-open" : ""}`}>
      <header className="atelier-topbar">
        <div className="atelier-topbar-left">
          <button
            type="button"
            className="header-action-btn icon-only mobile-nav-trigger"
            aria-label="项目导航"
            title={`项目导航 (${formatShortcut("K")})`}
            onClick={() => setNavOpen((prev) => !prev)}
          >
            <MenuIcon size={15} />
          </button>
          {toggleDesktopNav && <button
            ref={navToggle}
            type="button"
            className={`header-action-btn icon-only${!navCollapsed ? " is-active" : ""}`}
            aria-pressed={!navCollapsed}
            aria-label={navCollapsed ? "显示左侧栏" : "隐藏左侧栏"}
            title={`${navCollapsed ? "显示" : "隐藏"}左侧栏 (${formatShortcut("B")})`}
            aria-keyshortcuts="Control+B Meta+B"
            onClick={toggleDesktopNav}
          >
            <PanelRightIcon className="panel-left-icon" />
          </button>}
          <WorkbenchBrand />
          {viewer === "owner" && !isRestoredReadOnly && <AssistantButton
            onSession={setPlanSession}
            entry={assistant} onEntry={setAssistant}
            binding={state.workspaceBinding ?? null}
            projectName={state.workspace?.name ?? ""} recent={validRecentProjects}
            conversationId={currentConversationId ?? "default"}
            changeSeq={state.changeSeq} settingsOpen={settings}
            projectBusy={isHostBusy || bindingBusy || waitingForConversation || backupBusy}
            api={api} onBind={(path, name) => {
              const recent = validRecentProjects.find(item => item.path === path);
              return bind(path, name, recent ? recent.projectId ?? null : undefined);
            }}
            onSettings={(opener, connection = "deepseek-api") => openSettingsFrom(opener, { taskId: "", tab: "members", connection })}
            onReview={id => { setAssistant(null); openReview("direct", id, undefined, resumeReview("direct", id)); }}
            inboxCount={pendingApprovalsCount + work.filter(item => item.group === "attention").length}
            rounds={developmentRounds}
            work={work}
            onOpenWork={item => {
              if (viewerRef.current !== "owner" || isRestoredReadOnly ||
                  bindingKey(state.workspaceBinding) !== bindingKey(bindingRef.current) ||
                  !work.includes(item)) return;
              setAssistant(null);
              openWork(item, true);
            }}
            onOpenBoard={inbox => { setAssistant(null); openBoard(inbox ? "inbox" : "tasks"); }}
          />}
          <span className={`sse-dot ${sseTone}`} title={sseTooltip} aria-hidden="true" />
          {isBound && state.workspace?.name && (
            <span className="topbar-project-crumb" title={state.workspace.name}>
              <span className="topbar-crumb-sep" aria-hidden="true">/</span>
              <span>{state.workspace.name}</span>
            </span>
          )}
        </div>
        {!opening && !bindingBusy && !waitingForConversation && !draftMessage && !handoffDraft &&
          <AwaySummary key={bindingKey(state.workspaceBinding)} items={away.items} onOpenChange={setAwayOpen}
            onOpen={(item, path) => {
              if (viewerRef.current !== "owner" || isRestoredReadOnly || openingWorkspace.current ||
                  bindingKey(bindingRef.current) !== bindingKey(state.workspaceBinding) ||
                  bindingRef.current?.root !== state.workspaceBinding?.root || !work.includes(item.work) ||
                  (path !== undefined && !item.paths.includes(path)) || !away.dismiss(item)) return;
              openWork(item.work, true, undefined, path);
            }}
            onDismiss={() => away.dismiss()} />}
        <div className="atelier-topbar-right">
          {!sseConnected && (
            <span className="header-offline-pill" role="status">
              离线重连中
            </span>
          )}
          {isBound && chatVisible && <button type="button" className="header-action-btn icon-only" aria-label="查找消息" title="查找消息 (Ctrl+F)" onClick={()=>setFindOpen(!findOpen)}><SearchIcon size={16}/></button>}
          {isBound && chatVisible && (
            <button
              type="button"
              className={`header-action-btn icon-only${showInspector ? " is-active" : ""}`}
              aria-label={showInspector ? "隐藏右侧栏" : "显示右侧栏"}
              aria-pressed={showInspector}
              title={showInspector ? "隐藏右侧栏" : "显示右侧栏（成员和会话详情）"}
              onClick={toggleInspector}
            >
              <PanelRightIcon size={16} />
            </button>
          )}
          <button
            type="button"
            className="header-action-btn icon-only"
            aria-label="切换深浅主题"
            title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            onClick={toggleTheme}
          >
            {theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
          </button>
          <button
            ref={settingsBtnRef}
            type="button"
            className="header-action-btn icon-only"
            aria-label={
              isBound && pendingApprovalsCount > 0
                ? `应用设置（${pendingApprovalsCount} 项待审批）`
                : "应用设置"
            }
            title={`工作台设置（成员 · 任务 · 远程） (${formatShortcut(",")})`}
            onClick={(e) =>
              openSettingsFrom(e.currentTarget, {
                taskId: "",
                tab: isBound && pendingApprovalsCount > 0 ? "members" : isBound ? settingsTab : "members",
              })
            }
          >
            <SettingsIcon size={15} />
            {isBound && pendingApprovalsCount > 0 && (
              <span className="header-count-badge" aria-hidden="true">
                {pendingApprovalsCount > 99 ? "99+" : pendingApprovalsCount}
              </span>
            )}
          </button>
        </div>
      </header>

      <div className="workbench-body">
        {isBound && <ProjectNavigation
          binding={state.workspaceBinding}
          api={api}
          onMessage={(hit, query) => {
            selectConversationAction(hit.conversationId);
            setFindOpen({ id: hit.id, conversationId: hit.conversationId, query, request: crypto.randomUUID() });
          }}
          readingScope={chatVisible && loadedViewer === viewer && !waitingForConversation ? timeline.scope : undefined}
          onReadBoundary={setReadBoundary}
          unobscured={chatVisible && !readerCount && !recentOpen && !findOpen && !waitingForConversation && !settings && !assistant && !awayOpen && !showDrawerInspector &&
            !(!isDesktopViewport && navOpen) && !shortcutHelpOpen && !draftMessage && !handoffDraft}
          following={followingScope === timeline.scope && !timeline.paging.busy && !timeline.paging.after}
          draftIds={viewer === "owner" ? draftIds : undefined}
          key={bindingKey(state.workspaceBinding)+viewer}
          page={review?"review":board ?? "chat"}
          work={work}
          taskData={loadedViewer === viewer ? state : undefined}
          approvalCount={pendingApprovalsCount}
          onWork={(item, path, entry) => entry && (item.kind === "direct" || item.kind === "round")
            ? openReview(item.kind, item.id, path, review?.back, entry)
            : openWork(item)}
          onBoard={openBoard}
          open={navOpen}
          pinned={isDesktopViewport}
          collapsed={chatVisible && isDesktopViewport && navCollapsed}
          searchFocusSeq={navSearchFocusSeq}
          bound={isBound}
          currentName={isBound ? (state.workspace?.name ?? "当前工作区") : "未打开项目"}
          currentRoot={isBound ? (state.workspaceBinding?.root ?? state.workspace?.dataPath ?? "") : ""}
          currentMode={isBound ? (state.workspaceMode ?? null) : null}
          recentProjects={validRecentProjects}
          onRemoveRecent={removeRecent}
          corruptWarning={desktopCorruptWarning || appearanceWarning || null}
          viewer={viewer}
          roles={state.roles ?? []}
          busy={isHostBusy}
          conversations={syncedConversations}
          activeConversationId={currentConversationId}
          onClose={() => setNavOpen(false)}
          onSwitchProject={bind}
          onViewerChange={changeViewer}
          onOpenSettingsTab={(tab) => openSettingsFrom(null, { taskId: "", tab })}
          onSelectConversation={selectConversationAction}
          onCreateConversation={canCreateConversation ? createConversationAction : undefined}
          onRenameConversation={renameConversationAction}
          onDeleteConversation={deleteConversationAction}
          onOpenShortcutHelp={() => {
            setNavOpen(false);
            setShortcutHelpOpen(true);
          }}
        />}
        {!chatVisible && <div className="at-panel">
          {error && <div role="alert" className="error error-dismissible"><span>{error}</span>
            <button type="button" className="btn btn-ghost" onClick={clearErrors}>关闭</button></div>}
          {review && state.workspaceBinding && viewer==="owner" ?
            <ReviewPage key={review.kind+review.id} {...review} session={reviewSession.current} continuous={continuous}
              onOpened={recordOpenedReview} outcomes={loadError || isRestoredReadOnly ? undefined : outcomes}
              openSource={snapshot => {
                const id = snapshot.conversationId;
                if (!id || !snapshot.sourceMessageId || !state.workspaceBinding || !ownsReview(state.workspaceBinding) ||
                    loadError || waitingForConversation || !conversations.some(c => c.id === id && !c.archivedAt) ||
                    !work.some(w => w.kind === snapshot.kind && w.id === snapshot.id && w.conversations.includes(id))) return;
                return () => {
                  if (!state.workspaceBinding || !ownsReview(state.workspaceBinding)) return;
                  selectConversationAction(id, false, boardBookmark.current);
                  setAnchor({ kind: snapshot.kind === "direct" ? "direct-build" : "round", id: snapshot.id });
                };
              }}
              conversation={waitingForConversation ? undefined : {
                id: currentConversationId ?? "default", messages: timeline.messages, roles: state.roles,
                directBuilds, rounds: developmentRounds, plans: state.collaboration?.plans,
                sourceId: work.find(item => item.kind === review.kind && item.id === review.id)?.conversations[0],
              }}
              viewerRoleId={viewer} workspaceBinding={state.workspaceBinding} readOnly={isRestoredReadOnly}
              busy={collabBusy} fetchJson={api.fetchJson} postJson={api.postJson} onRefresh={()=>load()}
              onBack={()=>setReview(review.back ?? null)}
              onRevise={(draft,conversationId)=>startPlan({id:draft.sourceMessageId ?? "", author:"owner",body:draft.body,conversationId,
                roleId:null,attachments:[],audience:draft.visibility},draft.taskId,draft)} /> :
            board && <TaskBoard key={board} page={board} state={state} onBoard={openBoard}
              bookmark={boardBookmark}
              canReview={viewer === "owner" && !!state.workspaceBinding}
              readOnly={isRestoredReadOnly || viewer!=="owner"} busy={collabBusy || queueBusy || codexBusy}
              decide={decideApproval} onWork={(item, path, entries) => openWork(item, false, boardBookmark.current, path, entries)} onGraph={openGraph}
              onCancel={cancelQueueJob} onChat={id => selectConversationAction(id ?? currentConversationId ?? "default",
                !id, id ? boardBookmark.current : null)}
              onNew={canCreateConversation ? ()=>void createConversationAction().catch(e=>setError(e.message)) : undefined}/>}
        </div>}

        <div className="proofing-desk" hidden={!chatVisible}>
          <div className={`proofing-sheet${showAttachedInspector ? " has-margin" : ""}`}>
            <section className="chat">

        {hasBanner && (
          <div className="float-notice-wrap">
            {loadError && <button className="btn btn-soft" onClick={() => {
              if (waitingForConversation) setLoadError("");
              void load();
            }}>重新加载</button>}
            {isRestoredReadOnly && (
              <div className="readonly-banner" role="status">
                <span>恢复副本 · 只读。返回原项目可继续工作。</span>
              </div>
            )}
            {isBound && viewer !== "owner" && (
              <div className="float-notice" role="status">
                <span>当前为角色视角（{viewerDisplayName}），仅项目拥有者可批准方案或执行回写。</span>
                <button type="button" className="btn btn-soft" onClick={() => changeViewer("owner")}>返回我的视角</button>
              </div>
            )}
            {desktopCorruptWarning && <p role="alert" className="error">{desktopCorruptWarning}</p>}
            {appearanceWarning && <p role="alert" className="error">{appearanceWarning}</p>}
            {error && (
              <div role="alert" className="error error-dismissible">
                <span className="error-text">{error}</span>
                {(!waitingForConversation || !loadError || actionError) && <button
                  type="button"
                  className="error-close-btn"
                  aria-label="关闭错误提示"
                  title="关闭"
                  onClick={waitingForConversation && loadError ? () => setError("") : clearErrors}
                >
                  ×
                </button>}
              </div>
            )}
          </div>
        )}

        {!isBound ? (
          <WorkspaceWelcome desktop={desktopMode} busy={bindingBusy} overlayOpen={!!assistant || settings || shortcutHelpOpen}
            onRemoveRecent={removeRecent}
            recent={validRecentProjects} onChoose={handleOpenProjectFolder} onBind={bind} onAssistant={() => setAssistant({})}>
            {!desktopMode && (
              <form className="unbound-browser-bar" onSubmit={event=>{ event.preventDefault();void bind().catch(()=>undefined); }}>
                <input
                  ref={projectPathInputRef}
                  className="ctrl"
                  aria-label="project-path"
                  value={projectPath}
                  onChange={(event) => setProjectPath(event.target.value)}
                  required placeholder="项目目录绝对路径"
                />
                <input
                  className="ctrl"
                  aria-label="workspace-name"
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder="工作区名称（可选）"
                />
                <button type="submit" className="btn btn-primary" disabled={bindingBusy || !projectPath.trim()}>
                  {bindingBusy ? "正在打开…" : "初始化或打开工作区"}
                </button>
              </form>
            )}
          </WorkspaceWelcome>
        ) : (
          <>
            {findOpen && !waitingForConversation && <ConversationSearch key={timeline.scope + (findTarget?.request ?? "")}
              initial={findTarget} input={findInput}
              messages={timeline.messages} search={timeline.search} reveal={timeline.paging.reveal}
              markOrigin={timeline.paging.markOrigin}
              total={activeMessageCount}
              close={() => {
                lastHandoffHit.current = captureHandoffHit(timeline.scope);
                const closingFocus = document.activeElement;
                setFindOpen(false);
                requestAnimationFrame(() => {
                  // A later shortcut (e.g. Ctrl+K) may already own the keyboard.
                  if (document.activeElement === document.body || document.activeElement === closingFocus) focusComposer();
                });
              }}/>}
            <ChatTimeline
              readMessage={readMessage}
              workspaceBinding={state.workspaceBinding}
              focusTaskId={focusTaskId}
              directTasks={directTasks}
              taskLabels={taskLabels}
              onTaskMessages={setHistoryTaskId}
              workspaceKey={bindingKey(state.workspaceBinding)}
              visible={chatVisible}
              workspaceName={state.workspace?.name ?? "当前工作区"}
              conversationId={currentConversationId}
              conversationTitle={currentConversation?.title}
              handoffLinks={state.workspaceBinding ? {
                projectId: state.workspaceBinding.projectId, conversations, handoffs: state.handoffs,
                select: selectConversationAction, failed: !!loadError,
              } : undefined}
              conversationHistory={<ConversationHistory
                key={conversationScope}
                boardReturn={returnTarget && returnTarget.conversationId === currentConversationId ? {
                  page: returnTarget.bookmark.page, go: () => openBoard(returnTarget.bookmark.page, returnTarget.bookmark),
                } : undefined}
                conversations={conversations} current={currentConversationId}
                switching={waitingForConversation}
                blocked={navigationBlocked || recentOpen}
                onSelect={selectConversationAction}
              />}
              renderTitle={title => <RecentConversations key={conversationScope}
                title={title} current={currentConversationId} conversations={conversations}
                projectId={state.workspaceBinding?.projectId}
                switching={waitingForConversation} blocked={navigationBlocked || !!loadError || loadedViewer !== viewer}
                taskData={loadedViewer === viewer ? state : undefined} viewer={viewer}
                drafts={viewer === "owner" ? draftIds : undefined}
                onOpenChange={setRecentOpen} onSelect={selectConversationAction} />}
              folioNumber={folioNumber}
              workMode={effectiveWorkMode}
              conversationSwitching={waitingForConversation}
              conversationLoadFailed={Boolean(loadError)}
              messages={waitingForConversation ? [] : timeline.messages}
              messageTotal={activeMessageCount}
              unreadFrom={readBoundary?.scope === timeline.scope && !findOpen && !waitingForConversation ? readBoundary.seen : undefined}
              paging={waitingForConversation ? undefined : timeline.paging}
              onFollowingChange={onFollowingChange}
              pendingMessages={waitingForConversation ? [] : pendingMessages.filter(
                item => item.viewer === viewer && bindingKey(item.payload.workspaceBinding) === bindingKey(state.workspaceBinding) &&
                  item.conversationId === (currentConversationId ?? "default"),
              ).map(item => ({ ...item, savedId: state.sendReceipts?.[item.payload.requestId] }))}
              discussions={waitingForConversation ? [] : discussions}
              reviewRequests={reviewRequests}
              plans={waitingForConversation ? [] : conversationPlans}
              developmentRounds={waitingForConversation ? [] : conversationDevRounds}
              onReviewMessage={outline?.jump}
              directBuilds={waitingForConversation ? [] : conversationBuilds}
              queueJobs={state.queue?.map(job => job.state === "interrupted_unknown" &&
                state.queueAcknowledgedIds?.includes(job.id) ? { ...job, unknownAcknowledged: true } : job)}
              roles={state.roles ?? []}
              messageBindings={state.graph?.messageBindings}
              viewer={viewer}
              readOnly={isRestoredReadOnly}
              busy={collabBusy}
              busyDirectBuildId={busyDirectBuildId}
              hasBanner={hasBanner}
              activity={activity}
              chatSignal={activity && currentConversationId ? chatActivity(state).get(currentConversationId) : undefined}
              showTechnicalDetails={showTechnicalDetails}
              onPickStarterPrompt={(text) => setStarterPrompt((prev) => ({ text, seq: (prev?.seq ?? 0) + 1 }))}
              onQuote={text => quoteInComposer.current?.(text) ?? false}
              onMentionRole={handleMentionRole}
              onOpenMembersSettings={(opener) => openSettingsFrom(opener, { taskId: "", tab: "members" })}
              queueBlocker={queueBlocker}
              onOpenQueue={opener => openSettingsFrom(opener, { taskId: "", tab: "blocker" })}
              onDraftPlan={message => startPlan(message)}
              onHandoff={openHandoffDialog}
              onDelegate={message => setAssistant({ message, scope: bindingKey(state.workspaceBinding), conversationId: currentConversationId ?? "default" })}
              onHandoffMessage={message => setHandoffDraft({ content: message.body, sourceMessageIds: [message.id], single: true })}
              onRetryPendingMessage={retryPendingMessage}
              onDismissPendingMessage={dismissPendingMessage}
              readAttachment={readAttachment}
              onOpenTaskFlow={(opener, binding) => openSettingsFrom(opener, binding)}
              onStartDiscussion={startDiscussionAction}
              onResumeDiscussion={resumeDiscussionAction}
              onRecoverQueueJob={recoverQueueJob}
              onAcknowledgeQueueJob={acknowledgeQueueJob}
              queueBusy={queueBusy}
              onCancelDiscussion={cancelDiscussionAction}
              onReviewPlan={reviewPlanAction}
              planReadiness={planReadiness}
              planSession={viewer === "owner" && !isRestoredReadOnly && planSession &&
                bindingKey(planSession.binding) === bindingKey(state.workspaceBinding) ? planSession : undefined}
              pair={state.collaboration?.config}
              onDecidePlan={decidePlanAction}
              onFreezeAndDispatchPlan={freezeAndDispatchPlanAction}
              onCancelJob={cancelQueueJob}
              onDispatchRound={dispatchDevelopmentRoundAction}
              onVerifyRound={verifyDevelopmentRoundAction}
              onRetryRound={retryDevelopmentRoundAction}
              onRollback={rollbackAdoption}
              onApplyRound={async round=>openReview("round",round.id)}
              onCloseRound={closeDevelopmentRoundAction}
              onRecoverRoundClosure={recoverDevelopmentRoundClosureAction}
              onApplyDirectBuild={async build=>openReview("direct",build.id)}
              onDiscardDirectBuild={discardDirectBuildAction}
              onFetchCandidateDiff={fetchCandidateDiff}
            />

            {selectedRun && (
              <section className="run-detail" aria-label="run-detail">
                <header>
                  <strong>本地诊断 Run {selectedRun.slice(0, 8)}</strong>
                  <span>
                    {state.runs?.find((run) => run.id === selectedRun)?.state ?? ""} · exit{" "}
                    {state.runs?.find((run) => run.id === selectedRun)?.exitCode ?? "null"} ·{" "}
                    {state.runs?.find((run) => run.id === selectedRun)?.endReason ?? "pending"}
                    {state.runs?.find((run) => run.id === selectedRun)?.materialsCleaned
                      ? ` · ${state.runs?.find((run) => run.id === selectedRun)?.cleanupNote ?? "原运行材料已清理"}`
                      : ""}
                  </span>
                  <button type="button" className="btn btn-soft" onClick={() => setSelectedRun("")}>关闭</button>
                </header>
                <pre aria-label="run-logs">{runLogs}</pre>
              </section>
            )}
          </>
        )}

        {isBound && <ChatComposer
          reuse={chatVisible && loadedViewer === viewer && viewer === "owner" && !waitingForConversation &&
            !isRestoredReadOnly && currentConversationId && !loadError ? {
              latest: timeline.paging.tail, more: !!state.messagePage?.hasMore, earlier: timeline.earlierQuestions,
              readMessage, conversationId: currentConversationId,
            } : undefined}
          quoteRef={quoteInComposer}
          onDraftPresence={flagDraft}
          workspaceBinding={state.workspaceBinding}
          previewPost={api.postJson}
          onReady={onComposerReady}
          onMembers={opener => openSettingsFrom(opener, { taskId: "", tab: "members" })}
          onCreatePlan={viewer==="owner" && !isRestoredReadOnly ? (text,task)=>startPlan({
            id:"",author:"owner",body:text,roleId:null,attachments:[]
          },task) : undefined}
          tasks={taskOptions}
          targetScope={targetScope}
          onTaskMessages={setHistoryTaskId}
          boardEntry={returnTarget?.conversationId === currentConversationId ? returnTarget?.bookmark : undefined}
          onTarget={setComposerTarget}
          switching={creatingConversation || waitingForConversation || bindingBusy || backupBusy}
          workspaceRoot={isBound ? (state.workspaceBinding?.root ?? "") : ""}
          projectId={isBound ? (state.workspace?.projectId ?? "") : ""}
          conversationId={isBound ? currentConversationId : null}
          overlayOpen={!chatVisible || (!isDesktopViewport && navOpen) || showDrawerInspector || !!assistant || settings || recentOpen || shortcutHelpOpen || Boolean(draftMessage) || Boolean(handoffDraft)}
          viewer={isBound ? viewer : "owner"}
          roles={isBound ? (state.roles ?? []) : []}
          readOnly={isRestoredReadOnly}
          unbound={!isBound}
          onUnboundSend={desktopMode ? handleOpenProjectFolder : undefined}
          workMode={effectiveWorkMode}
          modePending={modePending}
          modeError={selection?.error}
          onWorkModeChange={changeWorkMode}
          starterPrompt={isBound ? starterPrompt : null}
          mentionInsert={isBound ? mentionInsert : null}
          onSend={send}
        />}
            </section>

            {showAttachedInspector && (
              <StudioInspector
                scope={timeline.scope}
                work={conversationWork}
                onWork={openWork}
                canReview={viewer==="owner"}
                openReview={openReview}
                roles={state.roles ?? []}
                workMode={effectiveWorkMode}
                outline={outline}
                readOnly={isRestoredReadOnly}
                plans={conversationPlans}
                developmentRounds={conversationDevRounds}
                directBuilds={directBuilds}
                onMentionRole={handleMentionRole}
                onOpenMembers={(opener) => openSettingsFrom(opener, { taskId: "", tab: "members" })}
                onOpenTasks={() => openBoard("tasks")}
              />
            )}
          </div>
        </div>

        {showDrawerInspector && (
          <InspectorDrawer onClose={() => setMobileInspectorOpen(false)}>
              <StudioInspector
                scope={timeline.scope}
                work={conversationWork}
                onWork={item => { setMobileInspectorOpen(false); openWork(item); }}
                canReview={viewer==="owner"}
                openReview={openReview}
                roles={state.roles ?? []}
                workMode={effectiveWorkMode}
                outline={outline}
                drawer
                readOnly={isRestoredReadOnly}
                plans={conversationPlans}
                developmentRounds={conversationDevRounds}
                directBuilds={directBuilds}
                onMentionRole={(role) => {
                  handleMentionRole(role);
                  setMobileInspectorOpen(false);
                }}
                onOpenMembers={(opener) => {
                  setMobileInspectorOpen(false);
                  openSettingsFrom(opener, { taskId: "", tab: "members" });
                }}
                onOpenTasks={(opener) => {
                  setMobileInspectorOpen(false);
                  openBoard("tasks");
                }}
                onHandoff={waitingForConversation ? undefined : () => {
                  setMobileInspectorOpen(false);
                  openHandoffDialog();
                }}
              />
          </InspectorDrawer>
        )}
      </div>
      {isBound && draftMessage && planEdit && <PlanDraftDialog message={draftMessage} edit={planEdit}
        binding={state.workspaceBinding} post={api.postJson}
        projectRoot={state.workspaceBinding?.root ?? ""}
        tasks={revision?.taskId ? (state.graph?.nodes ?? []).filter(n => n.kind === "task" && n.id === revision.taskId) : taskOptions}
        revision={revision}
        preview={<ExecutionPreview status={planReadiness} accessIssue={planPrivacy}
          onConfigure={opener => openSettingsFrom(opener, {taskId:"", tab:"members"})}/>}
        suspended={settings}
        configured={planReadiness.configured}
        canReview={planReadiness.ready && !planPrivacy}
        suggestedTaskId={draftTaskId ?? state.graph?.messageBindings?.[draftMessage.id]?.taskId}
        onRefreshReview={() => setReview(current => current && current === review ? { ...current, refreshKey: crypto.randomUUID() } : current)}
        onClose={(fields, error) => {
          if (currentPlanEdit.current !== planEdit) return;
          currentPlanEdit.current = undefined;
          if (fields && viewerRef.current === "owner" && planEdit.scope === bindingKey(bindingRef.current)) {
            rememberPlanEdit(planEdits.current, planEdit, fields, error ?? "");
          }
          setPlanEdit(undefined);
          setDraftMessage(null);
          setRevision(undefined);
          setDraftTaskId(undefined);
        }} onSave={saveChatPlan} />}
      {isBound && handoffDraft && currentConversation && (
        <HandoffDialog
          fromConversation={currentConversation}
          otherConversations={conversations.filter((c) => c.id !== currentConversation.id)}
          initialContent={handoffDraft.content}
          sources={handoffDraft.sources}
          sourceMessageIds={handoffDraft.sourceMessageIds}
          tasks={taskOptions.filter(t => {
            if (!handoffDraft.single) return true;
            const bound = state.graph?.messageBindings?.[handoffDraft.sourceMessageIds?.[0] ?? ""]?.taskId;
            return !bound || bound === t.id;
          })}
          digestForTask={async (id, signal) => {
            if (handoffDraft.single) return handoffDraft;
            const result = await readTaskMessages(id, signal, undefined, 6);
            return taskDigest(result.messages, state.roles ?? []);
          }}
          suggestedTaskId={handoffDraft.sourceMessageIds?.length === 1
            ? state.graph?.messageBindings?.[handoffDraft.sourceMessageIds[0]]?.taskId : undefined}
          onClose={() => setHandoffDraft(null)}
          onSubmit={submitHandoffAction}
        />
      )}
      {historyTaskId && taskLabels.has(historyTaskId) && chatVisible && !waitingForConversation &&
        <TaskMessages key={JSON.stringify([timeline.scope, historyTaskId])}
          taskId={historyTaskId} label={taskLabels.get(historyTaskId)!} roles={state.roles ?? []}
          read={readTaskPage}
          jump={jumpToMessage} busy={!!timeline.paging.busy}
          onClose={() => setHistoryTaskId(undefined)} />}
      {shortcutHelpOpen && <ShortcutHelpDialog onClose={() => setShortcutHelpOpen(false)} />}
      {settings && (
        <GroupSettings
          key={JSON.stringify([bindingKey(state.workspaceBinding), viewer])}
          refreshFailed={Boolean(loadError)}
          token={token}
          initialTab={settingsTab}
          queueBlocker={queueBlocker}
          showAssignments={showAssignments}
          connectionTarget={connectionTarget}
          hasModalAbove={(!isDesktopViewport && navOpen) || shortcutHelpOpen || Boolean(handoffDraft)}
          showTechnicalDetails={showTechnicalDetails}
          onShowTechnicalDetails={setShowTechnicalDetails}
          themePreference={themePreference}
          onThemeChange={setTheme}
          state={{ ...state, graph: loadedViewer === viewer ? progressGraph : undefined }}
          viewer={viewer}
          onViewer={changeViewer}
          roundTask={roundTask}
          onRoundTask={setRoundTask}
          currentTaskIds={[...activeTaskIds]}
          onJumpConversation={id => { closeSettings(); selectConversationAction(id); }}
          selectedTaskId={selectedTaskId}
          selectedRoundId={selectedRoundId}
          onSelectTask={setSelectedTaskId}
          onSelectRound={setSelectedRoundId}
          onFetchRoundSummary={fetchRoundSummary}
          runTask={runTask}
          onRunTask={setRunTask}
          runRound={runRound}
          onRunRound={setRunRound}
          ack={ack}
          onAck={setAck}
          locator={locator}
          onLocatorChange={updateLocator}
          backupBusy={backupBusy}
          backupStatus={backupStatus}
          restoreStatus={restoreStatus}
          onAddRole={addRole}
          onUpdateRoleConfig={updateRoleConfig}
          onDeleteRole={deleteRoleAction}
          backendCapabilities={backendCapabilities}
          modelCredentials={modelCredentials}
          credentialsBusy={credentialsBusy}
          credentialsMessage={credentialsMessage}
          probeResults={probeResults}
          probeBusy={probeBusy}
          onSaveCredential={saveCredentialAction}
          onClearCredential={clearCredentialAction}
          onProbeBackends={probeBackendsAction}
          onCreateTask={createTask}
          onCreateRound={createRound}
          onStartRun={startRun}
          onCancelRun={cancelRun}
          onCreateBackup={(dest) => createBackupAction(false, dest)}
          onCreateNewBackup={(dest) => createBackupAction(true, dest)}
          onVerifyBackup={verifyBackupAction}
          onRecoverBackup={recoverBackupAction}
          onCreateRestore={createRestoreAction}
          onRecoverRestore={recoverRestoreAction}
          onOpenRestored={openRestoredAction}
          onReturnOriginal={returnOriginalAction}
          onSelectRun={(id) => { setSelectedRun(id); setRunLogs(""); }}
          onClose={closeSettings}
          spaceSnapshot={spaceSnapshot}
          spaceSelectedIds={spaceSelectedIds}
          onToggleSpaceResource={toggleSpaceResource}
          spacePlan={spacePlan}
          spaceResult={spaceResult}
          spaceStatus={spaceStatus}
          spaceBusy={spaceBusy}
          spaceRecovery={spaceRecovery}
          selectedRecoveryOpId={selectedRecoveryOpId}
          onSelectRecoveryOp={setSelectedRecoveryOpId}
          onRefreshSpace={refreshSpace}
          onReleaseConsumer={releaseConsumerAction}
          onPlanSpaceCleanup={planSpaceCleanupAction}
          onExecuteSpaceCleanup={executeSpaceCleanupAction}
          onRecoverSpaceCleanup={recoverSpaceCleanupAction}
          onOneClickSpaceCleanup={oneClickSpaceCleanupAction}
          queueTask={queueTask}
          onQueueTask={setQueueTask}
          queueRound={queueRound}
          onQueueRound={setQueueRound}
          queueBusy={queueBusy}
          queueStatus={queueStatus}
          onEnqueueJob={enqueueJob}
          onStartNextQueue={startNextQueue}
          onCancelQueueJob={cancelQueueJob}
          onRecoverQueueJob={recoverQueueJob}
          onAcknowledgeQueueJob={acknowledgeQueueJob}
          codexBusy={codexBusy}
          codexStatusMessage={codexStatusMessage}
          onCheckCodex={checkCodex}
          onSubmitCodexTask={submitCodexTask}
          onDecideApproval={decideApproval}
          onCloseAgentSession={closeAgentSession}
          collabBusy={collabBusy}
          collabStatusMessage={collabStatusMessage}
          contextDeliveries={contextDeliveries}
          memberRuntime={memberRuntime}
          onPrepareMembers={prepareMembersAction}
          onRebuildMember={rebuildMemberAction}
          onSaveCollabConfig={saveCollabConfig}
          onCreateDiscussion={createDiscussionAction}
          onStartDiscussion={startDiscussionAction}
          onResumeDiscussion={resumeDiscussionAction}
          onCancelDiscussion={cancelDiscussionAction}
          onCreatePlan={createPlanAction}
          onReviewPlan={reviewPlanAction}
          onCreateKnowledge={createKnowledgeAction}
          onConfirmKnowledge={confirmKnowledgeAction}
          onInvalidateKnowledge={invalidateKnowledgeAction}
          onCloseDevelopmentRound={closeDevelopmentRoundAction}
          onRecoverDevelopmentRoundClosure={recoverDevelopmentRoundClosureAction}
        />
      )}
    </main>
    </ConversationOverlay.Provider>
  );
}
