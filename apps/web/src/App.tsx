import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChatComposer, type ComposerMessage } from "./components/ChatComposer.tsx";
import { AtelierLogo, BuildIcon, FolderIcon, MenuIcon, MoonIcon, PanelRightIcon, SettingsIcon, SunIcon } from "./components/Icons.tsx";
import { StudioInspector } from "./components/StudioInspector.tsx";
import { PlanDraftDialog, type ChatPlanDraft } from "./components/PlanDraftDialog.tsx";
import { HandoffDialog, type HandoffSubmitPayload } from "./components/HandoffDialog.tsx";
import { ShortcutHelpDialog } from "./components/ShortcutHelpDialog.tsx";
import { ChatTimeline, type PendingTimelineMessage, type TimelineMessage } from "./components/ChatTimeline.tsx";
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
  clearDesktopCredential,
  formatShortcut,
  getDesktopCredentialsStatus,
  installDesktopDraftFlushBridge,
  isDesktopPlatform,
  listDesktopRecentProjects,
  pickNativeDirectory,
  recordDesktopRecentProject,
  saveDesktopCredential,
  syncDesktopTitleBarTheme,
  type RecentProjectItem,
} from "./platform.ts";
import { connectSse } from "./sse.ts";
import { createApiClient } from "./api.ts";
import { useTheme } from "./theme.ts";
import type {
  Attachment,
  BackendProbeTarget,
  ContextDeliveryProjectionItem,
  ConversationItem,
  Message,
  ModelApiBackendId,
  Role,
  Run,
  State,
  WorkspaceBinding,
} from "./types.ts";
import {
  GroupSettings,
  providerStatusLabel,
  resolveSpaceRecoveryState,
  type AgentApprovalSummary,
  type AgentRequestSummary,
  type AgentSessionSummary,
  type BackendCapabilityItem,
  type BackendProbeResultItem,
  type BackupRestoreLocator,
  type CodexStatusSummary,
  type DiscussionSummary,
  type KnowledgeSummary,
  type MemberRuntimeSnapshotSummary,
  type ModelApiCredentialView,
  type QueueJob,
  type SettingsTabId,
  type SpaceExecutionResult,
  type SpacePlan,
  type SpaceSnapshot,
} from "./components/GroupSettings.tsx";

export type { ContextDeliveryProjectionItem } from "./types.ts";

export type WorkMode = "plan" | "build";

interface PendingMessage extends PendingTimelineMessage {
  payload: ComposerMessage;
  requestId: string;
}

const tokenKey = "pa_token";
const locatorKey = "pa_backup_restore_locator";
const workModeKey = "pa_work_mode";
const inspectorOpenKey = "pao-inspector-open-v2";

function loadInitialInspectorOpen(): boolean {
  try {
    const saved = localStorage.getItem(inspectorOpenKey);
    if (saved === "1" || saved === "true") return true;
  } catch {
    // ignore storage errors
  }
  return false;
}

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

function bindingKey(binding?: WorkspaceBinding | null): string {
  if (!binding) return "";
  return `${binding.epoch}:${binding.instanceId}:${binding.projectId}:${binding.workspaceMode}`;
}

function buildHandoffDigest(
  messages: Message[],
  roles: Role[],
): { content: string; sourceMessageIds: string[] } {
  const recent = messages.slice(-6);
  if (recent.length === 0) {
    return { content: "", sourceMessageIds: [] };
  }
  if (recent.length === 1) {
    return { content: recent[0].body, sourceMessageIds: [recent[0].id] };
  }
  const content = recent
    .map((msg) => {
      const role = msg.roleId ? roles.find((r) => r.id === msg.roleId) : undefined;
      const speaker =
        msg.author === "user" || msg.author === "owner"
          ? "用户"
          : msg.author === "system"
            ? "系统"
            : role?.name ?? msg.author ?? "成员";
      return `【${speaker}】\n${msg.body}`;
    })
    .join("\n\n");
  return { content, sourceMessageIds: recent.map((m) => m.id) };
}

