import type { WorkspaceStore } from "../workspace/project-store.ts";

export interface GraphNode {
  id: string;
  label: string;
  kind: "task" | "round";
  state: string;
  synthetic: boolean;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: "contains";
}

export interface Projection {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export function buildProjection(store: WorkspaceStore): Projection {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  for (const row of store.db.prepare(
    "SELECT id, title, state, synthetic FROM tasks ORDER BY created_at, id",
  ).all() as Array<Record<string, unknown>>) {
    nodes.push({
      id: String(row.id), label: String(row.title), kind: "task",
      state: String(row.state), synthetic: row.synthetic === 1,
    });
  }
  for (const row of store.db.prepare(
    "SELECT id, task_id, title, state, synthetic FROM rounds ORDER BY created_at, id",
  ).all() as Array<Record<string, unknown>>) {
    const id = String(row.id);
    nodes.push({
      id, label: String(row.title), kind: "round",
      state: String(row.state), synthetic: row.synthetic === 1,
    });
    edges.push({ from: String(row.task_id), to: id, kind: "contains" });
  }
  return { nodes, edges };
}
