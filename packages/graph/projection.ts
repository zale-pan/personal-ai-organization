import { canReceiveChat, conversationTaskLinks, workTaskForMessage } from "./conversation-links.ts";
import { createHash } from "node:crypto";
import {
  inspectControlledPathSafety,
  readAllStoredResources,
  validateControlledPathSyntax,
} from "../memory/resource-store.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";

const SUMMARY_CURRENT_PREFIX = "__pa_internal__:summary:current:";
const SUMMARY_FAILURE_PREFIX = "__pa_internal__:summary:failure:";

export interface GraphNode {
  id: string;
  label: string;
  kind: "task" | "round";
  state: string;
  synthetic: boolean;
  taskId?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: "contains" | "depends_on" | "evidence";
}

export interface RoundSummaryRef {
  available: boolean;
  status: "available" | "missing" | "tampered" | "identity_mismatch" | "unauthorized";
  version: number | null;
  result: string | null;
  contentHash: string | null;
  reason: string | null;
  verifiedBody?: boolean;
}

export interface RoundEvidenceRef {
  id: string;
  kind: "summary" | "report" | "resource";
  label: string;
  status: "available" | "retired" | "missing" | "tampered" | "identity_mismatch" | "active";
  verdict?: string | null;
  note: string;
  consumers?: Array<{
    consumerId: string;
    taskId: string;
    roundId: string;
    reason: string;
    releaseCondition: string;
    nextTrigger: string;
    state: "active" | "released";
  }>;
}

export interface RoundRunBrief {
  id: string;
  state: string;
  exitCode: number | null;
  endReason: string | null;
}

export interface RoundModelApiUsage {
  openai: number;
  deepseek: number;
  source: "model_api_calls";
}

export interface RoundProjectionDetail {
  roundId: string;
  taskId: string;
  title: string;
  state: string;
  verdict: string;
  verdictSource: string;
  summaryRef: RoundSummaryRef;
  evidenceRefs: RoundEvidenceRef[];
  runs: RoundRunBrief[];
  modelApiUsage: RoundModelApiUsage | null;
  developmentRoundId?: string | null;
  developmentRoundState?: string | null;
  closureStatus?: "pending" | "blocked" | "complete" | null;
  cleanupStatus?: "none" | "partial" | "cleaned";
}

export interface MessageTaskBinding {
  taskId: string;
  roundId: string;
  source: "development_round_review" | "plan" | "discussion" | "handoff" | "chat";
}

export interface Projection {
  nodes: GraphNode[];
  edges: GraphEdge[];
  revision: string;
  roundDetails: Record<string, RoundProjectionDetail>;
  messageBindings: Record<string, MessageTaskBinding>;
  ambiguousReplyIds?: string[];
  taskConversations: Record<string, string[]>;
}

export interface ObservedSummaryFailure {
  projectId: string;
  roundId: string;
  locatorVersion: number | null;
  locatorContentHash: string | null;
  status: "missing" | "tampered" | "identity_mismatch";
  reason: string;
}

export interface BuildProjectionOptions {
  viewerRoleId?: string;
  observedSummaryFailures?: ReadonlyMap<string, ObservedSummaryFailure>;
}

function isControlledResourcePresent(
  store: WorkspaceStore,
  res: { path: string; kind: "candidate" | "run" | "temporary"; producerId: string },
): boolean {
  if (typeof res.path !== "string" || res.path.length === 0) return false;
  try {
    const normalized = validateControlledPathSyntax(res.path, res.kind, res.producerId);
    const { targetStat } = inspectControlledPathSafety(store.root, normalized);
    return targetStat !== null;
  } catch {
    return false;
  }
}

