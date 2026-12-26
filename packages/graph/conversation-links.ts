import type { Message, WorkspaceStore } from "../workspace/project-store.ts";

export interface ConversationTaskLink {
  taskId: string;
  roundId: string;
  conversationId: string;
  messageId: string;
  source: "plan" | "handoff" | "discussion" | "chat";
}

// A task can appear in many conversations. Only explicit associations count,
// never the title, a quoted handoff header or a conversation's most recent task.
export function conversationTaskLinks(store: WorkspaceStore, viewer?: string,
  options: { anchorsOnly?: boolean; ambiguousReplies?: Set<string> } = {}): ConversationTaskLink[] {
  const db = store.db;
  const has = (table: string, column: string) =>
    db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column);
  if (!has("messages", "conversation_id")) return [];
  const links: ConversationTaskLink[] = [];
  const visibleTasks = new Set<string>();
  const visiblePairs = new Set<string>();
  const add = (row: Record<string, unknown>, source: ConversationTaskLink["source"]) => {
    const taskId = String(row.task_id);
    const messageId = String(row.message_id);
    const pair = JSON.stringify([taskId, row.conversation_id ?? "default"]);
    if (viewer && row.audience && !String(row.audience).split(",").includes(viewer)) return;
    if (source === "handoff" || source === "chat") {
      if (!visibleTasks.has(taskId)) return;
      if (source === "chat" && viewer && !visiblePairs.has(pair)) return;
    } else {
      if (viewer) {
        try {
          const roles = JSON.parse(String(row.visibility_json));
          if (!Array.isArray(roles) || (roles.length && !roles.includes(viewer))) return;
        } catch { return; }
      }
      visibleTasks.add(taskId);
    }
    if (source !== "chat") visiblePairs.add(pair);
    links.push({ taskId, messageId, roundId: String(row.round_id ?? ""),
      conversationId: String(row.conversation_id ?? "default"), source });
  };
  if (has("collaboration_plans", "source_message_id")) {
    for (const row of db.prepare(
      "SELECT p.task_id, p.round_id, p.visibility_json, m.id AS message_id, m.conversation_id, m.audience " +
      "FROM collaboration_plans p JOIN messages m ON m.id IN (p.source_message_id, p.review_result_message_id) " +
      "WHERE p.project_id = ? ORDER BY p.created_at, p.version",
    ).all(store.projectId)) add(row, "plan");
  }
  if (has("collaboration_discussions", "trigger_message_id")) {
    for (const row of db.prepare(
      "SELECT d.task_id, d.round_id, d.visibility_json, m.id AS message_id, m.conversation_id, m.audience " +
      "FROM collaboration_discussions d LEFT JOIN collaboration_steps s ON s.discussion_id = d.id " +
      "JOIN messages m ON m.id IN (d.trigger_message_id, s.result_message_id) " +
      "JOIN tasks t ON t.id = d.task_id " +
      (has("tasks", "container_kind") ? "WHERE COALESCE(t.container_kind, 'standard') != 'system_project_discussion' AND " : "WHERE ") +
      "d.project_id = ? ORDER BY d.created_at",
    ).all(store.projectId)) add(row, "discussion");
  }
  if (has("development_rounds", "review_job_id") && store.hasTable("agent_attempts")) {
    for (const row of db.prepare(
      "SELECT d.task_id, d.round_id, p.visibility_json, m.id AS message_id, m.conversation_id, m.audience " +
      "FROM development_rounds d JOIN collaboration_plans p ON d.plan_id = p.plan_id AND d.plan_version = p.version " +
      "JOIN agent_attempts a ON a.job_id IN (d.job_id, d.review_job_id) JOIN messages m ON m.id = a.result_message_id " +
      "WHERE d.project_id = ? ORDER BY d.created_at",
    ).all(store.projectId)) add(row, "plan");
  }
  if (has("conversation_handoffs", "target_message_id")) {
    for (const row of db.prepare(
      "SELECT h.task_id, m.id AS message_id, m.conversation_id, m.audience " +
      "FROM conversation_handoffs h JOIN messages m ON m.id = h.target_message_id AND m.conversation_id = h.to_conversation_id " +
      "WHERE h.project_id = ? AND h.task_id IS NOT NULL ORDER BY h.created_at, h.id",
    ).all(store.projectId)) add(row, "handoff");
  }
  if (!options.anchorsOnly && store.hasTable("message_work_tasks")) {
    for (const row of db.prepare(
      "SELECT w.task_id, m.id AS message_id, m.conversation_id, m.audience FROM message_work_tasks w " +
      "JOIN messages m ON m.id = w.message_id ORDER BY m.created_at, m.id",
    ).all()) add(row, "chat");
    // A general question can become a plan source after a member replied.
    // Count all its destinations BEFORE filtering by viewer. A shared source
    // cannot assign the reply to any single task, even for a limited viewer.
    const visibleSources = new Set(links.filter(l => l.source === "plan").map(l => l.messageId));
    for (const row of db.prepare(
      "WITH origins AS (" +
      " SELECT message_id, task_id, 0 AS inferred FROM message_work_tasks " +
      " UNION ALL SELECT p.source_message_id, MIN(p.task_id), COUNT(DISTINCT p.task_id) FROM collaboration_plans p " +
      " JOIN messages src ON src.id = p.source_message_id AND src.role_id IS NULL AND src.author IN ('user','owner') " +
      " WHERE p.project_id = ? AND NOT EXISTS (SELECT 1 FROM message_work_tasks WHERE message_id = src.id) " +
      " GROUP BY p.source_message_id) " +
      "SELECT w.*, m.id AS reply_id, m.conversation_id, m.audience FROM origins w " +
      "JOIN messages src ON src.id = w.message_id " +
      "JOIN collaboration_discussions d ON d.trigger_message_id = src.id AND d.project_id = ? " +
      "JOIN collaboration_steps s ON s.discussion_id = d.id AND s.state = 'succeeded' " +
      "JOIN messages m ON m.id = s.result_message_id AND m.role_id = s.role_id AND m.conversation_id = src.conversation_id " +
      "WHERE w.inferred = 0 OR d.request_id = 'chat-mention-disc:' || src.id " +
      "UNION ALL " +
      "SELECT w.message_id, w.task_id, 0, m.id, m.conversation_id, m.audience FROM message_work_tasks w " +
      "JOIN direct_builds b ON b.message_id = w.message_id JOIN messages m ON m.id = b.summary_message_id " +
      "UNION ALL " +
      "SELECT w.*, m.id, m.conversation_id, m.audience FROM agent_requests r " +
      "JOIN origins w ON w.message_id = substr(r.request_id, 18, 36) JOIN messages src ON src.id = w.message_id " +
      "JOIN agent_attempts a ON a.agent_request_id = r.id AND a.state = 'succeeded' " +
      "JOIN messages m ON m.id = a.result_message_id AND m.role_id = r.role_id AND m.conversation_id = src.conversation_id " +
      "WHERE r.project_id = ? AND r.request_id = 'chat-mention-req:' || w.message_id || ':' || r.role_id",
    ).all(store.projectId, store.projectId, store.projectId)) {
      if (Number(row.inferred) > 1) {
        options.ambiguousReplies?.add(String(row.reply_id));
        continue;
      }
      if (row.inferred && !visibleSources.has(String(row.message_id))) continue;
      add({ ...row, message_id: row.reply_id }, "chat");
    }
  }
  return links;
}

