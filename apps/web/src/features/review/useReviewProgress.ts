import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReviewSnapshot } from "../../../../../packages/contracts/review.ts";
import type { ReviewPageProps, ReviewSession } from "./ReviewPage.tsx";
import { registerDraftFlushHandler, type DesktopBridge, type DraftFlushResult } from "../../platform.ts";

type Bridge = NonNullable<DesktopBridge["reviewProgress"]>;
// Serialize writes with reopen and clear. Each IPC checks the active project
// asynchronously, so parallel requests could otherwise land out of order.
let pending = Promise.resolve();
function checkpoint(payload: Parameters<Bridge>[0]): ReturnType<Bridge> {
  const request = pending.then(() => window.desktopAPI!.reviewProgress!(payload)).catch(() => ({ ok: false }));
  pending = request.then(() => {});
  return request;
}

function scope(review: ReviewSnapshot, props: ReviewPageProps) {
  const { root, projectId, workspaceMode } = props.workspaceBinding;
  if (!window.desktopAPI?.reviewProgress || props.readOnly || workspaceMode !== "read-write" ||
      props.viewerRoleId !== "owner" || !review.digest) return;
  const { kind, id, candidateId, digest } = review;
  return { workspaceRoot: root, projectId, viewer: props.viewerRoleId, kind, id, candidateId, digest };
}

export function sessionKey(scope: string, review: ReviewSnapshot) {
  return JSON.stringify([scope, review.candidateId, review.digest]);
}

// A changed project file blocks adoption, but the old candidate and its line
// numbers still identify the owner's notes. Keep those through a restart too.
function keepsProgress(review: ReviewSnapshot) {
  return review.canFeedback || review.canApply || (!!review.conflicts.length && !!review.files.length &&
    !review.closed && !review.supersededByPlanId && !review.applyHistory);
}

export async function restoreReview(review: ReviewSnapshot, props: ReviewPageProps): Promise<ReviewSession | undefined> {
  const target = scope(review, props);
  if (!target || !keepsProgress(review)) return;
  const { progress } = await checkpoint(target);
  if (!progress) return;
  if (progress.requestId && review.feedback.some(item => item.requestId === progress.requestId && item.digest === review.digest)) {
    await checkpoint({ ...target, progress: null });
    return;
  }
  const paths = new Set(review.files.map(file => file.path));
  if (!paths.has(progress.path)) return;
  return {
    path: progress.path,
    seen: new Set(progress.seen.filter(name => paths.has(name))),
    positions: new Map(progress.positions.filter(([name, top]) =>
      paths.has(name.replace(/\0full$/, "")) && Number.isFinite(top) && top >= 0)),
    cursors: new Map(progress.cursors?.filter(([name]) => paths.has(name.replace(/\0full$/, "")))),
    comments: progress.comments.filter(note => paths.has(note.path) && note.text.trim()),
    requestId: progress.requestId,
    recoveryToken: progress.recoveryToken,
  };
}

export async function clearReview(review: ReviewSnapshot, props: ReviewPageProps, memory?: ReviewSession) {
  if (memory) {
    memory.cleared = true;
    memory.comments = [];
    memory.requestId = undefined;
    memory.recoveryToken = undefined;
  }
  const target = scope(review, props);
  if (target) await checkpoint({ ...target, progress: null });
}