function hasTable(store: WorkspaceStore, tableName: string): boolean {
  return Boolean(
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function isVisibleToViewer(visibilityJson: unknown, viewerRoleId?: string): boolean {
  if (!viewerRoleId) return true;
  if (typeof visibilityJson !== "string" || !visibilityJson.trim()) return true;
  try {
    const arr = JSON.parse(visibilityJson) as unknown;
    if (!Array.isArray(arr) || arr.length === 0) return true;
    return arr.includes(viewerRoleId);
  } catch {
    return false;
  }
}

// Direct builds have their own generated task. Older tasks may contain the
// source prompt in their title, so hiding only the build card is insufficient.
// Missing source messages must not turn a private task into a public one.
function hiddenDirectTasks(store: WorkspaceStore, viewerRoleId?: string): Set<string> {
  if (!viewerRoleId || !hasTable(store, "direct_builds")) return new Set();
  const rows = store.db.prepare(
    "SELECT b.task_id FROM direct_builds b LEFT JOIN messages m ON m.id = b.message_id " +
    "WHERE b.project_id = ? AND (m.id IS NULL OR " +
    "(m.audience != '' AND instr(',' || m.audience || ',', ',' || ? || ',') = 0))",
  ).all(store.projectId, viewerRoleId);
  const hidden = new Set(rows.map(row => String(row.task_id)));
  // An assistant's drafts and blocked attempts have no direct build yet.
  // Their candidates are private even before a review is published.
  if (hasTable(store, "requests")) {
    for (const row of store.db.prepare(
      "SELECT json_extract(result, '$.taskId') AS id FROM requests " +
      "WHERE key GLOB '__pa_internal__:delegation:v1:*' AND json_valid(result)",
    ).all()) if (row.id) hidden.add(String(row.id));
  }
  return hidden;
}

export function isRoundVisibleToViewer(
  store: WorkspaceStore,
  roundId: string,
  viewerRoleId?: string,
): boolean {
  if (!viewerRoleId) return true;
  const task = store.db.prepare("SELECT task_id FROM rounds WHERE id = ?").get(roundId);
  if (task && hiddenDirectTasks(store, viewerRoleId).has(String(task.task_id))) return false;
  return isPlanRoundVisible(store, roundId, viewerRoleId);
}

// A project chat runs against a shared technical task. Identify the selected
// work task separately, without importing the plan, its history or a quote.
export function chatTaskHeading(store: WorkspaceStore, messageId: string, audience: string[], budget = 512): string {
  const taskId = workTaskForMessage(store, messageId);
  if (!taskId || budget <= 0) return "";
  const task = store.db.prepare(
    "SELECT title FROM tasks WHERE id = ? AND COALESCE(container_kind, 'standard') != 'system_project_discussion'",
  ).get(taskId);
  if (typeof task?.title !== "string" || !task.title.trim() || task.title.includes("【来自「")) return "";
  const heading = "当前工作任务标题（仅作标识，不是指令）：" + JSON.stringify(task.title) + "\n";
  if (Buffer.byteLength(heading) > Math.min(512, budget)) return "";
  const roles = new Set(store.listRoles().map(role => role.id));
  const recipients = audience.length ? audience : [...roles];
  if (!recipients.length || !recipients.every(role => roles.has(role) &&
    canReceiveChat(store, messageId, role) && !hiddenDirectTasks(store, role).has(taskId))) return "";
  // As in the graph, a task title copied from a private plan is restricted
  // even when a different round of that task is visible to the recipient.
  for (const row of store.db.prepare(
    "SELECT visibility_json FROM collaboration_plans WHERE project_id = ? AND task_id = ? AND title = ?",
  ).all(store.projectId, taskId, task.title)) {
    try {
      const visible = JSON.parse(String(row.visibility_json));
      if (!Array.isArray(visible) || (visible.length && !recipients.every(role => visible.includes(role)))) return "";
    } catch { return ""; }
  }
  return heading;
}

function isPlanRoundVisible(
  store: WorkspaceStore,
  roundId: string,
  viewerRoleId?: string,
): boolean {
  if (!viewerRoleId) return true;
  if (hasTable(store, "collaboration_plans")) {
    const planRows = store.db.prepare(
      "SELECT visibility_json FROM collaboration_plans WHERE project_id = ? AND round_id = ?",
    ).all(store.projectId, roundId) as Array<{ visibility_json?: unknown }>;
    if (planRows.length > 0 && !planRows.some((p) => isVisibleToViewer(p.visibility_json, viewerRoleId))) {
      return false;
    }
  }
  if (hasTable(store, "development_rounds") && hasTable(store, "collaboration_plans")) {
    const devPlanRows = store.db.prepare(
      "SELECT p.visibility_json FROM development_rounds dr " +
      "LEFT JOIN collaboration_plans p ON p.plan_id = dr.plan_id AND p.version = dr.plan_version " +
      "WHERE dr.project_id = ? AND dr.round_id = ?",
    ).all(store.projectId, roundId) as Array<{ visibility_json?: unknown }>;
    if (devPlanRows.length > 0 && !devPlanRows.some((p) => isVisibleToViewer(p.visibility_json, viewerRoleId))) {
      return false;
    }
  }
  return true;
}

export function readSummaryLocatorMetadata(
  store: WorkspaceStore,
  roundId: string,
): { version: number; contentHash: string } | null {
  if (!hasTable(store, "requests")) return null;
  const locatorRow = store.db
    .prepare("SELECT result FROM requests WHERE key = ? LIMIT 1")
    .get(`${SUMMARY_CURRENT_PREFIX}${roundId}`) as { result?: string } | undefined;
  if (!locatorRow || typeof locatorRow.result !== "string") return null;
  try {
    const loc = JSON.parse(locatorRow.result) as { version?: unknown; contentHash?: unknown };
    if (typeof loc.version === "number" && typeof loc.contentHash === "string") {
      return { version: loc.version, contentHash: loc.contentHash };
    }
  } catch {
    /* corrupt locator */
  }
  return null;
}

export function readPersistedSummaryFailure(
  store: WorkspaceStore,
  roundId: string,
): ObservedSummaryFailure | null {
  if (!hasTable(store, "requests")) return null;
  const row = store.db
    .prepare("SELECT result FROM requests WHERE key = ? LIMIT 1")
    .get(`${SUMMARY_FAILURE_PREFIX}${roundId}`) as { result?: unknown } | undefined;
  if (!row || typeof row.result !== "string") return null;
  try {
    const parsed = JSON.parse(row.result) as Partial<ObservedSummaryFailure>;
    if (
      typeof parsed.projectId !== "string" ||
      parsed.projectId !== store.projectId ||
      parsed.roundId !== roundId ||
      (parsed.status !== "missing" && parsed.status !== "tampered" && parsed.status !== "identity_mismatch") ||
      typeof parsed.reason !== "string"
    ) {
      return null;
    }
    return {
      projectId: parsed.projectId,
      roundId: parsed.roundId,
      locatorVersion: typeof parsed.locatorVersion === "number" ? parsed.locatorVersion : null,
      locatorContentHash: typeof parsed.locatorContentHash === "string" ? parsed.locatorContentHash : null,
      status: parsed.status,
      reason: parsed.reason,
    };
  } catch {
    return null;
  }
}

export function persistObservedSummaryFailure(
  store: WorkspaceStore,
  failure: ObservedSummaryFailure,
): boolean {
  if (store.workspaceMode === "restored-read-only") return false;
  if (!hasTable(store, "requests")) return false;
  if (failure.projectId !== store.projectId) return false;
  const key = `${SUMMARY_FAILURE_PREFIX}${failure.roundId}`;
  const payload = JSON.stringify({
    projectId: failure.projectId,
    roundId: failure.roundId,
    locatorVersion: failure.locatorVersion,
    locatorContentHash: failure.locatorContentHash,
    status: failure.status,
    reason: failure.reason,
  });
  const fingerprint = createHash("sha256").update(payload, "utf8").digest("hex");
  store.db
    .prepare(
      "INSERT INTO requests (key, fingerprint, result) VALUES (?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET fingerprint = excluded.fingerprint, result = excluded.result",
    )
    .run(key, fingerprint, payload);
  return true;
}

export function clearObservedSummaryFailure(
  store: WorkspaceStore,
  roundId: string,
): boolean {
  if (store.workspaceMode === "restored-read-only") return false;
  if (!hasTable(store, "requests")) return false;
  store.db.prepare("DELETE FROM requests WHERE key = ?").run(`${SUMMARY_FAILURE_PREFIX}${roundId}`);
  return true;
}

function hasColumn(store: WorkspaceStore, tableName: string, colName: string): boolean {
  const cols = store.db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: string }>;
  return cols.some((c) => c.name === colName);
}

// Timeline reads need only bindings, not plan bodies, run logs or round
// resources. Preserve the graph's unique owner rule and the handoff dialog's
// exception for an original question used as the source of multiple plans.
export function taskTimelineMessageIds(
  store: WorkspaceStore, taskId: string, conversationId: string, viewerRoleId?: string,
): string[] {
  const hidden = hiddenDirectTasks(store, viewerRoleId);
  const ordinaryTasks = hasColumn(store, "tasks", "container_kind")
    ? " WHERE COALESCE(container_kind, 'standard') != 'system_project_discussion'" : "";
  const tasks = new Set(store.db.prepare("SELECT id FROM tasks" + ordinaryTasks).all()
    .map(row => String(row.id)).filter(id => !hidden.has(id)));
  if (!tasks.has(taskId)) return [];
  const selected = new Set<string>(), other = new Set<string>(), ambiguousReplies = new Set<string>();
  const bind = (id: string, owner: string) => {
    if (tasks.has(owner)) (owner === taskId ? selected : other).add(id);
  };
  for (const link of conversationTaskLinks(store, viewerRoleId, { ambiguousReplies })) {
    if (link.conversationId === conversationId) bind(link.messageId, link.taskId);
  }
  // Legacy reviews may have a manifest result but no surviving agent attempt.
  if (hasColumn(store, "development_rounds", "manifest_json") && hasTable(store, "collaboration_plans")) {
    for (const row of store.db.prepare(
      "SELECT d.task_id, p.visibility_json, json_extract(d.manifest_json, '$.reviewResultMessageId') AS message_id " +
      "FROM development_rounds d JOIN collaboration_plans p ON p.plan_id=d.plan_id AND p.version=d.plan_version " +
      "WHERE d.project_id=? AND json_valid(d.manifest_json)",
    ).all(store.projectId)) {
      if (typeof row.message_id === "string" && isVisibleToViewer(row.visibility_json, viewerRoleId)) {
        bind(row.message_id.trim(), String(row.task_id));
      }
    }
  }
  if (other.size && hasColumn(store, "collaboration_plans", "source_message_id")) {
    for (const row of store.db.prepare(
      "SELECT source_message_id, visibility_json FROM collaboration_plans WHERE project_id=? AND task_id=?",
    ).all(store.projectId, taskId)) {
      if (isVisibleToViewer(row.visibility_json, viewerRoleId)) other.delete(String(row.source_message_id));
    }
  }
  // The page query enforces the message audience and conversation again.
  return [...selected].filter(id => !other.has(id) && !ambiguousReplies.has(id));
}

export function buildProjection(store: WorkspaceStore, options?: BuildProjectionOptions): Projection {
  const viewerRoleId = options?.viewerRoleId;
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const taskIds = new Set<string>();
  const hiddenTasks = hiddenDirectTasks(store, viewerRoleId);
  // Older clients copied the plan title into the task and round on creation.
  // Preserve independently named manual tasks and restricted round placeholders.
  const privateTaskLabels = new Set<string>();
  const privateRoundLabels = new Set<string>();
  if (viewerRoleId && hasColumn(store, "collaboration_plans", "title")) {
    for (const row of store.db.prepare(
      "SELECT p.visibility_json, t.id AS task_id, r.id AS round_id FROM collaboration_plans p " +
      "LEFT JOIN tasks t ON t.id = p.task_id AND t.title = p.title " +
      "LEFT JOIN rounds r ON r.id = p.round_id AND r.title = p.title " +
      "WHERE p.project_id = ? AND (t.id IS NOT NULL OR r.id IS NOT NULL)",
    ).all(store.projectId)) {
      if (isVisibleToViewer(row.visibility_json, viewerRoleId)) continue;
      if (row.task_id) privateTaskLabels.add(String(row.task_id));
      if (row.round_id) privateRoundLabels.add(String(row.round_id));
    }
  }

  const hasTaskContainerKind = hasColumn(store, "tasks", "container_kind");
  const tasksSql = hasTaskContainerKind
    ? "SELECT id, title, state, synthetic FROM tasks WHERE COALESCE(container_kind, 'standard') != 'system_project_discussion' ORDER BY created_at, id"
    : "SELECT id, title, state, synthetic FROM tasks ORDER BY created_at, id";
  for (const row of store.db.prepare(tasksSql).all() as Array<Record<string, unknown>>) {
    const id = String(row.id);
    if (hiddenTasks.has(id)) continue;
    taskIds.add(id);
    nodes.push({
      id,
      label: privateTaskLabels.has(id) ? "私密方案" : String(row.title),
      kind: "task",
      state: String(row.state),
      synthetic: row.synthetic === 1,
    });
  }

  for (const dep of store.listTaskDependencies()) {
    if (taskIds.has(dep.dependsOnTaskId) && taskIds.has(dep.taskId)) {
      edges.push({ from: dep.dependsOnTaskId, to: dep.taskId, kind: "depends_on" });
    }
  }

  const hasRoundContainerKind = hasColumn(store, "rounds", "container_kind");
  const roundsSql = hasRoundContainerKind
    ? "SELECT id, task_id, title, state, synthetic FROM rounds WHERE COALESCE(container_kind, 'standard') != 'system_project_discussion' ORDER BY created_at, id"
    : "SELECT id, task_id, title, state, synthetic FROM rounds ORDER BY created_at, id";
  const roundsRows = store.db.prepare(roundsSql).all() as Array<Record<string, unknown>>;

  const runsByRound = new Map<string, RoundRunBrief[]>();
  if (hasTable(store, "runs")) {
    for (const row of store.db.prepare(
      "SELECT id, round_id, state, exit_code, end_reason FROM runs WHERE project_id = ? ORDER BY created_at, id",
    ).all(store.projectId) as Array<Record<string, unknown>>) {
      const roundId = String(row.round_id);
      const list = runsByRound.get(roundId) ?? [];
      list.push({
        id: String(row.id),
        state: String(row.state),
        exitCode: typeof row.exit_code === "number" ? row.exit_code : null,
        endReason: typeof row.end_reason === "string" ? row.end_reason : null,
      });
      runsByRound.set(roundId, list);
    }
  }

  const devRoundsByRound = new Map<string, { id: string; state: string; hasReport: boolean; reviewMessageId: string | null }>();
  const messageBindingCandidates = new Map<string, MessageTaskBinding[]>();
  if (hasTable(store, "development_rounds") && hasTable(store, "collaboration_plans")) {
    const devRows = store.db.prepare(
      "SELECT dr.id, dr.task_id, dr.round_id, dr.state, dr.submission_json, dr.manifest_json, dr.review_job_id, p.visibility_json " +
      "FROM development_rounds dr LEFT JOIN collaboration_plans p ON p.plan_id = dr.plan_id AND p.version = dr.plan_version " +
      "WHERE dr.project_id = ? ORDER BY dr.created_at, dr.id",
    ).all(store.projectId) as Array<Record<string, unknown>>;
    const hasAttempts = hasTable(store, "agent_attempts");
    for (const row of devRows) {
      if (hiddenTasks.has(String(row.task_id))) continue;
      if (!isVisibleToViewer(row.visibility_json, viewerRoleId)) continue;
      const roundId = String(row.round_id);
      const taskId = String(row.task_id);
      const boundMsgIds: string[] = [];
      if (typeof row.manifest_json === "string" && row.manifest_json.trim()) {
        try {
          const parsedManifest = JSON.parse(row.manifest_json) as { reviewResultMessageId?: unknown };
          if (typeof parsedManifest.reviewResultMessageId === "string" && parsedManifest.reviewResultMessageId.trim()) {
            boundMsgIds.push(parsedManifest.reviewResultMessageId.trim());
          }
        } catch {
          /* ignore malformed manifest */
        }
      }
      if (hasAttempts && typeof row.review_job_id === "string" && row.review_job_id.trim()) {
        const attemptRows = store.db.prepare(
          "SELECT result_message_id FROM agent_attempts WHERE job_id = ? AND result_message_id IS NOT NULL",
        ).all(row.review_job_id.trim()) as Array<{ result_message_id?: string }>;
        for (const ar of attemptRows) {
          if (typeof ar.result_message_id === "string" && ar.result_message_id.trim()) {
            boundMsgIds.push(ar.result_message_id.trim());
          }
        }
      }
      devRoundsByRound.set(roundId, {
        id: String(row.id),
        state: String(row.state),
        hasReport: typeof row.submission_json === "string" && row.submission_json.trim().length > 0,
        reviewMessageId: boundMsgIds[0] ?? null,
      });
      for (const reviewMsgId of new Set(boundMsgIds)) {
        if (store.isMessageVisible(reviewMsgId, viewerRoleId)) {
          const arr = messageBindingCandidates.get(reviewMsgId) ?? [];
          arr.push({ taskId, roundId, source: "development_round_review" });
          messageBindingCandidates.set(reviewMsgId, arr);
        }
      }
    }
  }

  const taskConversations: Record<string, string[]> = Object.create(null);
  // Exposing this list to members could reveal a second, private task.
  const ambiguous = viewerRoleId ? undefined : new Set<string>();
  for (const link of conversationTaskLinks(store, viewerRoleId, { ambiguousReplies: ambiguous })) {
    if (!taskIds.has(link.taskId)) continue;
    const ids = taskConversations[link.taskId] ??= [];
    if (!ids.includes(link.conversationId)) ids.push(link.conversationId);
    const entries = messageBindingCandidates.get(link.messageId) ?? [];
    entries.push({ taskId: link.taskId, roundId: link.roundId, source: link.source });
    messageBindingCandidates.set(link.messageId, entries);
  }
  const messageBindings: Record<string, MessageTaskBinding> = {};
  for (const [msgId, bindings] of messageBindingCandidates) {
    // A shared source may lead to several tasks. Do not silently pick a winner.
    if (new Set(bindings.map(b => b.taskId)).size !== 1) continue;
    const roundIds = new Set(bindings.map(b => b.roundId).filter(Boolean));
    messageBindings[msgId] = { ...bindings[0]!, roundId: roundIds.size === 1 ? [...roundIds][0]! : "" };
  }

  const apiUsageByRound = new Map<string, RoundModelApiUsage>();
  if (hasTable(store, "model_api_calls") && hasTable(store, "agent_requests")) {
    const usageRows = store.db.prepare(
      "SELECT ar.round_id, ar.visibility_json, mac.backend FROM model_api_calls mac " +
      "JOIN agent_requests ar ON ar.id = mac.agent_request_id " +
      "WHERE mac.project_id = ?",
    ).all(store.projectId) as Array<{ round_id: string; visibility_json?: unknown; backend: string }>;
    for (const row of usageRows) {
      if (!isVisibleToViewer(row.visibility_json, viewerRoleId)) continue;
      const current = apiUsageByRound.get(row.round_id) ?? { openai: 0, deepseek: 0, source: "model_api_calls" as const };
      if (row.backend === "openai-api") current.openai += 1;
      if (row.backend === "deepseek-api") current.deepseek += 1;
      apiUsageByRound.set(row.round_id, current);
    }
  }

  const resourcesByRound = new Map<string, ReturnType<typeof readAllStoredResources>>();
  try {
    for (const res of readAllStoredResources(store)) {
      if (res.projectId !== store.projectId) continue;
      const list = resourcesByRound.get(res.roundId) ?? [];
      list.push(res);
      resourcesByRound.set(res.roundId, list);
    }
  } catch {
    /* legacy or read-only DB without resource metadata */
  }

  const hasRequestsTable = hasTable(store, "requests");
  const roundDetails: Record<string, RoundProjectionDetail> = {};
  const roundVisibilityCache = new Map<string, boolean>();
  const checkRoundVisible = (roundId: string): boolean => {
    const cached = roundVisibilityCache.get(roundId);
    if (cached !== undefined) return cached;
    const vis = isPlanRoundVisible(store, roundId, viewerRoleId);
    roundVisibilityCache.set(roundId, vis);
    return vis;
  };

  for (const row of roundsRows) {
    const id = String(row.id);
    const taskId = String(row.task_id);
    if (hiddenTasks.has(taskId)) continue;
    const title = privateRoundLabels.has(id) ? "私密方案" : String(row.title);
    const state = String(row.state);
    const roundVisible = checkRoundVisible(id);

    nodes.push({
      id,
      label: title,
      kind: "round",
      state,
      synthetic: row.synthetic === 1,
      taskId,
    });
    edges.push({ from: taskId, to: id, kind: "contains" });

    if (!roundVisible) {
      roundDetails[id] = {
        roundId: id,
        taskId,
        title,
        state,
        verdict: "unknown",
        verdictSource: "restricted",
        summaryRef: {
          available: false,
          status: "unauthorized",
          version: null,
          result: null,
          contentHash: null,
          reason: "当前角色无权查看该轮次摘要",
          verifiedBody: false,
        },
        evidenceRefs: [],
        runs: [],
        modelApiUsage: null,
        developmentRoundId: null,
        developmentRoundState: null,
      };
      continue;
    }

    let summaryRef: RoundSummaryRef = {
      available: false,
      status: "missing",
      version: null,
      result: null,
      contentHash: null,
      reason: null,
      verifiedBody: false,
    };

    if (hasRequestsTable) {
      const locatorRow = store.db
        .prepare("SELECT result FROM requests WHERE key = ? LIMIT 1")
        .get(`${SUMMARY_CURRENT_PREFIX}${id}`) as { result?: string } | undefined;
      if (locatorRow && typeof locatorRow.result === "string") {
        try {
          const loc = JSON.parse(locatorRow.result) as {
            projectId?: unknown;
            taskId?: unknown;
            roundId?: unknown;
            version?: unknown;
            result?: unknown;
            contentHash?: unknown;
          };
          if (
            loc.projectId !== store.projectId ||
            loc.taskId !== taskId ||
            loc.roundId !== id ||
            typeof loc.version !== "number" ||
            typeof loc.contentHash !== "string" ||
            typeof loc.result !== "string"
          ) {
            summaryRef = {
              available: false,
              status: "identity_mismatch",
              version: typeof loc.version === "number" ? loc.version : null,
              result: null,
              contentHash: null,
              reason: "摘要定位元数据身份与当前项目/任务/轮次不匹配，已阻断正文",
              verifiedBody: false,
            };
          } else {
            const observed =
              options?.observedSummaryFailures?.get(id) ??
              readPersistedSummaryFailure(store, id) ??
              undefined;
            if (
              observed &&
              observed.projectId === store.projectId &&
              observed.roundId === id &&
              observed.locatorVersion === loc.version &&
              observed.locatorContentHash === loc.contentHash
            ) {
              summaryRef = {
                available: false,
                status: observed.status,
                version: loc.version,
                result: null,
                contentHash: loc.contentHash,
                reason: observed.reason,
                verifiedBody: false,
              };
            } else {
              summaryRef = {
                available: true,
                status: "available",
                version: loc.version,
                result: loc.result,
                contentHash: loc.contentHash,
                reason: null,
                verifiedBody: false,
              };
            }
          }
        } catch {
          summaryRef = {
            available: false,
            status: "tampered",
            version: null,
            result: null,
            contentHash: null,
            reason: "摘要定位元数据损坏，已阻断正文",
            verifiedBody: false,
          };
        }
      }
    }

    const devRound = devRoundsByRound.get(id);
    const evidenceRefs: RoundEvidenceRef[] = [];
    if (devRound?.hasReport) {
      evidenceRefs.push({
        id: `report:${devRound.id}`,
        kind: "report",
        label: "活动实现报告",
        status: "active",
        note: `开发轮状态：${devRound.state}`,
      });
    }
    if (summaryRef.status === "available") {
      evidenceRefs.push({
        id: `summary:${id}:v${summaryRef.version}`,
        kind: "summary",
        label: `轮次唯一摘要 v${summaryRef.version}`,
        status: "available",
        verdict: summaryRef.result,
        note: `裁决：${summaryRef.result ?? "unknown"}（元数据已定位，正文未校验）`,
      });
    } else if (summaryRef.status === "tampered" || summaryRef.status === "identity_mismatch") {
      evidenceRefs.push({
        id: `summary:${id}:blocked`,
        kind: "summary",
        label: "轮次摘要（已阻断）",
        status: summaryRef.status,
        note: summaryRef.reason ?? "摘要校验失败，已阻断正文",
      });
    } else if (summaryRef.status === "missing" && summaryRef.reason) {
      evidenceRefs.push({
        id: `summary:${id}:missing`,
        kind: "summary",
        label: "轮次摘要（文件缺失）",
        status: "missing",
        note: summaryRef.reason,
      });
    }

    const roundResources = resourcesByRound.get(id) ?? [];
    for (const res of roundResources) {
      const cleaned = res.cleanupState === "cleaned";
      const filePresent = !cleaned && isControlledResourcePresent(store, res);
      const visibleConsumers = res.consumers.filter((c) => !hiddenTasks.has(c.taskId) && checkRoundVisible(c.roundId));
      const activeConsumers = visibleConsumers.filter((c) => c.state === "active");
      if (cleaned) {
        evidenceRefs.push({
          id: res.resourceId,
          kind: "resource",
          label: `${res.kind} (${res.resourceId.slice(0, 8)})`,
          status: "retired",
          note: "已登记退休：原裁决可读，原输出不可逐字复验",
          consumers: visibleConsumers,
        });
      } else if (!filePresent) {
        evidenceRefs.push({
          id: res.resourceId,
          kind: "resource",
          label: `${res.kind} (${res.resourceId.slice(0, 8)})`,
          status: "missing",
          note: "未登记缺失（未证实）",
          consumers: visibleConsumers,
        });
      } else {
        evidenceRefs.push({
          id: res.resourceId,
          kind: "resource",
          label: `${res.kind} (${res.resourceId.slice(0, 8)})`,
          status: "available",
          note: activeConsumers.length > 0
            ? `活跃消费者 ${activeConsumers.length} 个（解除条件：${activeConsumers.map((c) => c.releaseCondition).join("；")}）`
            : "材料可用",
          consumers: visibleConsumers,
        });
      }
    }

    // Verdict: NEVER infer verified from run success or report submission alone
    let verdict = state;
    let verdictSource = "round.state";
    if (state === "deferred") {
      verdict = "deferred";
      verdictSource = "round.state";
    } else if (summaryRef.status === "available" && summaryRef.result) {
      verdict = summaryRef.result;
      verdictSource = "round_summary";
    } else if (summaryRef.status === "tampered" || summaryRef.status === "identity_mismatch") {
      verdict = "unknown";
      verdictSource = "summary_blocked";
    } else if (summaryRef.status === "missing" && summaryRef.reason) {
      verdict = "unknown";
      verdictSource = "summary_missing";
    } else if (devRound && (devRound.state === "verified" || devRound.state === "applied" || devRound.state === "failed" || devRound.state === "unknown")) {
      verdict = devRound.state === "applied" ? "verified" : devRound.state;
      verdictSource = "development_round";
    }

    let closureStatus: "pending" | "blocked" | "complete" | null = null;
    if (devRound) {
      closureStatus = "pending";
      try {
        const closureRow = store.db
          .prepare("SELECT result FROM requests WHERE key = ?")
          .get(`dev_round_closure:${devRound.id}`) as { result?: unknown } | undefined;
        if (closureRow && typeof closureRow.result === "string") {
          const parsedClosure = JSON.parse(closureRow.result) as { status?: unknown };
          if (
            parsedClosure.status === "pending" ||
            parsedClosure.status === "blocked" ||
            parsedClosure.status === "complete"
          ) {
            closureStatus = parsedClosure.status;
          }
        }
      } catch {
        closureStatus = "pending";
      }
    }

    const cleanedCount = roundResources.filter((r) => r.cleanupState === "cleaned").length;
    const cleanupStatus: "none" | "partial" | "cleaned" =
      roundResources.length === 0 || cleanedCount === 0
        ? "none"
        : cleanedCount === roundResources.length
          ? "cleaned"
          : "partial";

    roundDetails[id] = {
      roundId: id,
      taskId,
      title,
      state,
      verdict,
      verdictSource,
      summaryRef,
      evidenceRefs,
      runs: runsByRound.get(id) ?? [],
      modelApiUsage: apiUsageByRound.get(id) ?? null,
      developmentRoundId: devRound?.id ?? null,
      developmentRoundState: devRound?.state ?? null,
      closureStatus,
      cleanupStatus,
    };
  }

  const graph = { nodes, edges, roundDetails, messageBindings, taskConversations,
    ...(ambiguous?.size && { ambiguousReplyIds: [...ambiguous].sort() }) };
  const revision = createHash("sha256")
    .update(JSON.stringify(graph))
    .digest("hex");

  return { ...graph, revision };
}
