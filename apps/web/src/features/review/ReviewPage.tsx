import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  parseReviewDiff, type ReviewComment, type ReviewDraft, type ReviewFeedback, type ReviewFile,
  type ReviewFollowUpComment, type ReviewKind, type ReviewSnapshot,
} from "../../../../../packages/contracts/review.ts";
import { CheckIcon, ChevronDownIcon, CloseIcon, CodeIcon, PanelRightIcon, PencilIcon, RefreshIcon, SearchIcon, ShieldIcon } from "../../components/Icons.tsx";
import { reviewDecisionLabel } from "../../components/reviewMessage.ts";
import { RollbackAction, type RollbackHandler } from "../../components/RollbackAction.tsx";
import type { WorkspaceBinding } from "../../types.ts";
import type { ReviewChoice, ReviewQueueEntry } from "./reviewQueue.ts";
import type { OutcomeIndex } from "./outcomeIndex.ts";
import { ReviewNavigation, SameFile, useReviewMove, type Move, type ReviewCheckpoint } from "./ReviewNavigation.tsx";
import { ReviewDiff, type ReviewCursor } from "./ReviewDiff.tsx";
import { ReviewEvidence, evidenceLimit } from "./ReviewEvidence.tsx";
import { RevisionCompareDialog } from "./RevisionCompareDialog.tsx";
import { ReviewConversation, type ReviewContext } from "./ReviewConversation.tsx";
import { clearReview, restoreReview, sessionKey, useReviewProgress } from "./useReviewProgress.ts";
import { useReviewFile } from "./useReviewFile.ts";
import "./review.css";

export interface ReviewSession {
  path: string;
  positions: Map<string, number>;
  cursors?: Map<string, ReviewCursor>;
  seen?: Set<string>;
  comments: ReviewComment[];
  requestId?: string;
  recoveryToken?: string;
  cleared?: boolean;
}

export interface ReviewSearchEntry {
  focusBack?: (button: HTMLButtonElement | null) => void;
  restore?: () => void;
}

export interface ReviewPageProps {
  kind: ReviewKind;
  id: string;
  initialPath?: string;
  searchEntry?: ReviewSearchEntry;
  workspaceBinding: WorkspaceBinding;
  viewerRoleId: string;
  readOnly: boolean;
  busy?: boolean;
  fetchJson: <T>(path: string, signal?: AbortSignal) => Promise<T>;
  postJson: <T>(path: string, payload: unknown) => Promise<T>;
  onRefresh: () => Promise<void>;
  onBack: () => void;
  onOpened?: () => void;
  outcomes?: OutcomeIndex;
  openSource?: (review: ReviewSnapshot) => (() => void) | undefined;
  onRevise: (draft: ReviewDraft, conversationId?: string) => void;
  refreshKey?: string;
  continuous?: {
    position: number;
    total: number;
    ordinal?: number;
    size?: number;
    pendingCount?: number;
    previous?: ReviewQueueEntry;
    next?: ReviewQueueEntry;
    choices?: ReviewChoice[];
    move: (entry: ReviewQueueEntry, focused: boolean, sharedPath?: string) => void;
    focused?: boolean;
    onFocusedChange?: (focused: boolean) => void;
    revisionKey?: string;
  };
  session?: Map<string, ReviewSession>;
  conversation?: ReviewContext;
}

const fileLabel = { added: "新增", modified: "修改", deleted: "删除" };
const views = { split: "并排", single: "单栏", changes: "只看改动" };
type View = keyof typeof views;
const operations = {
  apply: ["采纳中", "已采纳"], discard: ["放弃中", "已放弃"],
  rollback: ["回退中", "已回退"], feedback: ["提交中", "已提交返修"],
  resolve: ["准备重做方案…", "重做方案已准备好"],
};
type Operation = keyof typeof operations;
type Receipt = { operation: Operation; candidate: string; phase: "pending" | "confirmed" | "unknown" | "rejected"; requestId?: string };

function confirmedIn(snapshot: ReviewSnapshot, receipt: Receipt) {
  switch (receipt.operation) {
    case "apply": return snapshot.state === "applied" || ["available", "reverted"].includes(snapshot.applyHistory?.status ?? "");
    case "rollback": return snapshot.applyHistory?.status === "reverted";
    case "discard": return snapshot.state === "discarded";
    case "resolve":
    case "feedback": return !!snapshot.supersededByPlanId ||
      snapshot.feedback.some(item => item.requestId === receipt.requestId && item.digest === snapshot.digest);
  }
}

function recoveryDraft(review: ReviewSnapshot, requestId?: string) {
  if (!review.recovery?.token || !review.conflicts.length || review.closed ||
      review.supersededByPlanId || review.applyHistory) return;
  return [...review.feedback].reverse().find(item => {
    const source = item.draft.reviewSource;
    return (!requestId || requestId === item.requestId) && item.digest === review.digest &&
      source?.kind === review.kind && source.id === review.id && source.digest === review.digest &&
      source.requestId === item.requestId && source.recoveryToken === review.recovery!.token;
  })?.draft;
}

function writeLabel(receipt: Receipt) {
  if (receipt.phase === "pending") return operations[receipt.operation][0];
  if (receipt.phase === "confirmed") return operations[receipt.operation][1];
  return receipt.phase === "unknown" ? "结果待核对" : "待刷新";
}

function stateLabel(review: ReviewSnapshot, stale: boolean) {
  if (review.applyHistory?.status === "reverted") return "已回退";
  if (review.applyHistory?.status === "partial") return "部分文件已写入";
  if (review.applyHistory?.status === "available" || review.state === "applied") return "已采纳";
  if (review.supersededByPlanId) return "已转入返修";
  if (review.closed) return "已收尾";
  if (review.conflicts.length) return "存在冲突";
  if (stale) return "待刷新";
  if (review.canApply) return "待采纳";
  if (review.state === "failed" && review.kind === "round") {
    if (review.checks.some(check => check.exitCode !== 0)) return "自动化检查未通过";
    if (review.reviewVerdict === "rejected" || review.reviewVerdict === "ambiguous") return reviewDecisionLabel[review.reviewVerdict];
    return "待核对";
  }
  const labels: Record<string, string> = {
    frozen: "待实施", dispatched: "已派发", running: "实施中", submitted: "已提交", verifying: "验收中",
    verified: "已验收", failed: "修改未完成", applying: "采纳中", apply_conflict: "采纳遇到冲突",
    unknown: "状态未知", ready: "待确认", discarded: "已放弃",
  };
  return labels[review.state] ?? "仅供查阅";
}

