import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";
import type { State } from "../../types.ts";
import { pending } from "./reviewQueue.ts";

export type OutcomeTask = { key: string; taskId: string; paths: string[]; incomplete: boolean };
export type OutcomeFile = { path: string; items: { key: string; path: string }[] };
export type OutcomeIndex = {
  tasks: Map<string, OutcomeTask>;
  files: Map<string, OutcomeFile>;
  pathKey: (path: string) => string;
  incomplete: boolean;
};

// A queue-only refresh can advance a work row before the files arrive.
export function matchesOutcome(item: WorkSummary, source?: { taskId?: string; updatedAt: string }) {
  return !!source && !!item.updatedAt && source.updatedAt === item.updatedAt &&
    (source.taskId === undefined || source.taskId === item.taskId);
}

// Compare stored project-relative paths, but never use a comparison key to
// open a file. Each proposal can have its own spelling of the same path.
export function outcomePathKey(path: string, caseSensitive = false) {
  const relative = path.replaceAll("\\", "/");
  return caseSensitive ? relative : relative.toLowerCase();
}

function uniqueById<T extends { id: string }>(rows: readonly T[] = []) {
  const index = new Map<string, T | undefined>();
  for (const row of rows) index.set(row.id, index.has(row.id) ? undefined : row);
  return index;
}

// Only decisions in the current viewer's work summary can contribute files.
// A missing/partial index is different from a confirmed absence of overlap.
export function outcomeIndex(state: State): OutcomeIndex {
  const root = state.workspaceBinding?.root ?? "";
  const caseSensitive = root.startsWith("/") && !root.startsWith("//");
  const pathKey = (path: string) => outcomePathKey(path, caseSensitive);
  const tasks = new Map<string, OutcomeTask>();
  const files = new Map<string, OutcomeFile>();
  const result = { tasks, files, pathKey, incomplete: false };
  if (!state.bound) return result;

  const decisions = new Map<string, WorkSummary>();
  const invalid = new Set<string>();
  for (const item of state.workSummary ?? []) {
    if (item.kind !== "direct" && item.kind !== "round") continue;
    const key = item.kind + ":" + item.id;
    if (!pending(item)) {
      invalid.add(key);
      continue;
    }
    const existing = decisions.get(key);
    if (existing && (existing.taskId !== item.taskId || existing.updatedAt !== item.updatedAt)) invalid.add(key);
    decisions.set(key, item);
  }
  const builds = uniqueById(state.directBuilds);
  const rounds = uniqueById(state.developmentRounds ?? state.collaboration?.developmentRounds);
  for (const [key, item] of decisions) {
    if (invalid.has(key)) {
      result.incomplete = true;
      continue;
    }
    let paths: string[] = [];
    let partial = false;
    if (item.kind === "direct") {
      const build = builds.get(item.id);
      const index = state.taskFilePaths?.[item.id];
      if (build && matchesOutcome(item, build) && build.state === "ready" && build.statsAvailable !== false &&
          !build.supersededByPlanId && !build.applyHistory) {
        paths = build.files.map(file => file.path);
        partial = paths.length !== build.changedFilesCount;
      } else if (!builds.has(item.id) && index && matchesOutcome(item, index)) {
        paths = index.paths;
        partial = index.incomplete ?? paths.length >= 64;
      }
    } else {
      const round = rounds.get(item.id);
      if (round && matchesOutcome(item, round) && round.state === "verified" && !round.supersededByPlanId &&
          !round.applyHistory && round.submission && round.submission.success !== false) {
        paths = round.submission.files.map(file => file.path);
      }
    }

    const task: OutcomeTask = { key, taskId: item.taskId, paths: [], incomplete: partial || paths.length === 0 };
    const seen = new Set<string>();
    for (const path of paths) {
      const id = pathKey(path);
      if (/^[a-z]:|[\x00-\x1f]/i.test(id) || id.split("/").some(part => !part || part === "." || part === "..")) {
        task.incomplete = true;
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      task.paths.push(path);
      const file: OutcomeFile = files.get(id) ?? { path, items: [] };
      file.items.push({ key, path });
      files.set(id, file);
    }
    tasks.set(key, task);
    if (task.incomplete) result.incomplete = true;
  }
  return result;
}
