import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Delegation, DelegationProvider } from "../../../../../packages/contracts/delegation.ts";
import type { WatchState } from "../../../../../packages/contracts/watch.ts";
import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";
import type { WorkspaceBinding } from "../../types.ts";
import type { DevelopmentRoundSummary } from "../../components/DevelopmentRound.tsx";
import { isDesktopPlatform, pickNativeDirectory } from "../../platform.ts";
import { ChevronDownIcon, CloseIcon, PlusIcon, RefreshIcon, SearchIcon, SendIcon } from "../../components/Icons.tsx";
import { basename, chatWindow, findProjects, messageBytes, needsAttention, pathKey, projectAddress, running, scopeKey,
  statusLabel, suggestedPaths, useDelegations, watchLinks, type Api, type Destination, type Draft, type Turn } from "./assistant.ts";
import { Authorization, Report, type Control } from "./DelegationCards.tsx";
import { WatchCard, watchLabel, type WatchControl } from "./WatchCard.tsx";
import { ProgressAnswer } from "./ProgressAnswer.tsx";
import type { PlanSession } from "./PlanSupervision.tsx";
import { assistantTarget, availableChoice, modelLabel } from "./assistantProviders.ts";
import "./assistant.css";

export interface AssistantEntry {
  activityId?: string;
  message?: { id: string; body: string };
  scope?: string;
  conversationId?: string;
}

interface Props {
  onSession: (state: PlanSession | undefined) => void;
  entry: AssistantEntry | null;
  onEntry: (entry: AssistantEntry | null) => void;
  binding: WorkspaceBinding | null;
  projectName: string;
  recent: Destination[];
  conversationId: string;
  changeSeq?: number;
  settingsOpen: boolean;
  projectBusy: boolean;
  api: Api;
  onBind: (path: string, name?: string) => Promise<void>;
  onSettings: (opener: HTMLElement, backend?: DelegationProvider["backendId"]) => void;
  onReview: (directId: string) => void;
  inboxCount: number;
  rounds: DevelopmentRoundSummary[];
  work: WorkSummary[];
  onOpenWork: (item: WorkSummary) => void;
  onOpenBoard: (inbox: boolean) => void;
}

type Submit = "send" | "manual";
type Transfer = { path: string; text: string; submit?: Submit; fromMessage: boolean; provider?: DelegationProvider };
type Screen = "talk" | "authorize" | "history" | "report" | "activity";
const followExample = "帮我盯着这个项目，有问题告诉我。";

export function AssistantButton(props: Props) {
  // A switch can carry only the explicitly submitted text for this target.
  // All other state, including approvals, is scoped to the old project.
  const transfer = useRef<Transfer | null>(null);
  const scope = scopeKey(props.binding);
  useLayoutEffect(() => { transfer.current = null; }, [scope]);
  return <Session key={scope} {...props}
    carry={transfer.current?.path === pathKey(props.binding?.root ?? "") ? transfer.current : undefined}
    onSwitch={async (target, next) => {
      transfer.current = { path: pathKey(target.path), ...next };
      try { await props.onBind(target.path, target.name); }
      catch (err) { transfer.current = null; throw err; }
    }}/>;
}

