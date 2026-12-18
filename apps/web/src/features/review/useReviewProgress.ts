import { useLayoutEffect, useMemo, useState } from "react";
import type { ReviewSnapshot } from "../../../../../packages/contracts/review.ts";
import type { ReviewPageProps, ReviewSession } from "./ReviewPage.tsx";

// Persist positions only within this tab. No paths, comments, or file contents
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
  const { instanceId, epoch, projectId } = props.workspaceBinding;
  const key = "atelier:review:" + JSON.stringify([instanceId, epoch, projectId, props.viewerRoleId, review.kind, review.id]);
  const version = review.digest && JSON.stringify([review.candidateId, review.digest]);
  const paths = useMemo(() => review.files.map(file => file.path).sort(), [review.files]);
  const [saved] = useState(() => savedProgress(key, version, paths));
  const [selected, select] = useState(props.initialPath || memory.path || saved?.path || "");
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
    if (!version) return;
    try {
      sessionStorage.setItem(key, JSON.stringify({
        version, current: paths.indexOf(path), seen: paths.flatMap((p, i) => seen.has(p) ? [i] : []),
      }));
    } catch { /* Session-only fallback above. */ }
  }, [key, version, memory, path, paths, seen]);

  return { path, index, seen, count, next, toggle, select };
}