export function workTaskForMessage(store: WorkspaceStore, messageId: string): string | undefined {
  if (!store.hasTable("message_work_tasks")) return undefined;
  const row = store.db.prepare("SELECT task_id FROM message_work_tasks WHERE message_id = ?").get(messageId);
  return row ? String(row.task_id) : undefined;
}

export function canReceiveChat(store: WorkspaceStore, id: string, roleId: string): boolean {
  if (!store.isMessageVisible(id, roleId)) return false;
  const taskId = workTaskForMessage(store, id);
  if (!taskId) return true;
  // Only plans, discussions and handoffs establish a visible task/conversation
  // pair. Avoid materializing the entire thread for each recipient of one turn.
  const message = store.db.prepare("SELECT conversation_id FROM messages WHERE id = ?").get(id);
  return !!message && conversationTaskLinks(store, roleId, { anchorsOnly: true }).some(link =>
    link.taskId === taskId && link.conversationId === (message.conversation_id ?? "default"));
}

// Exclude bound messages from ordinary chat even if a member cannot see the task.
// Check the whole target audience so a response cannot quote another member's private context.
export function chatHistory(store: WorkspaceStore, trigger: Message, recipients: string[]): Message[] {
  const taskId = workTaskForMessage(store, trigger.id);
  const ambiguous = new Set<string>();
  const scope = (viewer?: string) => new Set(conversationTaskLinks(store, viewer, { ambiguousReplies: ambiguous })
    .filter(l => l.conversationId === trigger.conversationId && (!taskId || l.taskId === taskId))
    .map(l => l.messageId));
  if (!taskId) return store.priorChatMessages(trigger, recipients, { ids: [...scope(), ...ambiguous], exclude: true });
  const allowed = (recipients.length ? recipients : store.listRoles().map(r => r.id)).map(scope);
  if (!allowed.length || allowed.some(ids => !ids.has(trigger.id))) return [];
  const ids = [...allowed[0]].filter(id => !ambiguous.has(id) && allowed.every(set => set.has(id)));
  return store.priorChatMessages(trigger, recipients, { ids, exclude: false });
}

