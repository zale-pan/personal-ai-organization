import type { WorkspaceStore } from "../workspace/project-store.ts";

export interface DraftTask {
  id: string;
  title: string;
  state: "draft";
  synthetic: true;
  dependsOnTaskIds?: string[];
}

export interface DraftRound {
  id: string;
  taskId: string;
  title: string;
  state: "draft";
  synthetic: true;
}

export function draftTask(
  store: WorkspaceStore,
  title: string,
  requestId?: string,
  dependsOnTaskIds?: string[],
): DraftTask {
  return store.createDraftTask(title, requestId, dependsOnTaskIds) as unknown as DraftTask;
}

export function draftRound(store: WorkspaceStore, taskId: string, title: string,
                           requestId?: string): DraftRound {
  return store.createDraftRound(taskId, title, requestId) as unknown as DraftRound;
}

export function listDrafts(store: WorkspaceStore): { tasks: DraftTask[]; rounds: DraftRound[] } {
  const tasks = store.listTasks() as unknown as DraftTask[];
  const rounds: DraftRound[] = [];
  for (const row of store.db.prepare(
    "SELECT id, task_id, title, state, synthetic FROM rounds ORDER BY created_at, id",
  ).all() as Array<Record<string, unknown>>) {
    rounds.push({
      id: String(row.id), taskId: String(row.task_id), title: String(row.title),
      state: "draft", synthetic: true,
    });
  }
  return { tasks, rounds };
}
