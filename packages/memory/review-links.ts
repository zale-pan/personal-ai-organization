import { CollaborationError } from "../collaboration/contracts.ts";
import type { ReviewKind, ReviewSource } from "../contracts/review.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";

export const DEV_ROUND_CLOSURE_PREFIX = "dev_round_closure:";

export function reviewSuccessors(store: WorkspaceStore): Map<string, string> {
  if (!store.hasTable("review_successors")) return new Map();
  const rows = store.db.prepare("SELECT kind,owner_id,plan_id FROM review_successors WHERE project_id=?")
    .all(store.projectId);
  return new Map(rows.map(row => [row.kind + ":" + row.owner_id, String(row.plan_id)]));
}

export function reviewSuccessor(store: WorkspaceStore, kind: ReviewKind, id: string) {
  if (!store.hasTable("review_successors")) return undefined;
  return store.db.prepare(
    "SELECT plan_id,request_id,digest FROM review_successors WHERE project_id=? AND kind=? AND owner_id=?",
  ).get(store.projectId, kind, id) as { plan_id: string; request_id: string; digest: string } | undefined;
}

export function requireCurrentReview(store: WorkspaceStore, kind: ReviewKind, id: string): void {
  if (reviewSuccessor(store, kind, id)) {
    throw new CollaborationError("stale_version", "已创建返修方案，请进入新轮次继续");
  }
}

// Called inside the same transaction that inserts the new plan. The old
// candidate remains readable, but no other handoff or adoption can claim it.
export function linkReviewSuccessor(store: WorkspaceStore, ref: ReviewSource, planId: string) {
  store.assertWritable("linkReviewSuccessor");
  requireCurrentReview(store, ref.kind, ref.id);
  const sql = ref.kind === "round"
    ? "SELECT 1 FROM development_rounds r WHERE r.project_id=? AND r.id=? AND " +
      (ref.recoveryToken ? "r.state IN ('verified','apply_conflict') " : "r.state IN ('failed','verified') ") +
      "AND NOT EXISTS (SELECT 1 FROM development_rounds child WHERE child.project_id=r.project_id AND child.parent_round_id=r.id) " +
      "AND NOT EXISTS (SELECT 1 FROM requests WHERE key=? || r.id)"
    : "SELECT 1 FROM direct_builds WHERE project_id=? AND id=? AND state='ready'";
  const args = ref.kind === "round" ? [store.projectId, ref.id, DEV_ROUND_CLOSURE_PREFIX] : [store.projectId, ref.id];
  if (!store.db.prepare(sql).get(...args)) {
    throw new CollaborationError("stale_version", "原轮次状态已变化，不能创建返修方案");
  }
  store.db.exec("CREATE TABLE IF NOT EXISTS review_successors (" +
    "project_id TEXT NOT NULL,kind TEXT NOT NULL,owner_id TEXT NOT NULL,request_id TEXT NOT NULL," +
    "digest TEXT NOT NULL,plan_id TEXT NOT NULL UNIQUE, PRIMARY KEY(project_id,kind,owner_id)," +
    "FOREIGN KEY(project_id,kind,owner_id,request_id) REFERENCES review_feedback(project_id,kind,owner_id,request_id))");
  store.db.prepare(
    "INSERT INTO review_successors(project_id,kind,owner_id,request_id,digest,plan_id) VALUES (?,?,?,?,?,?)",
  ).run(store.projectId, ref.kind, ref.id, ref.requestId, ref.digest, planId);
}