function desktopSaver(review: ReviewSnapshot, props: ReviewPageProps, memory: ReviewSession,
  capturePosition: () => boolean | undefined) {
  const target = scope(review, props);
  if (!target || !keepsProgress(review)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;
  let saving: Promise<DraftFlushResult> | undefined;
  function flush(): Promise<DraftFlushResult> {
    clearTimeout(timer);
    // Exit can request a checkpoint before Chromium dispatches the next scroll event.
    if (!memory.cleared && capturePosition()) dirty = true;
    if (!dirty || memory.cleared) return saving ?? Promise.resolve({ ok: true, saved: false, dirty: false });
    dirty = false;
    const { path, seen, positions, comments, requestId, recoveryToken } = memory;
    const progress = { path, seen: [...seen ?? []], positions: [...positions],
      cursors: [...memory.cursors ?? []], comments, requestId, recoveryToken };
    const current = checkpoint({ ...target!, progress }).then(({ ok }) => {
      if (saving === current) {
        saving = undefined;
        if (!ok) dirty = true;
      }
      // Scrolling alone should never block exit if local encryption is unavailable.
      const lostDraft = !ok && comments.length > 0;
      return { ok: !lostDraft, saved: ok, dirty: lostDraft, error: lostDraft ? "未能在本机保存审阅批注。" : undefined };
    });
    return saving = current;
  }
  return {
    flush,
    changed() {
      dirty = true;
      clearTimeout(timer);
      timer = setTimeout(() => void flush(), 350);
    },
  };
}

// On the web persist only indices within this tab. No paths, comments, or file contents
// are copied into browser storage. Sort by path so a reordered list stays safe.
function savedProgress(key: string, version: string, paths: string[]) {
  if (!version) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (saved?.version !== version || !Array.isArray(saved.seen)) return;
    const valid = (i: number) => Number.isInteger(i) && i >= 0 && i < paths.length;
    return {
      path: valid(saved.current) ? paths[saved.current] : "",
      seen: new Set<string>(saved.seen.filter(valid).map((i: number) => paths[i])),
    };
  } catch { /* Storage may be disabled. The in-memory session still works. */ }
}

export function useReviewProgress(review: ReviewSnapshot, props: ReviewPageProps, memory: ReviewSession) {
  memory.cursors ??= new Map();
  const { instanceId, epoch, projectId } = props.workspaceBinding;
  const key = "atelier:review:" + JSON.stringify([instanceId, epoch, projectId, props.viewerRoleId, review.kind, review.id]);
  const version = review.digest && JSON.stringify([review.candidateId, review.digest]);
  const paths = useMemo(() => review.files.map(file => file.path).sort(), [review.files]);
  const [saved] = useState(() => !window.desktopAPI?.reviewProgress ? savedProgress(key, version, paths) : undefined);
  const positionReader = useRef<(() => boolean) | null>(null);
  const saver = useMemo(() => desktopSaver(review, props, memory, () => positionReader.current?.()),
    [review, memory, props.readOnly, props.viewerRoleId]);
  useLayoutEffect(() => {
    if (!saver) return;
    const unregister = registerDraftFlushHandler(saver.flush);
    const save = () => { void saver.flush(); };
    window.addEventListener("beforeunload", save);
    return () => {
      unregister();
      window.removeEventListener("beforeunload", save);
      save();
    };
  }, [saver]);
  const [selected, select] = useState(props.initialPath || memory.path || saved?.path || review.recovery?.paths[0] || "");
  const [seen, setSeen] = useState(() => saved?.seen ?? memory.seen ?? new Set<string>());
  const index = Math.max(0, review.files.findIndex(file => file.path === selected));
  const path = review.files[index]?.path ?? "";
  const next = review.files.slice(index + 1).concat(review.files.slice(0, index))
    .find(file => !seen.has(file.path))?.path;
  const count = paths.filter(p => seen.has(p)).length;
  const toggle = () => setSeen(previous => {
    const updated = new Set(previous);
    if (updated.has(path)) updated.delete(path);
    else updated.add(path);
    return updated;
  });

  useLayoutEffect(() => {
    memory.path = path;
    memory.seen = seen;
    if (!version || window.desktopAPI?.reviewProgress) {
      saver?.changed();
      return;
    }
    try {
      sessionStorage.setItem(key, JSON.stringify({
        version, current: paths.indexOf(path), seen: paths.flatMap((p, i) => seen.has(p) ? [i] : []),
      }));
    } catch { /* Session-only fallback above. */ }
  }, [key, version, memory, path, paths, seen, saver]);

  return { path, index, seen, count, next, toggle, select, saver, positionReader };
}