function Session({ binding, projectName, entry, onEntry, settingsOpen, api, conversationId, onSession,
  changeSeq, recent, onSettings, onReview, work, onOpenWork, inboxCount, rounds, onOpenBoard, projectBusy, onSwitch, carry }: Props & {
    carry?: Transfer; onSwitch: (target: Destination, next: Omit<Transfer,"path">) => Promise<void>;
  }) {
  const visible = !!entry && !settingsOpen;
  const { list, error: readError, refresh, accept, acceptWatch, active } = useDelegations(api, binding, visible, changeSeq);
  const watch = list?.watch;
  const links = readError ? [] : watchLinks(watch, work);
  const hasInbox = inboxCount > 0;
  // A review link can also mean a failed run or a write conflict. Suppress
  // resume only for the exact verified version awaiting its owner's decision.
  const link = links.length === 1 ? links[0] : undefined;
  const adoptionOnly = watch?.status === "attention" && watch.mode === "advance" && !!watch.plan?.fingerprint &&
    inboxCount === 1 && watch.pendingItems?.length === 1 && link?.kind === "round" &&
    link.group === "attention" && !!link.review && link.taskId === watch.taskId &&
    rounds.some(round => round.id === link.id && round.projectId === binding?.projectId &&
      round.taskId === link.taskId && round.updatedAt === link.updatedAt &&
      round.planId === watch.plan?.planId && round.planVersion === watch.plan.version &&
      round.planFingerprint === watch.plan.fingerprint && round.state === "verified" &&
      !round.supersededByPlanId && !round.failureReason && round.conflicts?.length === 0);
  const watchStatus = watch && !["done","stopped"].includes(watch.status) ? watchLabel[watch.status] : "";
  const currentWatch = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!visible) currentWatch.current = undefined;
    else if (watchStatus) currentWatch.current = watch?.id;
  }, [visible, watchStatus, watch?.id]);
  const [screen, setScreen] = useState<Screen>("talk");
  // A closing bookmark is local to this open project and window. Never
  // persist event bodies, goals or task names for this comparison.
  const [departure, setDeparture] = useState<{ id: string; count: number; at: string }>();
  const [seenActivity, setSeenActivity] = useState(false);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (!entry && wasOpen.current) {
      const at = watch?.events.at(-1)?.at;
      setDeparture(watch && at ? { id: watch.id, count: watch.events.length, at } : undefined);
      setSeenActivity(false);
    }
    wasOpen.current = !!entry;
  }, [entry, watch]);
  const since = watch && departure?.id === watch.id && watch.events[departure.count - 1]?.at === departure.at
    ? watch.events.length - departure.count : 0;
  const [details, setDetails] = useState(false);
  const [showFees, setShowFees] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [progressQuestion, setProgressQuestion] = useState("");
  const [text, setText] = useState(carry?.text ?? "");
  const continuation = useRef(carry?.submit);
  const [fromMessage, setFromMessage] = useState(!!carry?.fromMessage);
  const [reply, setReply] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [choice, setChoice] = useState<DelegationProvider | undefined>(carry?.provider);
  const [probing, setProbing] = useState<"chat" | "resume">();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [targets, setTargets] = useState<Destination[] | null>(null);
  const [manualPath, setManualPath] = useState("");
  const [requestedText, setRequestedText] = useState("");
  const [transferText, setTransferText] = useState(false);
  const [confirmedName, setConfirmedName] = useState(carry?.text ?? "");
  const [afterPick, setAfterPick] = useState<Submit>();
  const posting = useRef(false);
  const unconfirmed = useRef<{ key: string; requestId: string; previous?: string; value: string } | null>(null);
  const source = useRef<{ id: string; conversationId: string } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<{ value: string; start: number; end: number } | null>(null);
  // An invitation from a public message is a temporary handoff, not a new
  // conversation. Keep its text, retry token and cursor separate from chat.
  const suspended = useRef<{
    turns: Turn[]; text: string; draft: Draft | null; progressQuestion: string; confirmedName: string;
    choice?: DelegationProvider; error: string; caret: typeof caret.current; retry: typeof unconfirmed.current;
  } | null>(null);
  const rememberCaret = (node: HTMLTextAreaElement) => {
    caret.current = { value: node.value, start: node.selectionStart, end: node.selectionEnd };
  };
  const focusComposer = () => {
    const node = input.current;
    if (!node || node.disabled) return;
    const saved = caret.current?.value === node.value ? caret.current : undefined;
    node.focus({ preventScroll: true });
    node.setSelectionRange(saved?.start ?? node.value.length, saved?.end ?? node.value.length);
  };
  // Commit the sample and its caret together. A later animation frame can
  // otherwise collapse a selection the user has already started replacing.
  const insertingExample = useRef(false);
  useLayoutEffect(() => {
    if (!insertingExample.current) return;
    insertingExample.current = false;
    if (text === followExample) focusComposer();
  }, [text]);
  const scroll = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const reading = useRef(false);
  const savedScroll = useRef<number | undefined>(undefined);
  const lastEntry = useRef<AssistantEntry | null>(null);
  const live = useRef(true);
  const selected = list?.items.find(item => item.id === selectedId);
  const providers = list?.providers ?? [];
  const apiDefault = providers.find(p => p.backendId !== "codex-cli" && p.available);
  const local = providers.find(p => p.backendId === "codex-cli" && p.available);
  const provider = choice ? availableChoice(providers, choice) : apiDefault;
  const usingLocal = choice?.backendId === "codex-cli";
  const unavailable = !!list && !!choice && !provider;
  // Pin the first available API for this session. The local login is opt-in,
  // even when it is the only provider or a previously selected API vanished.
  useLayoutEffect(() => {
    if (visible && !choice && apiDefault) setChoice(apiDefault);
  }, [visible, choice, apiDefault]);
  const current = binding ? { name: projectName, path: binding.root } : undefined;
  const allProjects = [...(current ? [current] : []), ...recent.filter(p => pathKey(p.path) !== pathKey(binding?.root ?? ""))];
  const records = list?.items ?? [];
  const highlight = records.find(running) ?? records.find(needsAttention) ?? records[0];
  const locked = !!active || projectBusy;
  const noModel = !provider?.available;
  const inTalk = screen === "talk" && !details;
  const inActivity = screen === "activity";
  const canUseMessage = source.current?.conversationId === conversationId;
  const working = pending || !!readError;
  const chooseModel = (next: DelegationProvider | undefined) => {
    if (!next?.available || working) return;
    setChoice(next);
    setTurns([]); setDraft(null); setProgressQuestion(""); setReply(""); setError("");
    unconfirmed.current = null;
    continuation.current = undefined;
  };
  // Checking the original login is separate from choosing a model for chat.
  async function checkLocal(expected?: string) {
    setProbing(expected ? "resume" : "chat");
    try {
      const {results} = await api.postJson<{results: Record<string, {ok:boolean}>}>("/api/backends/probe",
        { backend: "codex-app-server", workspaceBinding: binding });
      if (!live.current) return;
      const snapshot = await refresh(true);
      if (!live.current) return;
      const found = snapshot?.providers.find(p => p.backendId === "codex-cli" && p.available);
      if (!snapshot) setError("无法核对跟进状态，请稍后重试。");
      else if (!results["codex-app-server"]?.ok || !found) setError("未找到可用的本机 Codex，请检查安装、登录和模型后重试。");
      else if (expected && found.model !== expected) setError("原跟进使用的 " + expected + " 不可用，请先在模型设置中恢复它。");
      else return snapshot;
    } catch {
      if (live.current) setError("无法检查本机 Codex，请稍后重试。");
    } finally {
      if (live.current) setProbing(undefined);
    }
  }
  async function probeLocal() {
    if (!binding || pending || posting.current) return;
    posting.current = true; setPending(true); setError("");
    try {
      await checkLocal();
    } finally {
      posting.current = false;
      if (live.current) setPending(false);
    }
  }
  // Every plan shares the assistant's existing owner-only read. Never start
  // another status poll per card or expose the private chat and its history.
  useLayoutEffect(() => {
    if (!binding || !list) { onSession(undefined); return; }
    onSession({
      binding, api, providers:list.providers, watch, disabled:working, refresh: async () => { await refresh(); },
      accept: next => { if (live.current) acceptWatch(next); },
      open: activityId => { if (live.current) onEntry({activityId}); },
    });
    return () => onSession(undefined);
  }, [scopeKey(binding), api, list, working, refresh, acceptWatch, onEntry, onSession]);
  const prompt = text.trim();
  const matching = prompt && prompt !== confirmedName.trim() ? findProjects(allProjects, prompt) : [];
  const unknown = prompt !== confirmedName.trim() && !matching.length ? projectAddress(prompt) : undefined;
  const other = matching.some(p => pathKey(p.path) !== pathKey(binding?.root ?? ""));
  const needsProject = !binding || other || !!unknown;
  const reviewDraft = (next: Draft) => {
    if (usingLocal) {
      setDetails(true);
      setError("指定文件修改请切换到 API 模型，或在项目对话中整理为方案。");
      return;
    }
    setDetails(false);
    setDraft(next);
    setError("");
    setScreen("authorize");
  };
  const selectReport = (item: Delegation) => {
    setError("");
    setTargets(null);
    setSelectedId(item.id);
    setScreen("report");
  };
  const resetChat = (restore = false) => {
    const saved = restore ? suspended.current : null;
    suspended.current = null;
    setDetails(false);
    setProgressQuestion(saved?.progressQuestion ?? "");
    setText(saved?.text ?? ""); setTurns(saved?.turns ?? []); setReply("");
    setDraft(saved?.draft ?? null); setError(saved?.error ?? "");
    setTargets(null); setRequestedText(""); setTransferText(false);
    setScreen("talk"); setConfirmedName(saved?.confirmedName ?? ""); source.current = null;
    setFromMessage(false); continuation.current = undefined;
    caret.current = saved?.caret ?? null;
    unconfirmed.current = saved?.retry ?? null;
    if (saved) setChoice(saved.choice);
  };
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (!entry && fromMessage) { resetChat(true); return; }
    if (!entry || lastEntry.current === entry) return;
    lastEntry.current = entry;
    if (entry.activityId) {
      setDetails(false); setTargets(null);
      setScreen(entry.activityId === watch?.id ? "activity" : "talk");
      setSeenActivity(true);
      return;
    }
    if (entry.message && entry.scope === scopeKey(binding) && entry.conversationId === conversationId) {
      const previous = { turns, text, draft, progressQuestion, confirmedName, choice, error,
        caret: caret.current, retry: unconfirmed.current };
      resetChat();
      suspended.current = previous;
      setText(entry.message.body);
      setFromMessage(true);
      setConfirmedName(entry.message.body);
      source.current = { id: entry.message.id, conversationId };
      setReply("已带入这条消息的文字，附件留在原对话。");
    }
  }, [entry, binding, conversationId]);
  useLayoutEffect(() => {
    if (!visible) return;
    const panel = dialog.current!;
    panel.showModal();
    if (inTalk) focusComposer();
    return () => panel.close();
  }, [visible]);
  useLayoutEffect(() => {
    if (!visible || !scroll.current) return;
    const chat = inTalk && !targets;
    const restore = savedScroll.current;
    reading.current = chat && restore !== undefined;
    scroll.current.scrollTop = chat ? restore ?? scroll.current.scrollHeight : 0;
    if (chat) focusComposer();
    if (inActivity) back.current?.focus();
    else savedScroll.current = undefined;
  }, [turns, reply, progressQuestion, screen, targets, visible, details]);
  useEffect(() => {
    if (visible && inTalk && !targets && scroll.current && !reading.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [watch?.id, watch?.status, watch?.summary]);
  useEffect(() => {
    if ((!entry && screen === "authorize") || (inActivity && (!entry || !watch))) {
      savedScroll.current = undefined;
      setScreen("talk");
    }
  }, [entry, screen, watch]);

  const chooseTarget = (matches: Destination[], value = "", submit?: Submit) => {
    setScreen("talk");
    setDetails(false);
    setTargets(matches);
    setAfterPick(submit);
    setError("");
    setRequestedText(value);
    setTransferText(!!value && (!binding || !!submit));
    setManualPath("");
  };
  const confirmTarget = async (target: Destination, value = transferText ? requestedText : "", submit = afterPick) => {
    if (pending) return;
    if (pathKey(target.path) === pathKey(binding?.root ?? "")) {
      setConfirmedName(requestedText);
      setTargets(null);
      if (submit && value) void send(submit === "manual", true);
      input.current?.focus();
      return;
    }
    if (locked) { setError("当前项目仍在执行，请等任务结束或先暂停。"); return; }
    setPending(true); setError("");
    try {
      await onSwitch(target, { text: value, submit: value ? submit : undefined, fromMessage,
        provider: value && submit ? choice : undefined });
    } catch {
      setError("未能打开该目录，请检查路径、当前项目的执行状态和未保存的草稿。");
    } finally { if (live.current) setPending(false); }
  };
  const pickFolder = async () => {
    setPending(true);
    try {
      const result = await pickNativeDirectory("project");
      if (!result.ok) setError("无法选择目录，请重试。");
      else if (!result.cancelled && result.path) setTargets([{ name: basename(result.path), path: result.path }]);
    } catch { setError("无法选择目录，请重试。"); }
    finally { if (live.current) setPending(false); }
  };
  const started = (item: Delegation) => {
    accept(item);
    if (fromMessage) resetChat(true);
    else { setProgressQuestion(""); setDraft(null); setText(""); }
    selectReport(item);
  };
  const send = async (manual: boolean, picked = false) => {
    if (pending || posting.current) return;
    const value = prompt;
    if (!binding || (!picked && needsProject)) {
      chooseTarget(matching.length ? matching : allProjects, value, manual ? "manual" : "send");
      return;
    }
    if (!list || working) return;
    const sourceMessageId = canUseMessage ? source.current?.id : undefined;
    if (manual || fromMessage) {
      const goal = value || draft?.goal || (!progressQuestion && turns.filter(t => t.role === "user").at(-1)?.content) || "";
      reviewDraft({ goal, paths: value ? suggestedPaths(value) : draft?.paths ?? suggestedPaths(goal), sourceMessageId });
      return;
    }
    if (noModel) {
      if (chooseForChat || (unavailable && (apiDefault || usingLocal))) setDetails(true);
      else if (input.current) onSettings(input.current, choice?.backendId);
      return;
    }
    if (!value || !provider) return;
    if (value.length > 2000 || messageBytes(value) > 2200) { setError("请精简到 2000 字符且不超过 2200 字节。"); return; }
    if (/(?:[a-z]:[\\/]|\\\\[^\\]+\\|(?:^|\s)\/[\w.-]+\/)/i.test(value)) {
      setError("请选择项目后使用相对路径，避免发送本机目录。"); return;
    }
    setError(""); setPending(true); posting.current = true;
    const payload = { workspaceBinding: binding, viewerRoleId: "owner",
      ...assistantTarget(provider), messages: chatWindow(turns, value) };
    const key = JSON.stringify(payload);
    const requestId = unconfirmed.current?.key === key ? unconfirmed.current.requestId : crypto.randomUUID();
    try {
      const result = await api.postJson<{ reply: string; lookup?: "progress"; goal?: string; paths?: string[]; watch?: WatchState }>("/api/delegations/chat", {
        ...payload, requestId,
      });
      if (!live.current) return;
      unconfirmed.current = null;
      if (result.lookup === "progress") {
        setProgressQuestion(value);
        setText(""); setReply(""); setDraft(null);
        return;
      }
      setProgressQuestion("");
      const history: Turn[] = [...turns, {role:"user", content:value}, {role:"assistant", content:result.reply}];
      setTurns(history);
      setText(""); setReply("");
      const paths = result.paths?.length ? result.paths : suggestedPaths(value);
      const offered = !result.watch && result.goal?.trim();
      setDraft(offered && !usingLocal ? { goal: offered, paths, sourceMessageId } : null);
      if (offered && usingLocal) setReply("指定文件修改请切换到 API 模型，或在项目对话中整理为方案。");
      if (result.watch) acceptWatch(result.watch);
    } catch (err) {
      if (live.current) {
        const status = (err as {status?: number})?.status;
        unconfirmed.current = !status || status >= 500 ? { key, requestId, previous: watch?.id, value } : null;
        setError(usingLocal ? "未收到确认，请先核对跟进状态和本机 Codex 登录。重发可能再次使用账号额度。"
          : "未收到确认，请先核对跟进状态与模型配置。重发可能另计费用。");
        void refresh();
      }
    } finally { posting.current = false; if (live.current) setPending(false); }
  };
  // Only a prior Send can schedule a continuation.
  useEffect(() => {
    if (!visible || readError) { continuation.current = undefined; return; }
    if (pending || !list || !inTalk || !binding) return;
    const attempt = unconfirmed.current;
    if (attempt && watch && watch.id !== attempt.previous && watch.goal === attempt.value) {
      unconfirmed.current = null;
      if (prompt === attempt.value) setText("");
      setProgressQuestion("");
      setTurns(current => [...current, { role: "user", content: attempt.value }]);
      setError(""); setDraft(null);
      return;
    }
    const submit = continuation.current;
    if (!submit) return;
    continuation.current = undefined;
    if (noModel && submit === "send") return;
    void send(submit === "manual", true);
  }, [visible, pending, list, inTalk, readError]);
  async function controlWatch(action: WatchControl) {
    if (working || !watch || !binding || posting.current) return;
    posting.current = true; setPending(true); setError("");
    try {
      if (action === "resume" && watch.backendId === "codex-cli") {
        if (!watch.model) { setError("未找到原跟进使用的模型，无法继续。"); return; }
        if (local?.model !== watch.model) {
          const snapshot = await checkLocal(watch.model);
          if (!live.current || !snapshot) return;
          const current = snapshot.watch;
          if (current?.id !== watch.id || current.revision !== watch.revision || current.status !== watch.status ||
              current.backendId !== watch.backendId || current.model !== watch.model) {
            setError("跟进状态已更新，请核对后再操作。");
            return;
          }
        }
      }
      const update = await api.postJson<WatchState>("/api/delegations/watch/" + action, {
        workspaceBinding: binding, viewerRoleId: "owner", requestId: crypto.randomUUID(),
        id: watch.id, expectedRevision: watch.revision,
      });
      if (live.current) { acceptWatch(update); setDetails(false); }
    } catch (err) {
      if (live.current) {
        const conflict = (err as {status?: number})?.status === 409 && err instanceof Error;
        setError(conflict ? err.message : "操作未确认，请先核对最新跟进状态。");
        void refresh();
      }
    } finally { posting.current = false; if (live.current) setPending(false); }
  }
  async function control(item: Delegation, action: Control) {
    if (working || !binding) return;
    setPending(true); setError("");
    try {
      const update = await api.postJson<Delegation>("/api/delegations/" + encodeURIComponent(item.id) + "/" + action,
        { workspaceBinding: binding, viewerRoleId:"owner", requestId: crypto.randomUUID(), expectedRevision: item.revision });
      if (live.current) accept(update);
    } catch {
      if (live.current) { setError("操作未确认，请刷新后核对最新进度。"); void refresh(); }
    } finally { if (live.current) setPending(false); }
  }
  const label = links.length ? watchLabel.attention : watchStatus ||
    (highlight && (running(highlight) || needsAttention(highlight)) ? statusLabel[highlight.status] : "");
  const sendOnPick = afterPick === "send" && !!requestedText && !fromMessage;
  const configure = !!binding && !!list && noModel && !fromMessage && !needsProject;
  const chooseForChat = configure && !!watchStatus && watch?.backendId === "codex-cli";
  const switchModel = configure && unavailable && (!!apiDefault || usingLocal);
  const probe = <button className="da-action" type="button" disabled={pending} onClick={() => void probeLocal()}>
    <SearchIcon size={15} aria-hidden="true"/>{probing === "chat" ? "查找中…" : "查找本机 Codex"}
  </button>;
  const last = turns.at(-1);
  // A reply can arrive after a new decision it never saw. Only collapse a
  // summary that is already displayed verbatim in the adjacent conversation.
  const answered = inTalk && last?.role === "assistant" && last.content === watch?.summary;
  const liveUpdate = !!watch && (!!watchStatus || currentWatch.current === watch.id);
  const recentWatch = !reply && !draft && !progressQuestion &&
    (!turns.length || last?.role === "user" || watch?.goal === turns.at(-2)?.content);
  const showWatch = !!watch && (inActivity || details || (!targets && (liveUpdate || recentWatch)));
  const watchCard = showWatch && <WatchCard key={watch.id + watch.status} item={watch} disabled={working}
    compact={!!last || !!progressQuestion || !!reply || screen === "authorize"}
    activity={inActivity} since={since} adoptionOnly={adoptionOnly}
    details={details} answered={answered} hasInbox={hasInbox} links={links} onOpenWork={onOpenWork}
    available={providers.some(p => p.available && p.backendId === watch.backendId &&
      (p.backendId !== "codex-cli" || p.model === watch.model))}
    checking={probing === "resume"}
    onOpen={onOpenBoard} onControl={action => void controlWatch(action)} onSettings={node => onSettings(node, watch.backendId)}/>;
  return <>
    <button className="da-trigger" type="button" aria-label="助手" aria-haspopup="dialog" aria-expanded={visible}
      title={label ? "助手 · " + label : "打开助手，跟进项目任务"} disabled={pending && !entry}
      aria-description={label || undefined}
      onClick={() => { setDetails(false); setTargets(null); if (watchStatus) setScreen("talk"); onEntry({}); }}>
      <span className="da-orbit" aria-hidden="true"/>助手
      {label && <span className={!links.length && (watch?.status === "watching" || !watchStatus && active) ? "da-badge" : "da-badge attention"}>{label}</span>}
    </button>
    <dialog ref={dialog} className="da" aria-label="助手"
      onCancel={event => {
        event.preventDefault();
        if (pending) return;
        if (inActivity) setScreen("talk");
        else if (details) setDetails(false);
        else if (targets) setTargets(null);
        else onEntry(null);
      }}
      onClick={event => {
        if (event.target !== event.currentTarget || pending) return;
        const r = event.currentTarget.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onEntry(null);
      }}>
      <header className="da-top">
        <h2><span className="da-orbit" aria-hidden="true"/>助手</h2><span className="da-divider" aria-hidden="true">/</span>
        <button type="button" className="da-project" disabled={pending} title={binding?.root ?? "选择项目"}
          aria-expanded={!!targets} onClick={() => {
            if (targets) setTargets(null);
            else { setScreen("talk"); chooseTarget(allProjects, text.trim()); }
          }}>
          <span>{current?.name || "选择项目"}</span><ChevronDownIcon size={13}/>
        </button>
        {inTalk && showWatch && !fromMessage && <button type="button" className="da-watch-open"
          disabled={pending} aria-label="跟进动态" aria-description={since && !seenActivity ? "上次离开后有 " + since + " 条动态" : undefined}
          onClick={() => {
            if (reading.current) savedScroll.current = scroll.current?.scrollTop;
            setSeenActivity(true);
            setScreen("activity");
          }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 4v5h5M3.7 9a9 9 0 1 1 .8 8M12 7v5l3 2"/>
          </svg>
          <span><span className="da-follow">跟进</span>动态</span>{since > 0 && !seenActivity && <span className="da-count" aria-hidden="true">{since}</span>}
        </button>}
        {inActivity && <button type="button" className="da-action" disabled={pending}
          ref={back} onClick={() => setScreen("talk")}><span aria-hidden="true">←</span>返回对话</button>}
        {!inActivity && screen !== "authorize" && <button type="button" className="da-icon"
          title={details ? "返回" : "助手详情"} aria-label={details ? "返回" : "助手详情"}
          aria-expanded={details} disabled={pending} onClick={() => { setShowFees(false); setDetails(!details); }}>
          {details ? "←" : <svg width="19" height="18" viewBox="0 0 19 18" fill="currentColor" aria-hidden="true">
            <circle cy="9" cx="3.5" r="1.45"/><circle cy="9" cx="9.5" r="1.45"/><circle cy="9" cx="15.5" r="1.45"/>
          </svg>}
        </button>}
        <button type="button" className="da-icon" aria-label="关闭助手" title="关闭助手 (Esc)"
          disabled={pending} onClick={() => onEntry(null)}><CloseIcon/></button>
      </header>
      {(readError || error) && <p className="da-warn" role="alert">{readError || error}</p>}
      {screen === "authorize" && liveUpdate && watchCard &&
        <div style={{ flex: "none", maxHeight: "24dvh", overflowY: "auto", paddingInline: 16 }}>{watchCard}</div>}
      <div className={"da-body" + (screen === "authorize" ? " authorizing" : "")} ref={scroll}
        onScroll={event => {
          if (inTalk && !targets) {
            const node = event.currentTarget;
            reading.current = node.scrollHeight - node.clientHeight - node.scrollTop > 24;
          }
        }}>
        {inActivity && watchCard}
        {details && <div className="da-tools">
          {watchCard}
          <div className="da-tools-row">
            <button type="button" disabled={pending} onClick={() => resetChat()}><PlusIcon size={15}/>新建助手对话</button>
            {binding && !fromMessage && <button type="button" disabled={working || !list} onClick={() => void send(true)}>手动交办</button>}
          </div>
          {binding && <div className="da-tools-row">
            <button type="button" disabled={!records.length || pending} onClick={() => {
              setDetails(false); setScreen("history"); setTargets(null); setError("");
            }}>托管记录{records.length ? " · " + records.length : ""}</button>
            <button className="da-icon" type="button" aria-label="刷新托管记录" title="刷新托管记录"
              disabled={pending} onClick={() => void refresh()}><RefreshIcon size={15}/></button>
          </div>}
          {binding && <div className="da-tools-row">
            <select aria-label="助手模型" disabled={working || !list} value={provider?.backendId ?? ""}
              onChange={e => chooseModel(providers.find(p => p.backendId === e.target.value))}>
              {!provider && <option value="" disabled>{unavailable ? "原模型不可用" : "选择助手模型"}</option>}
              {providers.map(p => <option key={p.backendId} value={p.backendId} disabled={!p.available}>
                {modelLabel(p)}
              </option>)}
            </select>
            <button type="button" disabled={pending} onClick={e => onSettings(e.currentTarget, choice?.backendId)}>模型设置</button>
          </div>}
          {binding && list && !local && <div className="da-tools-row">{probe}</div>}
          <details className="da-limits" open={showFees}>
            <summary>权限与费用</summary>
            <p>只观察时不操作任务。授权推进后，助手可批准已审核的方案、安排实施和验收。项目文件由你决定是否写回。</p>
            <p>跟进最多 24 小时。请保持应用运行，切换项目或重启后需手动继续。</p>
            <p>最近对话和跟进所需的任务摘要会发送给模型。{usingLocal || (!provider && (local || chooseForChat))
              ? "本机 Codex 使用登录账号额度，支持对话和跟进。指定文件修改需切换到 API 模型。"
              : "API 模型每条消息调用 1 次，预算上限 $0.10。API 跟进另有 $0.10 预算。"}跟进最多 24 次决策。成员执行费用另计。</p>
          </details>
        </div>}
        {inTalk && <>
          {!targets && !turns.length && !showWatch && !reply && !progressQuestion && <div className="da-intro">
            <h3>有什么想交给我？</h3>
            <p>我可以跟踪进度、安排实施和验收。<br/>写回项目前会等你确认。</p>
            {!text && <button type="button" className="da-example" disabled={pending} onClick={() => {
              insertingExample.current = true;
              setText(followExample);
            }}>{followExample}<span aria-hidden="true">↘</span></button>}
          </div>}
          {!targets && !watchStatus && highlight && (running(highlight) || needsAttention(highlight)) &&
            !(progressQuestion && work.some(row => row.kind === "direct" && row.id === highlight.directBuildId)) &&
            <button type="button" className="da-latest" disabled={pending} onClick={() => selectReport(highlight)}>
              <strong>{statusLabel[highlight.status]}</strong><span>{highlight.goal}</span><span>→</span>
            </button>}
          {!targets && turns.map((turn,i) => <p key={i} className={"da-turn " + turn.role}>{turn.content}</p>)}
          {!targets && progressQuestion && <>
            <p className="da-turn user">{progressQuestion}</p>
            {binding && list && !readError && <ProgressAnswer work={work} linked={showWatch ? links : []}
              disabled={working} hasInbox={hasInbox} onOpenWork={onOpenWork} onOpenBoard={onOpenBoard}
              inboxVisible={!!showWatch && (watch?.status === "attention" || !!watch?.pendingItems?.length) && !links.length}/>}
          </>}
          {!targets && reply && <p className="da-turn assistant">{reply}</p>}
          {!targets && draft && <button type="button" disabled={pending} className="da-action" onClick={() => reviewDraft(draft)}>
            核对托管范围 <span aria-hidden="true">→</span>
          </button>}
          {watchCard}
          {targets && <div className="da-picker">
            <h3>{unknown && requestedText ? "未找到「" + unknown + "」，请选择项目" :
              targets.length > 1 ? "请选择项目" : targets.length ? "确认项目" : "先打开要处理的项目"}</h3>
            {sendOnPick ? <>
              <p className="da-turn user">{requestedText}</p>
              <p>选择后仅发送本次输入。明确交办可启动目标项目的跟进，切换后原项目跟进将暂停。</p>
            </> : requestedText && <p>尚未发送。打开项目不会启动托管。</p>}
            {binding && requestedText && !afterPick && <label className="da-check">
              <input type="checkbox" checked={transferText} onChange={e => setTransferText(e.target.checked)}/>
              仅带入本次输入，不带入之前的对话或授权
            </label>}
            {locked && <p>当前项目正在执行。请等待结束，或从托管记录中暂停。</p>}
            {targets.map(p => {
              const here = pathKey(p.path) === pathKey(binding?.root ?? "");
              return <button type="button" key={p.path} className="da-choice" disabled={pending || (locked && !here)}
                onClick={() => void confirmTarget(p)}>
                <span><strong>{p.name || basename(p.path)}</strong><small>{p.path}</small></span>
                <span>{sendOnPick ? (here ? "在此发送" : "打开并发送") : here ? "使用当前项目" : "确认打开"}</span>
              </button>;
            })}
            {isDesktopPlatform() ? <button type="button" className="da-secondary" disabled={pending || locked}
              onClick={() => void pickFolder()}>选择其他目录…</button> : <div className="da-inline">
              <input className="ctrl" aria-label="助手项目目录" placeholder="本机项目目录" value={manualPath} onChange={e => setManualPath(e.target.value)}/>
              <button type="button" className="da-secondary" disabled={!manualPath.trim() || pending || locked}
                onClick={() => void confirmTarget({path:manualPath.trim(), name:basename(manualPath.trim())})}>{sendOnPick ? "打开并发送" : "确认打开"}</button>
            </div>}
            <button className="da-link" type="button" onClick={() => setTargets(null)} disabled={pending}>返回</button>
          </div>}
          {pending && !probing && <p className="da-hint" role="status">{targets ? "正在打开项目…" : "助手正在整理…"}</p>}
        </>}
        {screen === "authorize" && draft && binding && <Authorization key={conversationId}
          api={api} binding={binding} conversationId={conversationId} draft={draft} provider={provider}
          disabled={working || locked || noModel} pending={pending} setPending={setPending}
          onStart={item => { if (live.current) started(item); }}
          onBack={() => { if (fromMessage) resetChat(true); else { setScreen("talk"); setError(""); } }}
          onSettings={node => onSettings(node, choice?.backendId)} reportError={message => { setError(message); void refresh(); }}/>}
        {!details && screen === "history" && <>
          <h3>托管记录</h3>
          {records.map(item => <button key={item.id} type="button" className="da-choice" onClick={() => selectReport(item)}>
            <span><strong>{item.goal}</strong><small>{new Date(item.updatedAt).toLocaleString()} · {item.model}</small></span>
            <span>{statusLabel[item.status]}</span></button>)}
          <button type="button" className="da-link" onClick={() => setScreen("talk")}>返回助手</button>
        </>}
        {!details && screen === "report" && (selected ? <Report item={selected} disabled={working} providerReady={!!list?.providers.find(p => p.backendId===selected.backendId)?.available}
          onControl={action => void control(selected, action)} onSettings={node => onSettings(node, selected.backendId)} onReview={onReview}
          onRepeat={() => reviewDraft({ goal: selected.goal, paths: selected.paths })} onBack={() => setScreen("talk")}/> :
          <p>未找到该托管记录，请刷新后重试。</p>)}
      </div>
      {inTalk && !targets && <footer className="da-compose">
        <div className="da-input">
          {configure && !chooseForChat ? <div className="da-connect">
            {unavailable && <span role="status">原模型不可用</span>}
            {local && !apiDefault ? <button className="da-action" type="button" disabled={working}
              title={modelLabel(local)} onClick={() => chooseModel(local)}>
              使用本机 Codex<span>{local.model} · 使用登录账号额度</span>
            </button> : !local && !apiDefault ? probe : null}
          </div> : !usingLocal && !watch && !turns.length && !fromMessage && !progressQuestion && <p className="da-notice">
            模型按量计费。<button type="button" onClick={() => { setShowFees(true); setDetails(true); }}>查看详情</button>
          </p>}
          <textarea rows={2} ref={input} value={text} aria-label="告诉助手" disabled={pending}
            placeholder={binding ? "给助手发消息…" : "告诉我项目名和想做的事…"}
            onChange={e => { rememberCaret(e.currentTarget); setText(e.target.value); }}
            onSelect={e => rememberCaret(e.currentTarget)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229 && text.trim()) {
                e.preventDefault(); void send(false);
              }
            }}/>
          {(!chooseForChat || !!prompt) && <button type="button" className="da-primary" disabled={pending || (!!binding && (!list || (!noModel && (!text.trim() || working))))}
            aria-label={needsProject ? "选项目" : fromMessage ? "填写交办" : chooseForChat ? "选择对话模型" : switchModel ? "切换模型" : configure ? "配置 API Key" : "发送"}
            onClick={() => void send(false)}>
            {needsProject ? "选项目" : fromMessage ? "填写交办" : chooseForChat ? "选择模型" : switchModel ? "切换模型" : configure ? "配置模型" : <SendIcon size={17}/>}
          </button>}
        </div>
      </footer>}
    </dialog>
  </>;
}