export function App() {
  const { preference: themePreference, resolved: theme, setTheme, toggleTheme } = useTheme();
  const desktopMode = isDesktopPlatform();
  const [token, setToken] = useState(() => (desktopMode ? "" : localStorage.getItem(tokenKey) ?? ""));
  const [tokenInput, setTokenInput] = useState(token);
  const [desktopBootstrapping, setDesktopBootstrapping] = useState(desktopMode);
  const [navOpen, setNavOpen] = useState(false);
  const [navSearchFocusSeq, setNavSearchFocusSeq] = useState(0);
  const [isDesktopViewport, setIsDesktopViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 960 : true,
  );
  const [isWideViewport, setIsWideViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1280 : true,
  );
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => loadInitialInspectorOpen());
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const toggleInspector = useCallback(() => {
    if (isWideViewport) {
      setInspectorOpen((prev) => {
        const next = !prev;
        try {
          localStorage.setItem(inspectorOpenKey, next ? "1" : "0");
        } catch {
          // ignore storage errors
        }
        return next;
      });
    } else {
      setMobileInspectorOpen((prev) => !prev);
    }
  }, [isWideViewport]);
  const [bindingBusy, setBindingBusy] = useState(false);
  const autoOpenTriedRef = useRef(false);
  const pairInFlightRef = useRef<Promise<{ ok: true; token: string } | { ok: false; error: string }> | null>(null);
  const projectPathInputRef = useRef<HTMLInputElement | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>("members");
  const [recentProjects, setRecentProjects] = useState<RecentProjectItem[]>([]);
  const [desktopCorruptWarning, setDesktopCorruptWarning] = useState<string | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState(false);
  const [viewer, setViewer] = useState("owner");
  const [projectPath, setProjectPath] = useState("");
  const [projectName, setProjectName] = useState("我的个人项目");
  const [pendingMessages, setPendingMessages] = useState<PendingMessage[]>([]);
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
  const loadSeq = useRef(0);
  const loadInFlightRef = useRef(false);
  const loadPendingRef = useRef(false);
  const viewerRef = useRef("owner");
  const selectedRef = useRef("");
  const runSeq = useRef(0);
  const spaceSeq = useRef(0);
  const queueSeq = useRef(0);
  const queueInFlightRef = useRef(false);
  const queuePendingRef = useRef(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [loadedViewer, setLoadedViewer] = useState("owner");
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const api = useMemo(() => createApiClient(() => tokenRef.current), []);
  const bindingRef = useRef<WorkspaceBinding | null>(null);
  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);
  const [workMode, setWorkMode] = useState<WorkMode>(() => loadInitialWorkMode());
  const [activeConversationId, setActiveConversationId] = useState<string | undefined>(undefined);
  const activeConversationIdRef = useRef<string | undefined>(undefined);
  const [handoffDraft, setHandoffDraft] = useState<{
    content: string;
    sourceMessageIds?: string[];
  } | null>(null);
  const [starterPrompt, setStarterPrompt] = useState<{ text: string; seq: number } | null>(null);
  const [mentionInsert, setMentionInsert] = useState<{ roleId: string; roleName: string; seq: number } | null>(null);
  const handleMentionRole = useCallback((role: { id: string; name: string }) => {
    setMentionInsert((prev) => ({
      roleId: role.id,
      roleName: role.name,
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, []);
  const chatPlanTaskRef = useRef<{ requestId: string; title: string } | null>(null);
  const [draftMessage, setDraftMessage] = useState<TimelineMessage | null>(null);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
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
  ) => {
    if (!activeToken || role !== viewerRef.current || activeToken !== tokenRef.current) return;
    const seq = ++loadSeq.current;
    try {
      const payload = await api.fetchState(role, activeToken, conversationId);
      if (seq !== loadSeq.current || viewerRef.current !== role || tokenRef.current !== activeToken) return;
      const prevKey = bindingKey(bindingRef.current);
      const nextKey = bindingKey(payload.workspaceBinding ?? null);
      bindingRef.current = payload.workspaceBinding ?? null;
      if (prevKey !== nextKey) {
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
        const resolvedConvId = payload.activeConversationId ?? payload.conversations?.[0]?.id ?? undefined;
        if (resolvedConvId !== activeConversationIdRef.current) {
          activeConversationIdRef.current = resolvedConvId;
          setActiveConversationId(resolvedConvId);
        }
      } else {
        activeConversationIdRef.current = undefined;
        setActiveConversationId(undefined);
      }
      setState(payload);
      setLoadedViewer(role);
      if (payload.bound) {
        void api.fetchContextDeliveries(role, payload.workspaceBinding, activeToken).then((delData) => {
          if (!delData) return;
          if (seq !== loadSeq.current || bindingKey(bindingRef.current) !== nextKey || viewerRef.current !== role) {
            return;
          }
          setContextDeliveries({
            available: delData.available !== false,
            items: Array.isArray(delData.items) ? delData.items : [],
          });
        });
        void api.fetchMemberRuntime(payload.workspaceBinding, activeToken).then((rtData) => {
          if (!rtData) return;
          if (seq !== loadSeq.current || bindingKey(bindingRef.current) !== nextKey || viewerRef.current !== role) {
            return;
          }
          setMemberRuntime(rtData);
        });
      } else {
        setContextDeliveries({ available: true, items: [] });
        setMemberRuntime(null);
      }
      if (payload.bound) {
        if (payload.workspaceMode === "read-write" && payload.workspaceBinding?.root) {
          updateLocator({ originalRoot: payload.workspaceBinding.root });
          if (desktopMode) {
            void recordDesktopRecentProject({
              path: payload.workspaceBinding.root,
              projectId: payload.workspace?.projectId ?? null,
              name: payload.workspace?.name,
            }).then(() =>
              listDesktopRecentProjects().then((r) => {
                setRecentProjects(r.items);
                if (r.corrupted) setDesktopCorruptWarning(`桌面状态文件已损坏（${r.corruptReason ?? "格式错误"}），已保留原文件。`);
              }),
            );
          }
        } else if (payload.workspaceMode === "restored-read-only" && payload.restoreInfo) {
          updateLocator({
            originalRoot: payload.restoreInfo.sourceRoot,
            lastRestoredTarget: payload.restoreInfo.targetRoot,
          });
        }
      }
      setError("");
    } catch (reason) {
      if (seq !== loadSeq.current || viewerRef.current !== role || tokenRef.current !== activeToken) return;
      setError(reason instanceof Error ? reason.message : "加载失败");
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
    const update = () => setIsDesktopViewport(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 1280px)");
    const update = () => setIsWideViewport(mq.matches);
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
                  await api.postJson("/api/workspace", {
                    path: firstRecent.path,
                    name: derivedName,
                  });
                  if (active) {
                    activeConversationIdRef.current = undefined;
                    setActiveConversationId(undefined);
                    await load(boot.sessionToken, viewerRef.current, undefined);
                  }
                } catch {
                  // Silently fall back to unbound workbench if the recent directory no longer exists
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
    toggleNav: () => void;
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

      if (!event.shiftKey && key === "k") {
        event.preventDefault();
        handlers.toggleNav();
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

  useEffect(() => {
    if (!isBoundWorkspace) return;
    const handleOnline = () => {
      const activeToken = tokenRef.current;
      if (!activeToken || !bindingRef.current) return;
      void load(activeToken, viewerRef.current);
    };
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("online", handleOnline);
    };
  }, [isBoundWorkspace, token, state?.workspaceBinding?.epoch, state?.workspaceBinding?.projectId]);

  const hasActiveQueueJob = Boolean(
    state?.bound &&
      (state.queue ?? []).some((job) => job.state === "starting" || job.state === "running"),
  );

  const hasActiveCollaboration = Boolean(
    state?.bound &&
      ((state.collaboration?.discussions ?? []).some((d) => d.state === "running") ||
        (state.collaboration?.plans ?? []).some((p) => p.state === "review_pending") ||
        (state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).some(
          (dr) => resolveDevRoundDisplayStatus(dr, state.queue).isActivelyRunning,
        )),
  );

  const requestLoad = () => {
    const activeToken = tokenRef.current;
    if (!activeToken) return;
    if (loadInFlightRef.current) {
      loadPendingRef.current = true;
      return;
    }
    loadInFlightRef.current = true;
    void load(activeToken, viewerRef.current).finally(() => {
      loadInFlightRef.current = false;
      if (loadPendingRef.current) {
        loadPendingRef.current = false;
        requestLoad();
      }
    });
  };

  const refreshQueue = async () => {
    const activeToken = tokenRef.current;
    const currentBinding = bindingRef.current;
    if (!activeToken || !currentBinding) return;
    const expectedKey = bindingKey(currentBinding);
    const generation = queueSeq.current;
    try {
      const snapshot = await api.fetchQueue(activeToken);
      if (!snapshot) return;
      const { queue: latest, agentApprovals: latestApprovals, agentSessions: latestSessions, codexStatus: latestCodex } = snapshot;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) {
        return;
      }
      setState((previous) => (previous ? {
        ...previous,
        queue: latest,
        ...(latestApprovals !== undefined ? { agentApprovals: latestApprovals } : {}),
        ...(latestSessions !== undefined ? { agentSessions: latestSessions } : {}),
        ...(latestCodex !== undefined ? { codexStatus: latestCodex } : {}),
      } : previous));
      if (!latest.some((job) => job.state === "starting" || job.state === "running")) {
        requestLoad();
      }
    } catch {
      // transient refresh error ignored
    }
  };

  const requestRefreshQueue = () => {
    if (!tokenRef.current || !bindingRef.current) return;
    if (queueInFlightRef.current) {
      queuePendingRef.current = true;
      return;
    }
    queueInFlightRef.current = true;
    void refreshQueue().finally(() => {
      queueInFlightRef.current = false;
      if (queuePendingRef.current) {
        queuePendingRef.current = false;
        requestRefreshQueue();
      }
    });
  };

  const requestLoadRef = useRef(requestLoad);
  requestLoadRef.current = requestLoad;
  const requestRefreshQueueRef = useRef(requestRefreshQueue);
  requestRefreshQueueRef.current = requestRefreshQueue;

  useEffect(() => {
    if (!token) {
      setSseConnected(false);
      return;
    }
    let seenReady = false;
    const disconnect = connectSse({
      token,
      onStatusChange: (connected) => {
        setSseConnected(connected);
      },
      onEvent: (frame) => {
        if (frame.event === "ready") {
          if (seenReady) {
            requestLoadRef.current();
          }
          seenReady = true;
          return;
        }
        if (frame.event === "queue-changed") {
          requestRefreshQueueRef.current();
          return;
        }
        if (frame.event === "state-changed") {
          requestLoadRef.current();
        }
      },
    });
    return () => {
      disconnect();
    };
  }, [token]);

  const refreshCapabilitiesAndCredentials = useCallback(async (activeToken = tokenRef.current) => {
    if (!activeToken) return;
    const [backends, credentials, desktopRes] = await Promise.all([
      api.fetchBackendCapabilities(activeToken),
      api.fetchBackendCredentials(activeToken),
      desktopMode ? getDesktopCredentialsStatus().catch(() => null) : Promise.resolve(null),
    ]);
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
    if (!token) return;
    void refreshCapabilitiesAndCredentials(token);
  }, [token, settings, state?.bound, state?.workspaceBinding?.projectId, refreshCapabilitiesAndCredentials]);

  const saveCredentialAction = async (input: {
    backend: ModelApiBackendId;
    apiKey?: string;
    baseUrl?: string | null;
  }): Promise<boolean> => {
    if (!token) return false;
    setCredentialsBusy(true);
    setCredentialsMessage("");
    try {
      let desktopNotice = "";
      if (desktopMode) {
        const deskRes = await saveDesktopCredential(input);
        if (!deskRes.ok) {
          desktopNotice = deskRes.message
            ? `（未能持久化到桌面加密存储：${deskRes.message}；已仅应用到本次会话）`
            : "（未能持久化到桌面加密存储，已仅应用到本次会话）";
        }
      }
      const res = await api.saveBackendCredential(input);
      if (!res.ok) {
        setCredentialsMessage(`保存失败：${res.error ?? `HTTP ${res.status}`}`);
        return false;
      }
      if (res.backends) {
        setBackendCapabilities(res.backends);
      }
      await refreshCapabilitiesAndCredentials(token);
      setCredentialsMessage(
        `${input.backend === "openai-api" ? "OpenAI API" : "DeepSeek API"} 凭据已更新并立即生效${desktopNotice}`,
      );
      return true;
    } catch (err) {
      setCredentialsMessage(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setCredentialsBusy(false);
    }
  };

  const clearCredentialAction = async (backend: ModelApiBackendId): Promise<void> => {
    if (!token) return;
    setCredentialsBusy(true);
    setCredentialsMessage("");
    try {
      if (desktopMode) {
        await clearDesktopCredential(backend).catch(() => undefined);
      }
      const res = await api.clearBackendCredential(backend);
      if (!res.ok) {
        setCredentialsMessage(`清除失败：${res.error ?? `HTTP ${res.status}`}`);
        return;
      }
      if (res.backends) {
        setBackendCapabilities(res.backends);
      }
      await refreshCapabilitiesAndCredentials(token);
      setCredentialsMessage(`${backend === "openai-api" ? "OpenAI API" : "DeepSeek API"} 已清除`);
    } catch (err) {
      setCredentialsMessage(`清除失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCredentialsBusy(false);
    }
  };

  const probeBackendsAction = async (backend: BackendProbeTarget = "all"): Promise<void> => {
    if (!token) return;
    setProbeBusy(true);
    try {
      const res = await api.probeBackend(backend);
      if (!res.ok) {
        setCredentialsMessage(`探测失败：${res.error ?? `HTTP ${res.status}`}`);
        return;
      }
      if (res.results) {
        setProbeResults((prev) => ({ ...prev, ...res.results }));
      }
      if (res.backends) {
        setBackendCapabilities(res.backends);
      }
    } catch (err) {
      setCredentialsMessage(`探测失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProbeBusy(false);
    }
  };

  useEffect(() => {
    if (!token || sseConnected || !state?.workspaceBinding) return;
    if (!hasActiveQueueJob && !hasActiveCollaboration) return;
    const timer = setInterval(() => {
      if (hasActiveQueueJob) {
        requestRefreshQueueRef.current();
      }
      if (hasActiveCollaboration) {
        requestLoadRef.current();
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [
    token,
    sseConnected,
    hasActiveQueueJob,
    hasActiveCollaboration,
    state?.workspaceBinding?.epoch,
    state?.workspaceBinding?.projectId,
  ]);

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

  const post = (path: string, payload: unknown) => api.postJson(path, payload);

  const bind = async (overridePath?: string, overrideName?: string) => {
    setBindingBusy(true);
    try {
      const targetPath = overridePath ?? projectPath;
      const derivedName = overridePath
        ? (overrideName?.trim() || targetPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || projectName)
        : (overrideName ?? projectName);
      await post("/api/workspace", {
        path: targetPath,
        name: derivedName,
      });
      activeConversationIdRef.current = undefined;
      setActiveConversationId(undefined);
      setHandoffDraft(null);
      await load(tokenRef.current, viewerRef.current, undefined);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "绑定失败";
      setError(message);
      throw new Error(message);
    } finally {
      setBindingBusy(false);
    }
  };

  const send = async (message: ComposerMessage, requestId: string) => {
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
      payload: message,
      requestId,
    };
    setPendingMessages((prev) => [...prev, pendingItem]);
    try {
      const sendMode: WorkMode = state?.workspaceMode === "restored-read-only" ? "plan" : workMode;
      const result = await post("/api/messages", {
        roleId: message.roleId ?? null,
        author: "user",
        body: message.body,
        mentions: message.mentions,
        requestId,
        attachments: message.attachments,
        mode: sendMode,
        autoDispatch: true,
        ...(targetConversationId && targetConversationId !== "default"
          ? { conversationId: targetConversationId }
          : activeConversationIdRef.current
            ? { conversationId: activeConversationIdRef.current }
            : {}),
      }) as { dispatch?: { status?: string; mode?: string; reason?: string } };
      await load();
      setPendingMessages((prev) => prev.filter((item) => item.tempId !== tempId));
      return {
        saved: true,
        notice:
          result.dispatch?.status === "blocked"
            ? `消息已保存，暂未投递：${result.dispatch.reason ?? "请检查成员连接与协作配置"}`
            : "",
      };
    } catch (reason) {
      const errMsg = reason instanceof Error ? reason.message : "发送失败";
      setPendingMessages((prev) =>
        prev.map((item) => (item.tempId === tempId ? { ...item, status: "failed", error: errMsg } : item)),
      );
      return false;
    }
  };

  const retryPendingMessage = (tempId: string) => {
    const target = pendingMessages.find((item) => item.tempId === tempId);
    if (!target || target.status === "sending") return;
    setPendingMessages((prev) =>
      prev.map((item) => (item.tempId === tempId ? { ...item, status: "sending", error: undefined } : item)),
    );
    const sendMode: WorkMode = state?.workspaceMode === "restored-read-only" ? "plan" : workMode;
    void post("/api/messages", {
      roleId: target.payload.roleId ?? null,
      author: "user",
      body: target.payload.body,
      mentions: target.payload.mentions,
      requestId: target.requestId,
      attachments: target.payload.attachments,
      mode: sendMode,
      autoDispatch: true,
      ...(target.conversationId && target.conversationId !== "default"
        ? { conversationId: target.conversationId }
        : activeConversationIdRef.current
          ? { conversationId: activeConversationIdRef.current }
          : {}),
    })
      .then(async () => {
        await load();
        setPendingMessages((prev) => prev.filter((item) => item.tempId !== tempId));
      })
      .catch((reason) => {
        const errMsg = reason instanceof Error ? reason.message : "发送失败";
        setPendingMessages((prev) =>
          prev.map((item) => (item.tempId === tempId ? { ...item, status: "failed", error: errMsg } : item)),
        );
      });
  };

  const dismissPendingMessage = (tempId: string) => {
    setPendingMessages((prev) => prev.filter((item) => item.tempId !== tempId));
  };

  const applyDirectBuildAction = async (build: { id: string }) => {
    setBusyDirectBuildId(build.id);
    setError("");
    try {
      await post(`/api/direct-builds/${encodeURIComponent(build.id)}/apply`, {});
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "应用改动失败");
    } finally {
      setBusyDirectBuildId((current) => (current === build.id ? null : current));
    }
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

  const addRole = async (name: string, kind: string, agentConfig: string, model?: string, effort?: string) => {
    try {
      await post("/api/roles", {
        name,
        kind,
        agentConfig,
        ...(agentConfig !== "none" ? { backend: agentConfig } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "添加角色失败"); }
  };
  const updateRoleConfig = async (
    roleId: string,
    config: { backend: string; provider?: string | null; model?: string | null; effort?: string | null },
  ) => {
    try {
      await post(`/api/roles/${encodeURIComponent(roleId)}/config`, config);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "更新角色配置失败");
    }
  };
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
    try {
      const payload: Record<string, unknown> = { title, requestId: crypto.randomUUID() };
      if (dependsOnTaskIds && dependsOnTaskIds.length > 0) {
        payload.dependsOnTaskIds = dependsOnTaskIds;
      }
      await post("/api/tasks", payload);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "创建任务失败");
    }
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
    try { await post("/api/rounds", { taskId, title, requestId: crypto.randomUUID() }); await load(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "创建 round 失败"); }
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
      setError(msg);
      await load();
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
    if (!state?.workspace || !state.workspaceBinding || viewer !== "owner" || isRestoredReadOnly) {
      throw new Error("请在项目拥有者视角中创建方案");
    }
    chatPlanTaskRef.current ??= { requestId: draft.requestId, title: draft.title };
    const taskInput = chatPlanTaskRef.current;
    const task = await post("/api/tasks", { title: taskInput.title, requestId: `${taskInput.requestId}-task` }) as { id: string };
    const round = await post("/api/rounds", { taskId: task.id, title: taskInput.title, requestId: `${taskInput.requestId}-round` }) as { id: string };
    const inputs = [...new Set([...draft.paths.filter(p => p.operation !== "add").map(p => p.path), ...draft.references])];
    const candidate = await post("/api/candidates", {
      projectId: state.workspace.projectId, taskId: task.id, roundId: round.id,
      operationId: `${draft.requestId}-candidate`, inputs, exclusions: [],
    }) as { candidateId: string };
    let latest: State;
    try {
      latest = await api.fetchState("owner", token);
    } catch {
      throw new Error("读取方案文件信息失败，请重试");
    }
    const hashes = latest.candidates?.find(c => c.candidateId === candidate.candidateId)?.inputHashes;
    if (!hashes?.length) throw new Error("未找到可用参考文件，请检查文件范围");
    await post("/api/collaboration/plans", {
      workspaceBinding: state.workspaceBinding, requestId: `${draft.requestId}-plan`,
      taskId: task.id, roundId: round.id, candidateId: candidate.candidateId,
      title: draft.title, body: draft.body, paths: draft.paths, inputs: hashes,
      acceptance: draft.acceptance.map((assertion, i) => ({ id: `A${i+1}`, assertion })),
      visibility: draft.visibility,
    });
    await load();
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

  const reviewPlanAction = (plan: PlanSummary) =>
    runCollabAction("提交独立审核", async () => {
      await post(`/api/collaboration/plans/${encodeURIComponent(plan.planId)}/review`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        version: plan.version,
        fingerprint: plan.fingerprint,
        maxTurns: 1,
      });
    });

  const decidePlanAction = (plan: PlanSummary, decision: "approve" | "reject", reason?: string) =>
    runCollabAction(decision === "approve" ? "批准方案" : "驳回方案", async () => {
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

  const freezeAndDispatchPlanAction = (plan: PlanSummary) =>
    runCollabAction("冻结并下发开发轮次", async () => {
      const frozen = await post("/api/development/rounds", {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        planId: plan.planId,
        version: plan.version,
        fingerprint: plan.fingerprint,
        viewerRoleId: viewerRef.current,
      }) as DevelopmentRoundSummary;
      await post(`/api/development/rounds/${encodeURIComponent(frozen.id)}/dispatch`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision: frozen.revision,
        manifestHash: frozen.manifestHash,
        viewerRoleId: viewerRef.current,
      });
    });

  const dispatchDevelopmentRoundAction = (round: DevelopmentRoundSummary) =>
    runCollabAction("下发实施", async () => {
      await post(`/api/development/rounds/${encodeURIComponent(round.id)}/dispatch`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision: round.revision,
        manifestHash: round.manifestHash,
        viewerRoleId: viewerRef.current,
      });
    });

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
      await post(`/api/development/rounds/${encodeURIComponent(round.id)}/retry`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision: round.revision,
        manifestHash: round.manifestHash,
        viewerRoleId: viewerRef.current,
      });
    });

  const applyDevelopmentRoundAction = (round: DevelopmentRoundSummary) =>
    runCollabAction("确认回写", async () => {
      await post(`/api/development/rounds/${encodeURIComponent(round.id)}/apply`, {
        workspaceBinding: state?.workspaceBinding,
        requestId: crypto.randomUUID(),
        expectedRevision: round.revision,
        manifestHash: round.manifestHash,
        confirmed: true,
        viewerRoleId: viewerRef.current,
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

  const startNextQueue = async () => {
    if (!state?.workspaceBinding) return;
    const expectedKey = bindingKey(state.workspaceBinding);
    const generation = queueSeq.current;
    setQueueBusy(true);
    setQueueStatus("");
    try {
      const started = await post("/api/queue/start", {
        workspaceBinding: state.workspaceBinding,
      }) as QueueJob | null;
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      if (started?.runId) {
        setSelectedRun(started.runId);
        setRunLogs("");
      }
      setQueueStatus(started ? `已启动队列项 #${started.sequence} (${started.state})` : "队列为空");
      await load();
    } catch (reason) {
      if (queueSeq.current !== generation || bindingKey(bindingRef.current) !== expectedKey) return;
      const message = reason instanceof Error ? reason.message : "启动队列失败";
      setQueueStatus(message);
      setError(message);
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
      await post("/api/workspace", { path: target });
      setSelectedRun("");
      setRunLogs("");
      activeConversationIdRef.current = undefined;
      setActiveConversationId(undefined);
      setHandoffDraft(null);
      setRestoreStatus(`已打开恢复副本：${target}`);
      await load(tokenRef.current, viewerRef.current, undefined);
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
      await post("/api/workspace", { path: original });
      setSelectedRun("");
      setRunLogs("");
      activeConversationIdRef.current = undefined;
      setActiveConversationId(undefined);
      setHandoffDraft(null);
      setRestoreStatus(`已返回原工作区：${original}`);
      await load(tokenRef.current, viewerRef.current, undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "返回原工作区失败");
    } finally {
      setBackupBusy(false);
    }
  };

  const changeViewer = (value: string) => {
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
        setSpaceStatus(`继续清理后仍有待处理项，请再次重试`);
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
    if (!state?.workspace || !activeBinding) return;
    const expectedKey = bindingKey(activeBinding);
    const seq = ++spaceSeq.current;
    setSpaceBusy(true);
    setSpaceStatus("");
    try {
      const firstFetch = await api.fetchSpaceManage();
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      if (!firstFetch.ok) {
        setSpaceStatus("空间统计加载失败，请稍后重试");
        return;
      }
      let currentSnapshot = firstFetch.payload;
      setSpaceSnapshot(currentSnapshot);

      const nonCleaned = currentSnapshot.entries.filter((entry) => entry.presence !== "cleaned");
      if (nonCleaned.length === 0) {
        setSpaceStatus("当前暂无可安全清理的缓存");
        return;
      }

      let releasedAny = false;
      for (const entry of nonCleaned) {
        const activeConsumers = entry.consumers.filter((c) => c.state === "active");
        for (const consumer of activeConsumers) {
          try {
            await post("/api/storage/release", {
              workspaceBinding: activeBinding,
              projectId: state.workspace.projectId,
              operationId: makeOpId("rel"),
              resourceId: entry.resourceId,
              consumerId: consumer.consumerId,
              expectedLifecycleVersion: currentSnapshot.roundVersions?.[consumer.roundId] ?? 1,
            });
            releasedAny = true;
          } catch {
            // Skip references that cannot be safely released
          }
        }
      }

      if (releasedAny) {
        const refreshed = await api.fetchSpaceManage();
        if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
        if (refreshed.ok) {
          currentSnapshot = refreshed.payload;
          setSpaceSnapshot(currentSnapshot);
        }
      }

      const candidateIds = currentSnapshot.entries
        .filter((entry) => entry.presence !== "cleaned")
        .map((entry) => entry.resourceId);
      if (candidateIds.length === 0) {
        setSpaceStatus("当前暂无可安全清理的缓存");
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
      if (res.cleanedResourceIds.length > 0) {
        setSpaceStatus("清理完成");
      } else {
        setSpaceStatus("当前暂无可安全清理的缓存");
      }

      const finalFetch = await api.fetchSpaceManage();
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      if (finalFetch.ok) {
        setSpaceSnapshot(finalFetch.payload);
      }
      await load();
    } catch {
      if (spaceSeq.current !== seq || bindingKey(bindingRef.current) !== expectedKey) return;
      setSpaceStatus("清理未完成，请稍后重试");
    } finally {
      if (spaceSeq.current === seq) {
        setSpaceBusy(false);
      }
    }
  };

  const openSettingsFrom = useCallback(
    (opener: HTMLElement | null, target?: { taskId: string; roundId?: string; tab?: SettingsTabId }) => {
      settingsOpenerRef.current = opener ?? settingsBtnRef.current;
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
  }, []);

  const download = async (attachment: Attachment) => {
    const blob = await api.fetchAttachmentBlob(attachment.sha256, viewer);
    if (!blob) { setError("附件读取被拒绝或已损坏"); return; }
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = attachment.name; anchor.click();
    URL.revokeObjectURL(url);
  };

  if (desktopBootstrapping) {
    return (
      <main className="login">
        <div className="login-brand">
          <AtelierLogo size={28} />
          <h1>Atelier</h1>
        </div>
        <p>正在连接本地受控服务…</p>
      </main>
    );
  }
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
  const validRecentProjects = recentProjects.filter(
    (item) => Boolean(item && typeof item.path === "string" && item.path.trim()),
  );
  const isRestoredReadOnly = isBound && state.workspaceMode === "restored-read-only";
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
  const currentConversation: ConversationItem | null =
    conversations.find((c) => c.id === currentConversationId) ?? conversations[0] ?? null;
  const activeMessageCount = state.messages?.length ?? 0;
  const syncedConversations: ConversationItem[] = conversations.map((c) =>
    c.id === currentConversationId ? { ...c, messageCount: activeMessageCount } : c,
  );
  const effectiveWorkMode: WorkMode = isRestoredReadOnly ? "plan" : workMode;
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
    if (isRestoredReadOnly) return;
    syncLocalWorkMode(nextMode);
    if (state?.bound && currentConversationId) {
      setState((previous) =>
        previous && previous.bound && previous.conversations
          ? {
              ...previous,
              conversations: previous.conversations.map((c) =>
                c.id === currentConversationId ? { ...c, mode: nextMode } : c,
              ),
            }
          : previous,
      );
      void api.updateConversation(currentConversationId, { mode: nextMode }).catch(() => undefined);
    }
  };

  const selectConversationAction = (conversationId: string) => {
    if (conversationId === activeConversationIdRef.current) return;
    activeConversationIdRef.current = conversationId;
    setActiveConversationId(conversationId);
    const target = conversations.find((c) => c.id === conversationId);
    if (target) {
      syncLocalWorkMode(target.mode);
    }
    setConversationSwitching(true);
    void load(tokenRef.current, viewerRef.current, conversationId).finally(() => {
      if (activeConversationIdRef.current === conversationId) {
        setConversationSwitching(false);
      }
    });
  };

  const createConversationAction = async () => {
    const res = await api.createConversation({ mode: effectiveWorkMode });
    const conv = res.conversation;
    activeConversationIdRef.current = conv.id;
    setActiveConversationId(conv.id);
    syncLocalWorkMode(conv.mode);
    setConversationSwitching(true);
    try {
      await load(tokenRef.current, viewerRef.current, conv.id);
    } finally {
      if (activeConversationIdRef.current === conv.id) {
        setConversationSwitching(false);
      }
    }
  };

  const renameConversationAction = async (id: string, title: string) => {
    await api.renameConversation(id, title);
    await load();
  };

  const deleteConversationAction = async (id: string) => {
    const res = await api.deleteConversation(id);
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
    const res = await api.handoffConversation(fromId, payload);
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
  for (const plan of state.collaboration?.plans ?? []) {
    latestPlanById.set(plan.planId, plan);
  }
  const latestPlans = [...latestPlanById.values()];
  const developmentRounds = state.developmentRounds ?? state.collaboration?.developmentRounds ?? [];
  const hasConversationMessages = (state.messages?.length ?? 0) > 0;
  const activeMessageIds = new Set((state.messages ?? []).map((m) => m.id));
  const messageBindings = state.graph?.messageBindings ?? {};
  const activeTaskIds = new Set<string>();
  const otherConversationTaskIds = new Set<string>();
  for (const [msgId, binding] of Object.entries(messageBindings)) {
    if (!binding?.taskId) continue;
    if (activeMessageIds.has(msgId)) {
      activeTaskIds.add(binding.taskId);
    } else {
      otherConversationTaskIds.add(binding.taskId);
    }
  }
  const conversationPlans = !hasConversationMessages
    ? []
    : latestPlans.filter((plan) => {
        if (plan.sourceMessageId && activeMessageIds.has(plan.sourceMessageId)) {
          return true;
        }
        if (plan.taskId && activeTaskIds.has(plan.taskId)) {
          return true;
        }
        if (
          currentConversationId === "default" &&
          !plan.sourceMessageId &&
          (!plan.taskId || !otherConversationTaskIds.has(plan.taskId))
        ) {
          return true;
        }
        return false;
      });
  const conversationPlanIds = new Set(conversationPlans.map((p) => p.planId));
  const conversationDevRounds = !hasConversationMessages
    ? []
    : developmentRounds.filter(
        (dr) =>
          conversationPlanIds.has(dr.planId) ||
          Boolean(dr.taskId && activeTaskIds.has(dr.taskId)),
      );
  const discussions = !hasConversationMessages
    ? []
    : (state.collaboration?.discussions ?? []).filter(
        (d) => !d.triggerMessageId || activeMessageIds.has(d.triggerMessageId),
      );
  const pendingApprovalsCount = (state.agentApprovals ?? []).filter((a) => a.state === "pending").length;
  const activeDevelopmentRounds = conversationDevRounds.filter((dr) =>
    dr.state === "frozen" ||
    dr.state === "dispatched" ||
    dr.state === "running" ||
    dr.state === "submitted" ||
    dr.state === "verifying" ||
    dr.state === "verified" ||
    dr.state === "applying",
  );
  const approvedPlanReady = conversationPlans.find(
    (p) =>
      p.state === "approved" &&
      !conversationDevRounds.some((dr) => dr.planId === p.planId && dr.planVersion === p.version),
  );
  const activeBuildRound =
    activeDevelopmentRounds[activeDevelopmentRounds.length - 1] ??
    conversationDevRounds.find((dr) => dr.state === "failed" || dr.state === "apply_conflict") ??
    null;
  const viewerRole = viewer === "owner" ? null : state.roles?.find((r) => r.id === viewer);
  const viewerDisplayName =
    viewer === "owner" ? "群主" : viewerRole?.name ?? `未知成员#${viewer.slice(0, 6)}`;
  const hasBanner = Boolean(isRestoredReadOnly || error || desktopCorruptWarning || viewer !== "owner");
  const directBuilds = state.directBuilds ?? [];
  const hasActiveDirectBuild = directBuilds.some((b) => b.state === "running");
  const hasActiveWork = hasActiveQueueJob || hasActiveCollaboration || hasActiveDirectBuild;
  const sseTone = sseConnected ? "live" : hasActiveWork ? "reconnecting" : "idle";
  const sseTooltip = sseConnected ? "实时连接已就绪" : "正在重连…";
  const activeBuildRoundStatus = activeBuildRound
    ? resolveDevRoundDisplayStatus(activeBuildRound, state.queue)
    : null;
  const activeBuildRoundHasChildRetry = Boolean(
    activeBuildRound && conversationDevRounds.some((dr) => dr.parentRoundId === activeBuildRound.id),
  );
  const activeDiscussion = discussions.find((d) => d.state === "running");
  const reviewingPlan = conversationPlans.find((p) => p.state === "review_pending");
  const runningDevRound = conversationDevRounds.find(
    (dr) => resolveDevRoundDisplayStatus(dr, state.queue).isActivelyRunning,
  );
  const runningDevRoundStatus = runningDevRound
    ? resolveDevRoundDisplayStatus(runningDevRound, state.queue)
    : null;
  const isHostBusy = Boolean(
    hasActiveQueueJob ||
      hasActiveCollaboration ||
      hasActiveDirectBuild ||
      (state.runs ?? []).some((r) => r.state === "created" || r.state === "running"),
  );

  const buildActionStrip =
    effectiveWorkMode === "build" && !isRestoredReadOnly && (approvedPlanReady || activeBuildRound) ? (
      <div className="build-action-strip" role="region" aria-label="Build 模式快捷操作">
        <div className="build-action-strip-info">
          <BuildIcon size={14} className="build-strip-icon" />
          {approvedPlanReady ? (
            <span>
              <strong>Build 就绪</strong> · 方案「{approvedPlanReady.title}」已批准，可直接下发实施
            </span>
          ) : activeBuildRound && activeBuildRoundStatus ? (
            activeBuildRoundStatus.isDispatchedSucceeded ? (
              <span>
                <strong>Build 待验收</strong> · 开发轮次 v{activeBuildRound.version}（实施已完成）
              </span>
            ) : activeBuildRoundStatus.isDispatchedTerminalFailure ? (
              <span>
                <strong>Build 未完成</strong> · 开发轮次 v{activeBuildRound.version}（{activeBuildRoundStatus.label}）
              </span>
            ) : activeBuildRoundStatus.isActivelyRunning ? (
              <span>
                <strong>Build 进行中</strong> · 开发轮次 v{activeBuildRound.version}（{activeBuildRoundStatus.label}）
              </span>
            ) : activeBuildRound.state === "submitted" ? (
              <span>
                <strong>Build 待验收</strong> · 开发轮次 v{activeBuildRound.version}（{activeBuildRoundStatus.label}）
              </span>
            ) : activeBuildRound.state === "verified" ? (
              <span>
                <strong>Build 待回写</strong> · 开发轮次 v{activeBuildRound.version}（{activeBuildRoundStatus.label}）
              </span>
            ) : activeBuildRound.state === "frozen" ? (
              <span>
                <strong>Build 待下发</strong> · 开发轮次 v{activeBuildRound.version}（{activeBuildRoundStatus.label}）
              </span>
            ) : activeBuildRound.state === "failed" || activeBuildRound.state === "apply_conflict" ? (
              <span>
                <strong>Build 未完成</strong> · 开发轮次 v{activeBuildRound.version}（{activeBuildRoundStatus.label}）
              </span>
            ) : (
              <span>
                <strong>Build 状态</strong> · 开发轮次 v{activeBuildRound.version}（{activeBuildRoundStatus.label}）
              </span>
            )
          ) : null}
        </div>
        <div className="build-action-strip-actions">
          {approvedPlanReady && viewer === "owner" && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={collabBusy}
              onClick={() => void freezeAndDispatchPlanAction(approvedPlanReady)}
            >
              冻结并下发开发
            </button>
          )}
          {!approvedPlanReady && activeBuildRound?.state === "frozen" && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={collabBusy}
              onClick={() => void dispatchDevelopmentRoundAction(activeBuildRound)}
            >
              下发实施
            </button>
          )}
          {!approvedPlanReady && activeBuildRound && activeBuildRoundStatus?.isDispatchedSucceeded && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={collabBusy || viewer !== "owner"}
              onClick={() => void verifyDevelopmentRoundAction(activeBuildRound)}
            >
              {collabBusy ? "验收中…" : "开始验收"}
            </button>
          )}
          {!approvedPlanReady && activeBuildRound?.state === "submitted" && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={collabBusy}
              onClick={() => void verifyDevelopmentRoundAction(activeBuildRound)}
            >
              {collabBusy ? "验收中…" : "执行独立验收"}
            </button>
          )}
          {!approvedPlanReady &&
            activeBuildRound?.state === "failed" &&
            viewer === "owner" &&
            !activeBuildRoundHasChildRetry && (
              <button
                type="button"
                className="btn btn-primary btn-xs"
                disabled={collabBusy}
                onClick={() => void retryDevelopmentRoundAction(activeBuildRound)}
              >
                开启修正轮
              </button>
            )}
          {!approvedPlanReady && activeBuildRound?.state === "verified" && viewer === "owner" && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={collabBusy}
              onClick={() => void applyDevelopmentRoundAction(activeBuildRound)}
            >
              确认回写
            </button>
          )}
          <button
            type="button"
            className="btn btn-soft btn-xs"
            onClick={(e) =>
              openSettingsFrom(e.currentTarget, {
                taskId: activeBuildRound?.taskId ?? approvedPlanReady?.taskId ?? "",
                roundId: activeBuildRound?.roundId ?? approvedPlanReady?.roundId ?? "",
                tab: "tasks",
              })
            }
          >
            查看任务
          </button>
        </div>
      </div>
    ) : null;

  const isBuildStripShowingRunningRound = Boolean(
    isBound &&
      buildActionStrip &&
      !approvedPlanReady &&
      activeBuildRound &&
      runningDevRound &&
      activeBuildRound.id === runningDevRound.id,
  );
  const runningDirectBuildJobIds = new Set(
    directBuilds
      .filter((b) => b.state === "running" && Boolean(b.jobId))
      .map((b) => b.jobId as string),
  );
  const hasConversationActiveQueueJob = Boolean(
    state?.bound &&
      (state.queue ?? []).some(
        (job) =>
          (job.state === "starting" || job.state === "running") &&
          (runningDirectBuildJobIds.has(job.id) ||
            (Boolean(runningDevRound?.jobId) && job.id === runningDevRound?.jobId)),
      ),
  );
  const hasConversationActiveWork = Boolean(
    hasConversationActiveQueueJob ||
      activeDiscussion ||
      reviewingPlan ||
      runningDevRound ||
      hasActiveDirectBuild,
  );
  const suppressDuplicateActivityPill = Boolean(
    hasActiveDirectBuild ||
      activeDiscussion ||
      (isBuildStripShowingRunningRound && !reviewingPlan),
  );
  const showTimelineActivity = hasConversationActiveWork && !suppressDuplicateActivityPill;
  const activityStatusText =
    runningDevRound && runningDevRoundStatus && !isBuildStripShowingRunningRound
      ? `开发轮次进行中 · ${runningDevRoundStatus.label}`
      : activeDiscussion
        ? `成员讨论进行中（${activeDiscussion.completedTurns}/${activeDiscussion.maxTurns} 轮）`
        : reviewingPlan
          ? `方案「${reviewingPlan.title}」正在独立审核`
          : hasConversationActiveQueueJob
            ? "执行队列任务正在运行…"
            : runningDevRound && runningDevRoundStatus
              ? `开发轮次进行中 · ${runningDevRoundStatus.label}`
              : "成员正在协作处理中…";

  shortcutHandlersRef.current = {
    hasDialogModal: Boolean(draftMessage || handoffDraft || shortcutHelpOpen),
    navOpen: !isDesktopViewport && navOpen,
    settingsOpen: settings,
    canEditWorkspace: Boolean(isBound && !isRestoredReadOnly),
    canCreateConversation: Boolean(isBound && !isRestoredReadOnly && !isHostBusy),
    toggleNav: () => {
      if (isDesktopViewport) {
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
        openSettingsFrom(null, { taskId: "", tab: isBound ? settingsTab : "members" });
      }
    },
    toggleWorkMode: () => {
      changeWorkMode(effectiveWorkMode === "plan" ? "build" : "plan");
    },
    toggleShortcutHelp: () => {
      setNavOpen(false);
      setShortcutHelpOpen((prev) => !prev);
    },
    createConversation: () => {
      void createConversationAction().catch(() => undefined);
    },
  };

  const showAttachedInspector = isBound && isWideViewport && inspectorOpen;
  const showDrawerInspector = isBound && !isWideViewport && mobileInspectorOpen;
  const showInspector = showAttachedInspector || showDrawerInspector;
  const activeConversationIndex = currentConversation
    ? Math.max(0, syncedConversations.findIndex((c) => c.id === currentConversation.id))
    : 0;
  const folioNumber = `P.${String(activeConversationIndex + 1).padStart(2, "0")}`;
  const openHandoffDialog = () => {
    const digest = buildHandoffDigest(state.messages ?? [], state.roles ?? []);
    setHandoffDraft(digest);
  };

  return (
    <main className={`workbench ${settings ? "settings-open" : ""}`}>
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
          <div className="atelier-topbar-brand">
            <AtelierLogo size={18} />
            <span className="atelier-topbar-title">ATELIER</span>
          </div>
          <span className={`sse-dot ${sseTone}`} title={sseTooltip} aria-hidden="true" />
          {isBound && state.workspace?.name && (
            <span className="topbar-project-crumb" title={state.workspace.name}>
              <span className="topbar-crumb-sep" aria-hidden="true">/</span>
              <span>{state.workspace.name}</span>
            </span>
          )}
        </div>
        <div className="atelier-topbar-right">
          {!sseConnected && (
            <span className="header-offline-pill" role="status">
              离线重连中
            </span>
          )}
          {isBound && !isRestoredReadOnly && (state.messages?.length ?? 0) > 0 && !showInspector && (
            <button
              type="button"
              className="header-action-btn"
              title="会话流转：将当前定稿内容交接到目标对话"
              onClick={openHandoffDialog}
            >
              <span>流转</span>
            </button>
          )}
          {isBound && (
            <button
              type="button"
              className={`header-action-btn icon-only${showInspector ? " is-active" : ""}`}
              aria-label={showInspector ? "隐藏边注栏" : "显示边注栏"}
              aria-pressed={showInspector}
              title={showInspector ? "隐藏边注栏" : "显示边注栏"}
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
        <ProjectNavigation
          open={navOpen}
          pinned={isDesktopViewport}
          searchFocusSeq={navSearchFocusSeq}
          bound={isBound}
          currentName={isBound ? (state.workspace?.name ?? "当前工作区") : "未打开项目"}
          currentRoot={isBound ? (state.workspaceBinding?.root ?? state.workspace?.dataPath ?? "") : ""}
          currentMode={isBound ? (state.workspaceMode ?? null) : null}
          recentProjects={validRecentProjects}
          corruptWarning={desktopCorruptWarning}
          viewer={viewer}
          roles={state.roles ?? []}
          busy={isHostBusy}
          conversations={syncedConversations}
          activeConversationId={currentConversationId}
          onClose={() => setNavOpen(false)}
          onSwitchProject={(p, n) => bind(p, n)}
          onViewerChange={changeViewer}
          onOpenSettingsTab={(tab) => openSettingsFrom(null, { taskId: "", tab })}
          onSelectConversation={selectConversationAction}
          onCreateConversation={createConversationAction}
          onRenameConversation={renameConversationAction}
          onDeleteConversation={deleteConversationAction}
          onOpenShortcutHelp={() => {
            setNavOpen(false);
            setShortcutHelpOpen(true);
          }}
        />

        <div className="proofing-desk">
          <div className={`proofing-sheet${showAttachedInspector ? " has-margin" : ""}`}>
            <section className="chat">

        {hasBanner && (
          <div className="float-notice-wrap">
            {isRestoredReadOnly && (
              <div className="readonly-banner" role="status">
                <span>恢复副本 · 只读。返回原项目可继续工作。</span>
              </div>
            )}
            {isBound && viewer !== "owner" && (
              <div className="float-notice" role="status">
                <span>当前为角色视角（{viewerDisplayName}），仅群主可批准方案或执行回写。</span>
                <button type="button" className="btn btn-soft" onClick={() => changeViewer("owner")}>返回我的视角</button>
              </div>
            )}
            {desktopCorruptWarning && <p role="alert" className="error">{desktopCorruptWarning}</p>}
            {error && (
              <div role="alert" className="error error-dismissible">
                <span className="error-text">{error}</span>
                <button
                  type="button"
                  className="error-close-btn"
                  aria-label="关闭错误提示"
                  title="关闭"
                  onClick={() => setError("")}
                >
                  ×
                </button>
              </div>
            )}
          </div>
        )}

        {!isBound ? (
          <div className={`messages stream-scroll ${hasBanner ? "has-banner" : ""}`} aria-label="messages">
            <div className="stream-inner">
              <div className="empty center-blank unbound-canvas">
                <div className="unbound-head">
                  <div className="unbound-brand">
                    <AtelierLogo size={32} />
                    <h2 className="unbound-title">Atelier</h2>
                  </div>
                  <p className="unbound-tagline">打开本地项目目录，与你的 AI 工程团队协作规划方案并推进实施</p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary unbound-open-pill"
                  disabled={bindingBusy}
                  onClick={handleOpenProjectFolder}
                >
                  <FolderIcon size={15} />
                  <span>{bindingBusy ? "正在打开…" : "打开项目目录"}</span>
                </button>
                {validRecentProjects.length > 0 && (
                  <div className="unbound-recent" aria-label="最近项目">
                    <span className="unbound-recent-label">最近打开</span>
                    <div className="unbound-recent-grid">
                      {validRecentProjects.slice(0, 4).map((item) => {
                        const displayName =
                          item.name?.trim() ||
                          item.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ||
                          item.path;
                        return (
                          <button
                            key={item.path}
                            type="button"
                            className="unbound-recent-card"
                            disabled={bindingBusy}
                            title={item.path}
                            onClick={() => void bind(item.path, item.name).catch(() => undefined)}
                          >
                            <FolderIcon size={15} className="unbound-recent-icon" />
                            <span className="unbound-recent-text">
                              <span className="unbound-recent-name">{displayName}</span>
                              <span className="unbound-recent-path mono">{item.path}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                {!desktopMode && (
                  <div className="unbound-browser-bar">
                    <input
                      ref={projectPathInputRef}
                      className="ctrl"
                      aria-label="project-path"
                      value={projectPath}
                      onChange={(event) => setProjectPath(event.target.value)}
                      placeholder="项目目录绝对路径"
                    />
                    <input
                      className="ctrl"
                      aria-label="workspace-name"
                      value={projectName}
                      onChange={(event) => setProjectName(event.target.value)}
                      placeholder="工作区名称（可选）"
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={bindingBusy}
                      onClick={() => void bind().catch(() => undefined)}
                    >
                      初始化或打开工作区
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <>
            <ChatTimeline
              workspaceName={state.workspace?.name ?? "当前工作区"}
              conversationId={currentConversationId}
              conversationTitle={currentConversation?.title}
              folioNumber={folioNumber}
              workMode={effectiveWorkMode}
              conversationSwitching={conversationSwitching}
              messages={state.messages ?? []}
              pendingMessages={pendingMessages.filter(
                (item) => item.conversationId === (currentConversationId ?? "default"),
              )}
              discussions={discussions}
              plans={conversationPlans}
              developmentRounds={conversationDevRounds}
              directBuilds={directBuilds}
              queueJobs={state.queue}
              roles={state.roles ?? []}
              messageBindings={state.graph?.messageBindings}
              viewer={viewer}
              readOnly={isRestoredReadOnly}
              busy={collabBusy}
              busyDirectBuildId={busyDirectBuildId}
              hasBanner={hasBanner}
              hasActiveWork={showTimelineActivity}
              activityLabel={showTimelineActivity ? activityStatusText : ""}
              showTechnicalDetails={showTechnicalDetails}
              onPickStarterPrompt={(text) => setStarterPrompt((prev) => ({ text, seq: (prev?.seq ?? 0) + 1 }))}
              onMentionRole={handleMentionRole}
              onOpenMembersSettings={(opener) => openSettingsFrom(opener, { taskId: "", tab: "members" })}
              onDraftPlan={message => { chatPlanTaskRef.current = null; setDraftMessage(message); }}
              onHandoffMessage={message => setHandoffDraft({ content: message.body, sourceMessageIds: [message.id] })}
              onRetryPendingMessage={retryPendingMessage}
              onDismissPendingMessage={dismissPendingMessage}
              onDownloadAttachment={download}
              onOpenTaskFlow={(opener, binding) => openSettingsFrom(opener, binding)}
              onStartDiscussion={startDiscussionAction}
              onResumeDiscussion={resumeDiscussionAction}
              onCancelDiscussion={cancelDiscussionAction}
              onReviewPlan={reviewPlanAction}
              onDecidePlan={decidePlanAction}
              onFreezeAndDispatchPlan={freezeAndDispatchPlanAction}
              onDispatchRound={dispatchDevelopmentRoundAction}
              onVerifyRound={verifyDevelopmentRoundAction}
              onRetryRound={retryDevelopmentRoundAction}
              onApplyRound={applyDevelopmentRoundAction}
              onCloseRound={closeDevelopmentRoundAction}
              onRecoverRoundClosure={recoverDevelopmentRoundClosureAction}
              onApplyDirectBuild={applyDirectBuildAction}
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

        <ChatComposer
          workspaceRoot={isBound ? (state.workspaceBinding?.root ?? "") : ""}
          projectId={isBound ? (state.workspace?.projectId ?? "") : ""}
          conversationId={isBound ? currentConversationId : null}
          overlayOpen={(!isDesktopViewport && navOpen) || settings || shortcutHelpOpen || Boolean(draftMessage) || Boolean(handoffDraft)}
          viewer={isBound ? viewer : "owner"}
          roles={isBound ? (state.roles ?? []) : []}
          readOnly={isRestoredReadOnly}
          unbound={!isBound}
          onUnboundSend={desktopMode ? handleOpenProjectFolder : undefined}
          workMode={effectiveWorkMode}
          onWorkModeChange={changeWorkMode}
          starterPrompt={isBound ? starterPrompt : null}
          mentionInsert={isBound ? mentionInsert : null}
          buildActionStrip={isBound ? buildActionStrip : null}
          onSend={send}
        />
            </section>

            {showAttachedInspector && (
              <StudioInspector
                roles={state.roles ?? []}
                workMode={effectiveWorkMode}
                messageCount={activeMessageCount}
                readOnly={isRestoredReadOnly}
                plans={conversationPlans}
                developmentRounds={conversationDevRounds}
                directBuilds={directBuilds}
                busyDirectBuildId={busyDirectBuildId}
                onMentionRole={handleMentionRole}
                onOpenMembers={(opener) => openSettingsFrom(opener, { taskId: "", tab: "members" })}
                onOpenTasks={(opener) => openSettingsFrom(opener, { taskId: "", tab: "tasks" })}
                onHandoff={openHandoffDialog}
                onApplyDirectBuild={applyDirectBuildAction}
              />
            )}
          </div>
        </div>

        {showDrawerInspector && (
          <>
            <div
              className="nav-backdrop margin-drawer-backdrop"
              onClick={() => setMobileInspectorOpen(false)}
              aria-hidden="true"
            />
            <div className="margin-drawer-panel">
              <StudioInspector
                roles={state.roles ?? []}
                workMode={effectiveWorkMode}
                messageCount={activeMessageCount}
                readOnly={isRestoredReadOnly}
                plans={conversationPlans}
                developmentRounds={conversationDevRounds}
                directBuilds={directBuilds}
                busyDirectBuildId={busyDirectBuildId}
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
                  openSettingsFrom(opener, { taskId: "", tab: "tasks" });
                }}
                onHandoff={() => {
                  setMobileInspectorOpen(false);
                  openHandoffDialog();
                }}
                onApplyDirectBuild={applyDirectBuildAction}
              />
            </div>
          </>
        )}
      </div>
      {isBound && draftMessage && <PlanDraftDialog message={draftMessage} onClose={() => setDraftMessage(null)} onSave={saveChatPlan} />}
      {isBound && handoffDraft && currentConversation && (
        <HandoffDialog
          fromConversation={currentConversation}
          otherConversations={conversations.filter((c) => c.id !== currentConversation.id)}
          initialContent={handoffDraft.content}
          sourceMessageIds={handoffDraft.sourceMessageIds}
          onClose={() => setHandoffDraft(null)}
          onSubmit={submitHandoffAction}
        />
      )}
      {shortcutHelpOpen && <ShortcutHelpDialog onClose={() => setShortcutHelpOpen(false)} />}
      {settings && (
        <GroupSettings
          token={token}
          initialTab={settingsTab}
          hasModalAbove={(!isDesktopViewport && navOpen) || shortcutHelpOpen || Boolean(draftMessage) || Boolean(handoffDraft)}
          showTechnicalDetails={showTechnicalDetails}
          onShowTechnicalDetails={setShowTechnicalDetails}
          themePreference={themePreference}
          onThemeChange={setTheme}
          state={loadedViewer === viewer ? state : { ...state, graph: undefined }}
          viewer={viewer}
          onViewer={changeViewer}
          roundTask={roundTask}
          onRoundTask={setRoundTask}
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
  );
}