function fileWarning(file: ReviewFile) {
  if (file.unavailableReason) return "无法核对";
  if (file.binary) return "二进制文件";
  if (file.truncated) return "预览已截断";
  if (!file.diff) return "无法预览";
  return "";
}

function ReviewDecisionDialog({ review, discard, onCancel, onConfirm, disabled, shared }: {
  shared: Map<string, number>;
  discard: boolean;
  review: ReviewSnapshot; onCancel: () => void; onConfirm: () => void; disabled: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => node.close();
  }, []);
  return <dialog className="rv-dialog" ref={dialog} aria-labelledby="rv-confirm-title"
    onCancel={event => { event.preventDefault(); onCancel(); }}>
    <h2 id="rv-confirm-title">{discard ? "放弃本次修改？" : "确认采纳这 " + review.files.length + " 个文件？"}</h2>
    {discard ? <p>放弃后无法再采纳这 {review.files.length} 个文件的改动。项目原件不会改变。</p>
      : <>
        {review.kind === "direct" && <p><strong>快速修改未经独立验收。</strong>请自行检查效果。</p>}
        <p>将以下改动写入本地项目</p>
      </>}
    <code className="rv-root">{review.targetRoot}</code>
    <details><summary>版本详情</summary><code>{review.digest}</code></details>
    <ul>{review.files.map(file => <li key={file.path}>
      <span>{fileLabel[file.status]}</span> <code>{file.path}</code>
      {!discard && shared.has(file.path) && <strong> · 另有 {shared.get(file.path)} 项待审改动</strong>}
      {fileWarning(file) && <strong> · {fileWarning(file)}</strong>}
    </li>)}</ul>
    {!discard && review.kind === "round" && <p>{evidenceLimit(review)}</p>}
    {!discard && !!review.followUp?.comments.length && <p>上轮的 {review.followUp.comments.length} 条批注需自行复核。</p>}
    {!discard && <p className="rv-muted">若原文件已有其他改动，系统将停止写入。此操作不会提交或推送 Git。</p>}
    <div className="rv-actions">
      <button type="button" ref={cancel} className="btn btn-line" onClick={onCancel}>取消</button>
      <button type="button" className={discard ? "btn btn-danger-soft" : "btn btn-primary"}
        onClick={onConfirm} disabled={disabled}>{discard ? "确认放弃" : "确认采纳"}</button>
    </div>
  </dialog>;
}

