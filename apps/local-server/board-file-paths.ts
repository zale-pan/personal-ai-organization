import type { DirectBuildRecord } from "../../packages/collaboration/direct-build.ts";
import type { GraphNode } from "../../packages/graph/projection.ts";
import type { WorkspaceStore } from "../../packages/workspace/project-store.ts";

type ScannedBuild = Pick<DirectBuildRecord, "id" | "taskId" | "conversationId" | "updatedAt" | "state" |
  "statsAvailable" | "changedFilesCount"> & {
  files: readonly { path: string }[];
  supersededByPlanId?: string;
  applyHistory?: { status: string } | null;
};

type FileIndex = Record<string, { taskId: string; updatedAt: string; paths: string[]; incomplete: boolean; headline?: string }>;

// Only recover a line break lost when the generated graph label was flattened.
// No message text beyond the visible label may be included in the response.
function addHeadlines(index: FileIndex, store: Pick<WorkspaceStore, "db" | "projectId">, nodes: readonly GraphNode[]) {
  if (!Object.keys(index).length) return;
  const titles = new Map(nodes.filter(n => n.kind === "task" && n.label.startsWith("Direct Build: ")).map(n => [n.id, n.label]));
  const ids = Object.keys(index).filter(id => titles.has(index[id].taskId));
  if (!ids.length) return;
  const rows = store.db.prepare(
    "SELECT b.id, b.task_id, b.updated_at, substr(m.body, 1, 128) AS prefix " +
    "FROM direct_builds b JOIN messages m ON m.id=b.message_id AND m.conversation_id=b.conversation_id " +
    "WHERE b.project_id=? AND b.id IN (SELECT value FROM json_each(?)) " +
    "AND m.audience='' AND m.author IN ('user','owner')",
  ).all(store.projectId, JSON.stringify(ids));
  for (const row of rows) {
    const entry = index[String(row.id)];
    if (row.task_id !== entry.taskId || row.updated_at !== entry.updatedAt || typeof row.prefix !== "string") continue;
    const source = row.prefix.trimStart();
    const first = source.split(/\r?\n/, 1)[0].trim().replace(/\s+/g, " ");
    const title = titles.get(entry.taskId);
    if (first && title === "Direct Build: " + source.trim().replace(/\s+/g, " ").slice(0, 60) &&
        title.startsWith("Direct Build: " + first + " ")) entry.headline = first;
  }
}

// Owner only. Reuse the scans made for the work summary and reserve the
// bounded index for pending work first. Never include a file's contents.
export function boardFilePaths(builds: readonly ScannedBuild[], activeConversationId: string,
  store: Pick<WorkspaceStore, "db" | "projectId">, nodes: readonly GraphNode[]) {
  const index: FileIndex = Object.create(null);
  let remaining = 128 * 1024;
  let entries = 0;
  for (const pending of [true, false]) {
    for (let i = builds.length - 1; i >= 0 && remaining > 0 && entries < 256; i--) {
      const build = builds[i];
      if (build.conversationId === activeConversationId || !build.files.length || build.statsAvailable === false) continue;
      const ready = build.state === "ready" && !build.supersededByPlanId && !build.applyHistory;
      if (ready !== pending) continue;
      const paths: string[] = [];
      for (const { path } of build.files.slice(0, 64)) {
        if (!path || path.length > 1024) continue;
        const bytes = Buffer.byteLength(path);
        if (bytes > remaining) break;
        remaining -= bytes;
        paths.push(path);
      }
      if (!paths.length) continue;
      index[build.id] = {
        taskId: build.taskId, updatedAt: build.updatedAt, paths,
        incomplete: paths.length !== build.files.length || paths.length !== build.changedFilesCount,
      };
      entries++;
    }
  }
  addHeadlines(index, store, nodes);
  return index;
}