// Reuse native project sessions only when every prior trigger has the same conversation and work task.
export function sameChatSession(store: WorkspaceStore, sessionId: string, trigger: Message, heading: string): boolean {
  const taskId = workTaskForMessage(store, trigger.id);
  const rows = store.db.prepare(
    "SELECT m.id, m.conversation_id, w.task_id, a.result_message_id, substr(r.prompt, 1, 512) AS prefix FROM agent_attempts a " +
    "JOIN agent_requests r ON r.id = a.agent_request_id " +
    "LEFT JOIN collaboration_steps s ON s.agent_request_id = a.agent_request_id " +
    "LEFT JOIN collaboration_discussions d ON d.id = s.discussion_id " +
    "LEFT JOIN messages m ON m.id = d.trigger_message_id LEFT JOIN message_work_tasks w ON w.message_id = m.id " +
    "WHERE a.project_id = ? AND a.session_id = ?",
  ).all(store.projectId, sessionId);
  if (!rows.length || !rows.every(row => row.id &&
    (row.conversation_id ?? "default") === trigger.conversationId && (row.task_id ?? undefined) === taskId &&
    (!taskId || (heading ? String(row.prefix).startsWith(heading) : String(row.prefix).startsWith("[Collaboration Planning Turn "))))) return false;
  // A formerly general message can become a plan source later. Its old native session
  // must no longer be resumed as ordinary chat after that change of scope.
  const ambiguous = new Set<string>();
  const links = conversationTaskLinks(store, undefined, { ambiguousReplies: ambiguous });
  if (!taskId || ambiguous.size) {
    const bound = taskId ? ambiguous : new Set([...links.map(link => link.messageId), ...ambiguous]);
    if (rows.some(row => bound.has(String(row.id)) || bound.has(String(row.result_message_id)))) return false;
    const prior = store.db.prepare(
      "SELECT i.source_id, m.conversation_id FROM context_delivery_items i LEFT JOIN messages m ON m.id = i.source_id " +
      "WHERE i.project_id = ? AND i.session_id = ? AND i.source_kind = 'message'",
    ).all(store.projectId, sessionId);
    if (prior.some(row => bound.has(String(row.source_id)) ||
      (row.conversation_id ?? "default") !== trigger.conversationId)) return false;
  }
  return true;
}