function ReviewSheet({ review, scope, locked, receipt, checkpoint, onApply, onDiscard, onRollback, onSubmit, onReload, focused, onExit, move, ...props }: ReviewPageProps & {
  move: Move;
  review: ReviewSnapshot; scope: string; locked: boolean; onApply: () => void;
  receipt?: Receipt;
  checkpoint: ReviewCheckpoint;
  onDiscard: () => void;
  onReload: () => void;
  focused: boolean; onExit: () => void;
  onRollback: RollbackHandler;
  onSubmit: (comments: ReviewComment[], session: ReviewSession, onSaved: () => void) => void;
}) {
  // Never attach an unfinished comment to a new candidate, even when paths and line numbers match.
  const key = sessionKey(scope, review);
  const [memory] = useState<ReviewSession>(() => props.session?.get(key)
    ?? { path: "", positions: new Map(), comments: [] });
  const { path, index, seen, next, count, toggle, select, saver, positionReader } = useReviewProgress(review, props, memory);
  const [comments, setComments] = useState(memory.comments);
  useLayoutEffect(() => {
    checkpoint.current = saver?.flush;
    return () => { checkpoint.current = undefined; };
  }, [checkpoint, saver]);
  useLayoutEffect(() => {
    // A lost POST response can still be confirmed by the next read. Never
    // clear a later edit or someone else's feedback on the same candidate.
    if (!memory.requestId || !review.feedback.some(item =>
      item.requestId === memory.requestId && item.digest === review.digest)) return;
    void clearReview(review, props, memory);
    setComments([]);
  }, [review, memory]);
  const [evidence, setEvidence] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [previous, setPrevious] = useState<ReviewFollowUpComment>();
  const [selectedNote, setSelectedNote] = useState<ReviewFollowUpComment>();
  const comparison = selectedNote && review.followUp?.comments.includes(selectedNote) ? selectedNote : undefined;
  const grid = useRef<HTMLDivElement>(null);
  const evidenceButton = useRef<HTMLButtonElement>(null);
  function openComparison(note: ReviewFollowUpComment) {
    // Keep the invoking button mounted and visible even if resizing folds the side pane.
    setEvidence(true);
    setCollapsed(false);
    setSelectedNote(note);
  }
  function closeComparison() {
    setSelectedNote(undefined);
    if (!evidenceButton.current?.offsetWidth) setEvidence(false);
  }
  const commentButton = useRef<HTMLButtonElement>(null);
  const [choosing, setChoosing] = useState(false);
  const [filter, setFilter] = useState("");
  const [picker, setPicker] = useState(false);
  const [focusRequest, requestFocus] = useState<{ path: string; target: "picker" | "diff"; source: Element | null }>();
  const pickerDialog = useRef<HTMLDialogElement>(null);
  const [rollbackKey, setRollbackKey] = useState(0);
  const [confirm, setConfirm] = useState<"apply" | "discard" | null>(null);
  const files = useMemo(() => review.files.map(file => {
    const lines = parseReviewDiff(file.diff);
    const additions = lines.filter(line => line.kind === "add").length;
    const deletions = lines.filter(line => line.kind === "delete").length;
    return { file, lines, additions, deletions };
  }), [review.files]);
  const current = files[index];
  const [view, setView] = useState<View>();
  const [width, setWidth] = useState(0);
  const [jump, setJump] = useState<ReviewComment>();
  const writable = !props.readOnly && props.viewerRoleId === "owner" && props.workspaceBinding.workspaceMode === "read-write";
  const unresolved = writable && !!review.conflicts.length && !review.applyHistory && !review.closed && !review.supersededByPlanId;
  const recovery = unresolved && review.digest && review.recovery?.token && review.recovery.paths.length
    ? review.recovery : undefined;
  const compareToken = recovery?.paths.includes(path) ? recovery.token : undefined;
  const changesOnly = !compareToken && view === "changes";
  // Recovery uses live project lines. Never project the original candidate's
  // notes, saved cursor or scroll position onto this different comparison.
  const comparePositions = useMemo(() => new Map<string, number>(), [recovery?.token]);
  const fileRead = useReviewFile(review, current?.file, changesOnly, props, compareToken);
  const { complete, loading, stale } = fileRead;
  const display = complete ?? current;
  const findAfterLoad = useRef(false);
  const searchable = files.length >= 5;
  const narrow = width <= 675;
  const limited = !focused && width > 940 && width < (searchable ? 1190 : 988);
  const split = !narrow && (view === "split" || (compareToken ? view !== "single" : !view && (!limited || collapsed)));
  const mode: View = changesOnly || (!complete && !loading) ? "changes" : split ? "split" : "single";
  const changeView = (next: View) => {
    if (next === "split" && limited) setCollapsed(true);
    if (next !== "changes") fileRead.retry?.();
    setEvidence(false);
    setView(next);
  };
  useLayoutEffect(() => {
    if (!fileRead.supported || !grid.current) return;
    const node = grid.current;
    const measure = () => setWidth(node.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [fileRead.supported]);
  useLayoutEffect(() => {
    if (!loading) {
      if (findAfterLoad.current) grid.current?.querySelector<HTMLButtonElement>(".rv-find-toggle")?.click();
      findAfterLoad.current = false;
      return;
    }
    const deferFind = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.defaultPrevented ||
          event.key.toLowerCase() !== "f" || event.isComposing || event.keyCode === 229 ||
          document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') ||
          !grid.current?.querySelector<HTMLElement>(".rv-loading")?.offsetWidth ||
          (event.target !== document.body && !grid.current.closest(".rv-page")?.contains(event.target as Node))) return;
      event.preventDefault();
      findAfterLoad.current = true;
    };
    document.addEventListener("keydown", deferFind);
    return () => document.removeEventListener("keydown", deferFind);
  }, [loading]);
  const query = searchable ? filter.trim().replaceAll("\\", "/").toLowerCase() : "";
  const matches = query ? files.filter(entry => entry.file.path.toLowerCase().includes(query)) : files;
  const notes = comments.filter(note => note.text.trim());
  const currentReview = writable && !stale && !review.closed && !review.supersededByPlanId && !review.conflicts.length;
  const sharing = useMemo(() => {
    const counts = new Map<string, number>();
    const peers = new Map<string, string>();
    const ix = props.outcomes;
    const own = review.kind + ":" + review.id;
    if (ix && currentReview && review.canApply && ix.tasks.has(own)) {
      for (const file of review.files) {
        const items = ix.files.get(ix.pathKey(file.path))?.items;
        if (!items || items.length < 2 || !items.some(item => item.key === own)) continue;
        counts.set(file.path, items.length - 1);
        if (file.path === path) {
          for (const item of items) if (item.key !== own) peers.set(item.key, item.path);
        }
      }
    }
    const choices = props.continuous?.choices?.flatMap(choice => {
      const other = peers.get(choice.entry.key);
      return other && ix?.tasks.get(choice.entry.key)?.taskId === choice.entry.taskId ? [{ ...choice, path: other }] : [];
    }) ?? [];
    return { counts, choices };
  }, [props.outcomes, props.continuous, currentReview, review, path]);
  const source = unresolved ? props.openSource?.(review) : undefined;
  const existing = recovery && !notes.length ? recoveryDraft(review) : undefined;
  const canComment = currentReview && review.canFeedback;
  const hasAnchors = canComment && !loading && display && !display.file.binary && !display.file.unavailableReason &&
    display.lines.some(line => line.oldLine != null || line.newLine != null);
  const canApply = currentReview && review.canApply && files.length > 0;
  const canDiscard = canApply && canComment && review.kind === "direct" && review.state === "ready" &&
    !!review.digest && !review.applyHistory && !review.feedback.length;
  const pending = notes.length > 0;
  // A shrinking work list only says that no other item is waiting. A read
  // failure, a conflict or a partial write is not a successful decision.
  const endOfQueue = props.continuous?.pendingCount === 0 && (props.continuous.size ?? props.continuous.total) > 1 &&
    !locked && !loading && !receipt && !pending && !canApply && !canComment;
  const decided = !fileRead.warning && !review.conflicts.length && review.applyHistory?.status !== "partial" &&
    (review.state === "applied" || review.state === "discarded" || review.closed || review.supersededByPlanId ||
      review.applyHistory?.status === "available" || review.applyHistory?.status === "reverted");
  useLayoutEffect(() => {
    const dialog = pickerDialog.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.querySelector("input")?.focus();
    return () => dialog.close();
  }, [picker]);
  useLayoutEffect(() => {
    // Keep the active file visible after clearing a filter or jumping to the
    // next unread file. Never move keyboard focus away from the diff.
    if (!query) grid.current?.querySelector(".rv-files button[aria-current]")?.scrollIntoView({ block: "nearest" });
  }, [path, query]);
  useLayoutEffect(() => { setEvidence(false); }, [focused]);
  useLayoutEffect(() => {
    props.session?.set(key, memory);
  }, [key, memory, props.session]);
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current || !props.onOpened) return;
    opened.current = true;
    props.onOpened();
  }, [props.onOpened]);
  const cancelSelection = useCallback(() => {
    setChoosing(false);
    commentButton.current?.focus();
  }, []);
  useEffect(() => {
    // Let native dialogs, the comment editor and any open workbench overlays
    // handle their own Escape before considering the review below them.
    function handleKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key !== "Escape" || confirm || picker || comparison ||
          document.querySelector(".rv-jump-dialog[open]")) return;
      const page = grid.current?.closest(".rv-page");
      if (!page || (event.target !== document.body && !page.contains(event.target as Node))) return;
      const details = (event.target as HTMLElement).closest<HTMLDetailsElement>("details[open]");
      if (details) {
        details.open = false;
        details.querySelector("summary")?.focus();
      } else if (page.querySelector(".rollback-confirm")) {
        setRollbackKey(k => k + 1);
        requestAnimationFrame(() => page.querySelector<HTMLButtonElement>(".rv-actions .btn-ghost")?.focus());
      } else if (choosing) {
        cancelSelection();
      } else if (evidence && evidenceButton.current?.offsetWidth) {
        setEvidence(false);
        evidenceButton.current.focus();
      } else if (focused) {
        onExit();
      } else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [cancelSelection, choosing, confirm, evidence, focused, onExit, picker, comparison]);
  const updateComments = (next: ReviewComment[]) => {
    memory.comments = next.filter(item => item.text.trim());
    memory.requestId = undefined;
    memory.recoveryToken = undefined;
    if (memory.comments.length) {
      memory.cleared = false;
      props.session?.set(key, memory);
    }
    saver?.changed();
    setComments(next);
  };
  const submitNotes = (token?: string) => {
    if (locked) return;
    if (!memory.requestId || memory.recoveryToken !== token) memory.requestId = crypto.randomUUID();
    memory.recoveryToken = token;
    memory.cleared = false;
    props.session?.set(key, memory);
    saver?.changed();
    void saver?.flush();
    onSubmit(notes, memory, () => updateComments([]));
  };
  const dismissPicker = () => {
    setPicker(false);
    setFilter("");
    if (picker) requestFocus({ path, target: "picker", source: document.activeElement });
  };
  const switchFile = (next: string, target?: "picker" | "diff") => {
    dismissPicker();
    const destination = target ?? (picker ? "picker" : undefined);
    requestFocus(destination ? { path: next, target: destination, source: document.activeElement } : undefined);
    findAfterLoad.current = false;
    setJump(undefined);
    setPrevious(undefined);
    setChoosing(false);
    select(next);
    setEvidence(false);
    setComments(notes);
  };
  // The controls in the loading shell are replaced when the full file arrives.
  // A deliberate move elsewhere (including Ctrl+F) always wins over a deferred jump.
  useLayoutEffect(() => {
    if (!focusRequest) return;
    const cancel = () => requestFocus(undefined);
    if (loading) {
      document.addEventListener("focusin", cancel, { once: true });
      return () => document.removeEventListener("focusin", cancel);
    }
    cancel();
    if (path !== focusRequest.path ||
        (document.activeElement !== document.body && document.activeElement !== focusRequest.source)) return;
    const control = grid.current?.querySelector<HTMLElement>(focusRequest.target === "diff" ? ".rv-scroll" : ".rv-file-picker");
    if (control?.offsetWidth) control.focus({ preventScroll: true });
    else if (focusRequest.target === "picker") grid.current?.querySelector<HTMLElement>(".rv-files button[aria-current]")?.focus();
  }, [focusRequest, loading, path]);
  // A second Ctrl+K result may point at another file in the same mounted
  // review. Switch in place so unsent comments and scroll positions survive.
  useLayoutEffect(() => {
    const target = props.initialPath;
    if (props.searchEntry && target && target !== path && files.some(entry => entry.file.path === target)) switchFile(target);
  }, [props.searchEntry, props.initialPath]);
  const locate = (note: ReviewComment) => {
    switchFile(note.path);
    const preview = files.find(item => item.file.path === note.path);
    if (view === "changes" && !preview?.lines.some(line => (note.side === "old" ? line.oldLine : line.newLine) === note.line)) {
      setView(undefined);
    }
    setJump(note);
  };
  useLayoutEffect(() => {
    if (!jump || jump.path !== path || loading) return;
    const frame = requestAnimationFrame(() => {
      const area = grid.current?.querySelector<HTMLElement>(".rv-scroll");
      const line = area?.querySelector<HTMLElement>('[data-anchor="' + jump.side + jump.line + '"]')?.closest<HTMLElement>(".rv-line");
      (line ?? area)?.focus({ preventScroll: true });
      line?.scrollIntoView({ block: "center", inline: "nearest" });
      setJump(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [jump, loading, path]);
  const fileOption = ({ file }: typeof files[number]) => {
    const count = notes.filter(note => note.path === file.path).length;
    return file.path + (count ? " · " + count + " 条批注" : "") + (seen.has(file.path) ? " · 已看" : "");
  };
  const warningFor = (file: ReviewFile) => recovery?.paths.includes(file.path) ? "冲突" : fileWarning(file);
  // Only this path is blocked. Leave existing marks removable even when
  // a later edit has made its original comparison unavailable.
  const cannotMark = !seen.has(path) && review.conflicts.includes(path) && !!current &&
    !current.file.binary && !current.file.truncated &&
    (!!current.file.unavailableReason || (!complete && !current.file.diff));
  const controls = current && <>
      {searchable ? <button type="button" className="rv-file-picker rv-picker-button"
        aria-label="选择审查文件" aria-haspopup="dialog" title={path}
        onClick={() => { setFilter(""); setPicker(true); }}>
        <span>{fileOption(current)}</span>
        {warningFor(current.file) && <strong>{warningFor(current.file)}</strong>}
        <ChevronDownIcon />
      </button> : <select className="rv-file-picker" aria-label="选择审查文件" value={path}
        onChange={event => switchFile(event.target.value, "picker")}>
        {files.map(entry => <option key={entry.file.path} value={entry.file.path}>
          {fileOption(entry)}{warningFor(entry.file) && " · " + warningFor(entry.file)}
        </option>)}
      </select>}
      {review.digest && !compareToken && <button type="button" className="btn btn-line rv-mark" aria-pressed={seen.has(path)}
        disabled={cannotMark}
        title={cannotMark ? "文件存在冲突，暂时无法核对内容" : seen.has(path) ? "取消此文件的已看标记" : saver
          ? "标记此文件已看，不会采纳改动" : "仅在当前窗口记下已看，不会采纳文件"} onClick={toggle}>
        {seen.has(path) && <CheckIcon />} {seen.has(path) ? "已看" : "标为已看"}
      </button>}
      {review.digest && !recovery && files.length > 1 && <button type="button" className="btn btn-ghost rv-next"
        disabled={!next} onClick={() => { if (next) switchFile(next, "diff"); }}>下一未看 →</button>}

  </>;
  const fileList = (
    <nav className={"rv-files" + (searchable ? "" : " rv-tabs")} aria-label="变更文件">
      {!picker && <h3>变更文件</h3>}
      {searchable && <label className="rv-file-filter">
        <SearchIcon />
        <input type="search" className="ctrl" aria-label="筛选文件路径" placeholder="筛选路径" autoComplete="off"
          spellCheck={false} value={filter} onChange={event => setFilter(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape" && filter) {
              event.preventDefault();
              setFilter("");
            } else if (event.key === "Enter" && matches.length) {
              event.preventDefault();
              switchFile(matches[0].file.path, picker ? "picker" : "diff");
            } else if (event.key === "ArrowDown" && matches.length) {
              event.preventDefault();
              event.currentTarget.closest("nav")?.querySelector("button")?.focus();
            }
          }} />
      </label>}
      {!matches.length && <p className="rv-hint" role="status">没有匹配的文件</p>}
      {matches.map(entry => {
        const { file, additions, deletions } = entry;
        const count = notes.filter(note => note.path === file.path).length;
        const split = file.path.lastIndexOf("/") + 1;
        return <button type="button" key={file.path} aria-label={fileOption(entry)} title={file.path}
          aria-current={file.path === path ? "true" : undefined} onClick={() => switchFile(file.path)}>
          <span className="rv-row">
            <strong>{seen.has(file.path) ? <CheckIcon /> : <CodeIcon />} {file.path.slice(split)}</strong>
            {count > 0 && <span className="rv-count">{count} 条</span>}
          </span>
          {split > 0 && <code>{file.path.slice(0, split)}</code>}
          <span className="rv-file-stat">
            {fileLabel[file.status]}
            {warningFor(file) ? " · " + warningFor(file) : <>
              <span className="rv-positive">+{additions}</span><span className="rv-negative">−{deletions}</span>
            </>}
          </span>
        </button>;
      })}
    </nav>
  );
  return (
    <>
      <div className="rv-meta">
        <span className="rv-status" aria-live="polite">{receipt ? writeLabel(receipt) : stateLabel(review, stale)}</span>
        <span>{review.kind === "direct" ? "快速修改 · 未经独立验收"
          : "按方案实施" + (review.planVersion ? " · 方案 v" + review.planVersion : "")}</span>
        {files.length > 0 && !recovery && <span className="rv-progress" role="status" aria-live="polite">
          {review.digest ? "我已看 " + count + " / " + files.length : files.length + " 个文件"}
        </span>}
        {files.length > 0 && !files.some(({ file }) => fileWarning(file)) && <span className="rv-totals">
          <span className="rv-positive">+{files.reduce((sum, file) => sum + file.additions, 0)}</span>
          <span className="rv-negative">−{files.reduce((sum, file) => sum + file.deletions, 0)}</span>
        </span>}
        {sharing.counts.has(path) && <SameFile key={path} count={sharing.counts.get(path)!}
          choices={sharing.choices} move={move} blocked={locked} />}
        {fileRead.supported && !stale && !(compareToken && (narrow || fileRead.warning)) && <div className="rv-views" role="group" aria-label="差异视图">
          {(Object.keys(views) as View[]).map(option => (option !== "split" || !narrow) && !(compareToken && option === "changes") &&
            <button type="button" key={option} aria-pressed={mode === option}
              disabled={option !== "changes" && !!fileRead.warning && !fileRead.retry}
              onClick={() => changeView(option)}>{views[option]}</button>)}
        </div>}
        <button type="button" className="btn btn-ghost rv-side-toggle" aria-expanded={!collapsed}
          aria-controls="rv-context" onClick={() => setCollapsed(!collapsed)}>
          <PanelRightIcon />{collapsed ? "展开审阅栏" : "收起审阅栏"}
        </button>
        <button type="button" ref={evidenceButton} className="btn btn-line rv-evidence-toggle" aria-pressed={evidence}
          onClick={() => {
            setChoosing(false);
            setEvidence(!evidence);
          }}>
          {evidence ? <CodeIcon /> : <ShieldIcon />}
          {evidence ? "文件差异" : review.followUp?.comments.length ? "验收与批注 · " + review.followUp.comments.length : "验收记录"}
        </button>
      </div>
      {fileRead.warning && !(stale && review.conflicts.length) && <div className={stale ? "rv-alert" : "rv-file-warning"} role={stale ? "alert" : "status"}>
        {fileRead.warning}
        {fileRead.retry && <button type="button" className="btn btn-ghost" onClick={fileRead.retry}>重试</button>}
      </div>}
      {recovery ? <div className="rv-alert rv-recovery" role="alert">
        <div>
          <strong>{stale ? "项目又有更新，请刷新审查。" : recovery.paths.length === 1
            ? <><code title={recovery.paths[0]}>{path === recovery.paths[0] ? path :
                <button type="button" className="rv-conflict-file" onClick={() => switchFile(recovery.paths[0], "diff")}>{recovery.paths[0]}</button>}</code> 已有新改动</>
            : recovery.paths.length + " 个文件已有新改动"}</strong>
          <p>{existing ? "已保留重做方案。" :
            pending ? "将带入 " + notes.length + " 条待提交批注。" : ""}仅供对照，不会覆盖当前文件。</p>
          {recovery.paths.length > 1 && <details>
            <summary>查看冲突文件</summary>
            <ul>{recovery.paths.map(name => <li key={name}>
              {path !== name && files.some(entry => entry.file.path === name)
                ? <button type="button" className="rv-conflict-file" onClick={() => switchFile(name, "diff")}>{name}</button>
                : name}
            </li>)}</ul>
          </details>}
        </div>
        <div className="rv-actions">
          {source && <button type="button" className="btn btn-ghost" disabled={locked} onClick={source}>回原对话</button>}
          {stale ? <button type="button" className="btn btn-primary" disabled={locked}
            onClick={onReload}>刷新后查看</button> : <button type="button" className="btn btn-primary" aria-disabled={locked}
            onClick={() => {
              // Keep the opener focused through the request so the native
              // dialog can return keyboard users here after cancellation.
              if (locked) return;
              if (existing) props.onRevise(existing, review.conversationId);
              else submitNotes(recovery.token);
            }}>
            {existing ? "继续重做" : "按最新版重做"}
          </button>}
        </div>
      </div> : review.conflicts.length > 0 && !review.supersededByPlanId && <div className="rv-alert" role="alert">
        <strong>检测到冲突，无法直接采纳。</strong>
        {source && <button type="button" className="btn btn-line rv-resume" disabled={locked} onClick={source}>回原对话</button>}
        {source && <span>可基于最新内容重新发起修改。</span>}
        <ul>{review.conflicts.map((reason, i) => <li key={i}>
          {files.some(entry => entry.file.path === reason) && path !== reason
            ? <button type="button" className="rv-conflict-file" onClick={() => switchFile(reason, "diff")}>{reason}</button>
            : reason}
        </li>)}</ul>
      </div>}
      {comparison && props.viewerRoleId === "owner" && review.followUp &&
        <RevisionCompareDialog note={comparison} review={review} source={review.followUp}
          fetchJson={props.fetchJson} onClose={closeComparison} />}
      {picker && <dialog className="rv-dialog rv-picker-dialog" ref={pickerDialog} aria-label="选择审查文件"
        onCancel={event => { event.preventDefault(); dismissPicker(); }}>
        <div className="rv-row">
          <h3>变更文件</h3>
          <button type="button" className="btn btn-ghost" aria-label="关闭文件列表" onClick={dismissPicker}><CloseIcon /></button>
        </div>
        {fileList}
      </dialog>}
      <div ref={grid} data-complete={fileRead.supported || undefined}
        className={"rv-grid" + (evidence ? " rv-show-evidence" : "") + (collapsed ? " rv-collapsed" : "")}>
        {!picker && fileList}
        {loading ? <div className="rv-diff rv-loading" aria-busy="true">
          <div className="rv-row rv-file-head"><code>{path}</code>{controls}</div>
          <p role="status" className="rv-hint">正在读取完整文件…</p>
        </div> : display ? <ReviewDiff key={path} file={display.file} lines={display.lines} full={!!complete} split={!!complete && split}
          positions={compareToken ? comparePositions : memory.positions} positionReader={compareToken ? undefined : positionReader}
          cursors={compareToken ? undefined : memory.cursors} onProgress={compareToken ? undefined : saver?.changed} previous={previous}
          recovery={!!compareToken && !!complete}
          choosing={Boolean(choosing && hasAnchors)} onChoice={() => setChoosing(false)}
          controls={controls}
          comments={compareToken ? [] : comments} onComments={updateComments} acceptance={review.acceptance} enabled={canComment} locked={locked} />
          : <div className="rv-hint">没有可显示的文件差异。</div>}
        <aside className="rv-evidence" id="rv-context" aria-label="验收详情">
          <ReviewEvidence review={review} notes={notes} onLocate={locate}
            context={props.conversation} projectId={props.workspaceBinding.projectId}
            onCompare={props.viewerRoleId === "owner" && !locked && !stale ? openComparison : undefined}
            onRevise={canComment && !locked ? draft => props.onRevise(draft, review.conversationId) : undefined}
            onInspect={note => {
              // Prior line numbers describe another candidate. Open the file without inventing a line match.
              switchFile(note.path, "diff");
              setPrevious(note);
            }} />
          {props.viewerRoleId === "owner" && props.conversation && <ReviewConversation review={review}
            context={props.conversation} binding={props.workspaceBinding} fetchJson={props.fetchJson} />}
        </aside>
      </div>
      {!receipt && <footer className="rv-foot">
        {canDiscard && <button type="button" className="btn btn-ghost rv-discard" disabled={locked || loading || pending}
          onClick={() => setConfirm("discard")}>放弃本次修改</button>}
        {endOfQueue ? <div className="rv-queue-end">
          <span role="status">{decided ? "本次已无待审任务" : "暂无其他待审任务"}</span>
          <button className="btn btn-line" type="button" onClick={props.onBack}>返回列表</button>
        </div> : <div className="rv-guidance">
          {review.supersededByPlanId ? (review.feedback.some(item => item.comments.length)
            ? "新方案已保存，可在验收记录中查阅原批注。" : "新方案已保存。")
            : choosing && hasAnchors ? "点选一行，或用 ↑ ↓ 选择行号后按回车。"
            : !writable ? "当前视角只读" : pending && canComment ? notes.length >= 50 ? "已达每批 50 条批注上限。" : "提交后先生成返修方案，确认前不会实施。"
            : review.applyHistory?.status === "available" ? "已保留原文件快照。" : ""}
        </div>}
        <div className="rv-actions">
          {hasAnchors && <button ref={commentButton} className="btn btn-line rv-start-note" type="button"
            aria-pressed={choosing} disabled={locked || notes.length >= 50}
            onClick={() => {
              setEvidence(false);
              setChoosing(!choosing);
            }}><PencilIcon />{choosing ? "取消选行" : "添加批注"}</button>}
          {canComment && pending && <button className="btn btn-primary" type="button" disabled={locked || loading}
            onClick={() => submitNotes()}>提交返修 · {notes.length}</button>}
          {canApply && <button className="btn btn-primary" type="button" disabled={locked || loading || pending}
            onClick={() => setConfirm("apply")}>采纳改动</button>}
          {review.applyHistory && <RollbackAction key={rollbackKey} kind={review.kind} id={review.id} history={review.applyHistory}
            disabled={locked || loading || stale || !writable} onRollback={onRollback} />}
        </div>
      </footer>}
      {confirm && (confirm === "discard" ? canDiscard : canApply) && <ReviewDecisionDialog review={review} shared={sharing.counts}
        discard={confirm === "discard"} onCancel={() => setConfirm(null)} disabled={locked || loading || pending}
        onConfirm={() => {
          setConfirm(null);
          if (confirm === "discard") onDiscard();
          else onApply();
        }} />}
    </>
  );
}

function ReviewWorkspace({ scope, ...props }: ReviewPageProps & { scope: string }) {
  const { kind, id, viewerRoleId, fetchJson, postJson, workspaceBinding, session } = props;
  const [snapshot, setSnapshot] = useState<ReviewSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const write = useRef<Receipt | undefined>(undefined);
  const onRevise = useRef(props.onRevise);
  useLayoutEffect(() => { onRevise.current = props.onRevise; }, [props.onRevise]);
  const { continuous } = props;
  const showQueue = continuous && (continuous.size ?? continuous.total) > 1 && viewerRoleId === "owner";
  const [focused, setFocused] = useState(continuous?.focused ?? false);
  useLayoutEffect(() => { continuous?.onFocusedChange?.(focused); }, [focused, continuous?.onFocusedChange]);
  const checkpoint = useRef<ReviewCheckpoint["current"]>(undefined);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusAfterMove = useRef(continuous?.focused !== undefined);
  useLayoutEffect(() => {
    if (!focusAfterMove.current || loading) return;
    focusAfterMove.current = false;
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, [loading]);
  const focusToggle = useRef<HTMLButtonElement>(null);
  const refreshSource = useRef<HTMLButtonElement | null>(null);
  // Disabling the refresh button drops keyboard focus. Restore it only if
  // the user has not moved elsewhere while waiting for the new snapshot.
  useLayoutEffect(() => {
    const button = refreshSource.current;
    if (!button) return;
    const cancel = () => { refreshSource.current = null; };
    if (loading) {
      document.addEventListener("focusin", cancel, { once: true });
      return () => document.removeEventListener("focusin", cancel);
    }
    cancel();
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
  }, [loading]);
  const exitFocus = useCallback(() => {
    setFocused(false);
    focusToggle.current?.focus();
  }, []);
  useEffect(() => {
    if (!focused) return;
    // Restore the project rail before the workbench focuses its search box.
    function revealNavigation(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !event.isComposing &&
        !document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) setFocused(false);
    }
    window.addEventListener("keydown", revealNavigation, true);
    return () => window.removeEventListener("keydown", revealNavigation, true);
  }, [focused]);
  const active = useRef(false);
  const read = useRef<AbortController | null>(null);
  const encoded = encodeURIComponent(id);
  const endpoint = "/api/reviews/" + kind + "/" + encoded;
  const load = useCallback(async (manual = false) => {
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setLoading(true);
    try {
      const next = await fetchJson<ReviewSnapshot>(endpoint + "?viewerRoleId=" + encodeURIComponent(viewerRoleId), controller.signal);
      if (controller.signal.aborted) return;
      if (next.kind !== kind || next.id !== id || next.targetRoot !== workspaceBinding.root
        || (!next.digest && (next.canApply || next.canFeedback || next.recovery))) {
        throw new Error("项目或审查版本不一致，请重新打开审查。");
      }
      const sent = write.current;
      if (sent?.phase === "pending") return;
      if (sent && sent.candidate === next.candidateId) {
        const resolved = confirmedIn(next, sent);
        if (sent.phase === "confirmed" && !resolved) throw new Error("审查记录尚未更新，请稍后刷新。");
        // A rollback can start from partial writes or conflicts. Seeing them
        // again says nothing about whether that rollback reached the server.
        const freshConflict = sent.operation !== "rollback" && sent.operation !== "resolve" &&
          (next.conflicts.length > 0 || next.applyHistory?.status === "partial");
        if (sent.phase === "unknown" && !resolved && !manual && !freshConflict) {
          throw new Error("请刷新审查以核对结果。");
        }
        if (resolved && sent.phase === "unknown") setMessage("");
      }
      const key = sessionKey(scope, next);
      if (session && !session.has(key)) {
        const restored = await restoreReview(next, props);
        if (controller.signal.aborted) return;
        if (restored) session.set(key, restored);
      }
      write.current = undefined;
      setReceipt(undefined);
      setSnapshot(next);
      setLoadError("");
      // Even if the POST acknowledgement went missing, the saved record
      // confirms this attempt. Don't open a draft against a newer baseline.
      if (sent?.operation === "resolve" && sent.phase !== "rejected" && sent.candidate === next.candidateId &&
          sent.requestId && confirmedIn(next, sent) && !next.supersededByPlanId) {
        const draft = recoveryDraft(next, sent.requestId);
        if (draft) onRevise.current(draft, next.conversationId);
        else if (next.recovery) setMessage("项目文件又有更新，请按最新版重新生成方案。");
      }
    } catch (error) {
      if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "无法读取审查记录");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [endpoint, fetchJson, id, kind, viewerRoleId, workspaceBinding.root, scope, session, props.readOnly]);

  useEffect(() => {
    active.current = true;
    void load();
    return () => { active.current = false; read.current?.abort(); };
  }, [load, continuous?.revisionKey, props.refreshKey]);

  const blocked = Boolean(props.busy || loading || working || receipt);
  const { move, moving, moveError } = useReviewMove(continuous, blocked, focused, checkpoint);
  const locked = Boolean(blocked || moving || loadError);
  const identity = { workspaceBinding, viewerRoleId };
  const perform = async (operation: Operation, action: () => Promise<string | void>, requestId?: string) => {
    if (locked || !snapshot || !active.current || write.current) return;
    const update = (phase: Receipt["phase"]) => {
      write.current = { operation, phase, candidate: snapshot.candidateId, requestId };
      if (active.current) setReceipt(write.current);
    };
    update("pending");
    setWorking(true);
    setMessage("");
    try {
      const warning = await action();
      update("confirmed");
      if (active.current && warning) setMessage(warning);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      update(status && status >= 400 && status < 500 ? "rejected" : "unknown");
      if (active.current && error instanceof Error && !(error instanceof TypeError)) setMessage(error.message);
    } finally {
      if (active.current) {
        await load();
        if (active.current) await props.onRefresh().catch(() => {
          if (active.current) setMessage(previous => previous || "请刷新工作台以查看最新状态。");
        });
        if (active.current) setWorking(false);
      }
    }
  };
  const forget = async () => {
    if (!active.current) return;
    const key = sessionKey(scope, snapshot!);
    const memory = session?.get(key);
    session?.delete(key);
    await clearReview(snapshot!, props, memory);
  };
  const apply = () => perform("apply", async () => {
    const common = { ...identity, reviewDigest: snapshot!.digest, confirmed: true };
    const direct = kind === "direct";
    const url = direct ? "/api/direct-builds/" : "/api/development/rounds/";
    const result = await postJson<{ id: string; candidateId: string; state: string; closureWarning?: string }>(
      url + encoded + "/apply", direct ? common : {
        ...common, requestId: crypto.randomUUID(), expectedRevision: snapshot!.revision,
        manifestHash: snapshot!.manifestHash, closeAfterApply: true,
      });
    if (result?.id !== id || result.candidateId !== snapshot!.candidateId || result.state !== "applied") {
      throw new Error("未能确认采纳结果。");
    }
    await forget();
    if (result.closureWarning) return "已采纳，收尾未完成。" + result.closureWarning;
  });
  const discard = () => perform("discard", async () => {
    const result = await postJson<{ id: string; state: string }>(endpoint + "/discard",
      { ...identity, digest: snapshot!.digest, confirmed: true });
    if (result?.id !== id || result.state !== "discarded") throw new Error("未能确认放弃结果。");
    await forget();
  });
  const rollback: RollbackHandler = (_, __, paths) => perform("rollback", async () => {
    const resource = kind === "round" ? "rounds" : "direct-builds";
    const result = await postJson<ReviewSnapshot["applyHistory"]>("/api/development/" + resource + "/" + encoded + "/rollback",
      { ...identity, confirmed: true, paths });
    if (result?.status !== "reverted" || result.paths?.length !== paths.length ||
        !paths.every((path, i) => path === result.paths[i])) throw new Error("未能确认回退结果。");
  });
  const submit = (comments: ReviewComment[], memory: ReviewSession, onSaved: () => void) => {
    const { requestId, recoveryToken: token } = memory;
    const action = token ? "resolve" : "feedback";
    return perform(action, async () => {
      const result = await postJson<ReviewFeedback>(endpoint + "/" + action, {
        ...identity, digest: snapshot!.digest, requestId, comments, ...(token && { token }),
      });
      if (result?.digest !== snapshot!.digest || result.requestId !== requestId || !result.draft ||
          (token && result.draft.reviewSource?.recoveryToken !== token)) {
        throw new Error(token ? "未能确认重做方案，请刷新审查。" : "未能确认返修结果。");
      }
      if (token) return; // Wait for the refreshed review to confirm the latest project version.
      await forget();
      if (!active.current) return;
      onSaved();
      props.onRevise(result.draft, snapshot!.conversationId);
    }, requestId);
  };

  const back = () => { props.onBack(); props.searchEntry?.restore?.(); };
  return (
    <section className={"rv-page" + (focused ? " rv-focused" : "")} aria-label="审查改动" aria-busy={working || loading || moving}>
      <header className="rv-row rv-head">
        <button ref={props.searchEntry?.focusBack} type="button" className="btn btn-ghost" disabled={working}
          onClick={back}>← 返回</button>
        <h2 ref={heading} tabIndex={-1} title={snapshot?.title}>{snapshot?.title || "审查改动"}</h2>
        {showQueue && <ReviewNavigation queue={continuous} blocked={blocked} moving={moving} move={move} />}
        {snapshot && <button type="button" className="btn btn-line rv-focus-toggle" ref={focusToggle}
          aria-pressed={focused} title={focused ? "退出专注审查（Esc）" : "收起导航和验收栏，展开文件差异"}
          onClick={() => setFocused(!focused)}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d={focused ? "M1 5H5V1M11 1V5H15M1 11H5V15M11 15V11H15" : "M1 6V1H6M10 1H15V6M1 10V15H6M10 15H15V10"} />
          </svg>{focused ? "退出专注" : "专注审查"}
        </button>}
        <button type="button" className="btn btn-ghost" disabled={loading || working || moving} aria-label="刷新审查"
          title="刷新审查" onClick={event => {
            if (document.activeElement === event.currentTarget) refreshSource.current = event.currentTarget;
            setMessage("");
            void load(true);
          }}><RefreshIcon />{receipt && loadError && <span>刷新审查</span>}</button>
      </header>
      {moveError && showQueue && <div className="rv-alert" role="alert">{moveError}</div>}
      {(loadError || message) && <div className="rv-alert" role="alert">{[message, loadError].filter(Boolean).join(" ")}</div>}
      {loading && !snapshot && <p className="rv-hint" role="status">正在读取文件差异…</p>}
      {snapshot && <ReviewSheet key={snapshot.candidateId + ":" + snapshot.digest} {...props} scope={scope} review={snapshot} locked={locked} receipt={receipt}
        focused={focused} onExit={exitFocus} checkpoint={checkpoint} onBack={back} move={move}
        onApply={apply} onDiscard={discard} onRollback={rollback} onSubmit={submit} onReload={() => { setMessage(""); void load(true); }} />}
    </section>
  );
}

export function ReviewPage(props: ReviewPageProps) {
  const { instanceId, epoch, root, projectId } = props.workspaceBinding;
  const scope = JSON.stringify([instanceId, epoch, root, projectId, props.viewerRoleId, props.kind, props.id]);
  return <ReviewWorkspace key={scope} scope={scope} {...props} />;
}
