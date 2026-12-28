import { canReceiveChat } from "../graph/conversation-links.ts";
import { rejectedResume, resumeFailure } from "../execution/resume-receipt.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import type { DiscussionWithFrozenConfigs } from "./collaboration-store.ts";
import type { Discussion, DiscussionStep } from "./contracts.ts";
import { currentDiscussionMember, getActiveProjectDiscussionScope } from "./member-sessions.ts";

export function isMemberChat(d: Discussion) {
  return d.requestId === "chat-mention-disc:" + d.triggerMessageId;
}

export function currentMemberChat(store: WorkspaceStore, d: DiscussionWithFrozenConfigs,
  mode: "resume" | "dispatch" = "resume") {
  const scope = getActiveProjectDiscussionScope(store);
  if (!scope || scope.taskId !== d.taskId || scope.roundId !== d.roundId || scope.candidateId !== d.candidateId ||
      d.participantConfigs?.length !== d.participantRoleIds.length || !store.getMessageAudience(d.triggerMessageId)) return false;
  const trigger = store.getMessage(d.triggerMessageId);
  const chat = store.getConversation(trigger.conversationId);
  const active = d.steps?.find(s => s.id === d.activeStepId);
  if (d.activeStepId && (!active || active.stepIndex !== d.reservedTurns - 1 ||
      active.roleId !== d.participantRoleIds[active.stepIndex] ||
      (active.jobId ? boundJob(store, d, active)?.state !== "queued" : active.state !== "reserved"))) return false;
  return !!chat && !chat.archivedAt && d.participantRoleIds.every((roleId, i) => {
    const participant = d.participantConfigs?.[i];
    return participant?.roleId === roleId && currentDiscussionMember(store, participant, mode) &&
      d.visibility.includes(roleId) && canReceiveChat(store, d.triggerMessageId, roleId);
  });
}

function boundJob(store: WorkspaceStore, d: Discussion, step: DiscussionStep) {
  return store.db.prepare(`
    SELECT j.state, j.stage, j.attempt, j.run_id, j.unknown_live_cleared, j.acknowledged_request_id,
      j.acknowledged_at, j.unknown_reason, a.conversation_id, a.session_id
    FROM run_queue_jobs j JOIN agent_requests a ON a.id=j.agent_request_id AND a.project_id=j.project_id
    JOIN messages m ON m.id=? AND COALESCE(m.conversation_id, 'default')=a.conversation_id
    WHERE j.id=? AND j.agent_request_id=? AND j.project_id=? AND j.task_id=? AND j.round_id=?
      AND a.role_id=? AND a.candidate_id=? AND a.purpose='planning' AND a.backend=j.backend
      AND a.task_id=j.task_id AND a.round_id=j.round_id AND a.request_id=? AND j.request_id='queue-' || a.request_id
  `).get(d.triggerMessageId, step.jobId, step.agentRequestId, store.projectId, d.taskId, d.roundId,
    step.roleId, d.candidateId, step.requestId);
}

// Derive controls from persisted facts, never from error strings or a client flag.
export function discussionRecovery(store: WorkspaceStore, d: Discussion): Discussion["recovery"] {
  if (!isMemberChat(d) || store.workspaceMode === "restored-read-only" ||
      !["failed", "paused", "blocked", "unknown"].includes(d.state)) return;
  const step = d.steps?.at(-1);
  if (d.state === "paused" || d.state === "blocked") {
    if (!currentMemberChat(store, d)) return { action: "changed" };
    return;
  }
  const unavailable = d.state === "unknown" ? { action: "unavailable" as const } : undefined;
  if (!step?.jobId || d.activeStepId || step.resultMessageId || d.reservedTurns !== step.stepIndex + 1 ||
      step.roleId !== d.participantRoleIds[step.stepIndex]) return unavailable;
  const job = boundJob(store, d, step);
  if (!job) return unavailable;
  if (d.state === "unknown" && step.state === "interrupted_unknown") {
    if (!["interrupted_unknown", "starting", "running"].includes(String(job.state))) return unavailable;
    if (job.state !== "interrupted_unknown" || !job.unknown_live_cleared) return { action: "verify", jobId: step.jobId };
    if (!job.acknowledged_at || !job.acknowledged_request_id) return { action: "acknowledge", jobId: step.jobId };
    if (d.reservedTurns >= d.maxTurns || (d.elapsedMs ?? 0) >= d.totalTimeMs) return { action: "settled" };
    return { action: currentMemberChat(store, d) ? "continue" : "changed" };
  }
  if (d.state !== "failed" || step.state !== "failed" || step.mode !== "resume" || !step.sessionId || job.session_id !== step.sessionId ||
      job.state !== "failed" || job.stage !== "terminal" || !job.run_id || (d.elapsedMs ?? 0) >= d.totalTimeMs ||
      d.reservedTurns > d.maxTurns) return unavailable;
  const rejection = rejectedResume(store, step.jobId, String(job.run_id), Number(job.attempt));
  if (!rejection) return unavailable;
  const safe = store.db.prepare(`
    SELECT 1 FROM run_queue_attempts a
    JOIN runs r ON r.id=a.run_id AND r.project_id=a.project_id
    JOIN agent_sessions s ON s.id=? AND s.project_id=a.project_id
    JOIN context_deliveries c ON c.agent_request_id=? AND c.project_id=a.project_id
    WHERE a.project_id=? AND a.job_id=? AND a.attempt=? AND a.run_id=?
      AND a.state='failed' AND r.state='failed' AND a.stage='terminal'
      AND s.status=? AND s.native_available=? AND s.purpose='planning'
      AND c.session_id=s.id AND c.turn_id IS NULL AND c.attempt_id IS NULL AND c.acknowledged_at IS NULL
      AND c.state='failed' AND c.id=(SELECT context_delivery_id FROM collaboration_steps WHERE id=?)
      AND NOT EXISTS (SELECT 1 FROM agent_attempts WHERE job_id=a.job_id OR agent_request_id=c.agent_request_id)
  `).get(step.sessionId, step.agentRequestId, store.projectId, step.jobId, job.attempt, job.run_id,
    rejection === "occupied" ? "closed" : "unavailable", rejection === "occupied" ? 1 : 0, step.id);
  if (!safe) return;
  if (!currentMemberChat(store, d)) return { action: "changed" };
  if (store.db.prepare(`
    SELECT 1 FROM run_queue_jobs WHERE project_id=? AND
      (state IN ('queued','starting','running') OR
        (state='interrupted_unknown' AND (unknown_live_cleared<>1 OR acknowledged_request_id IS NULL)))
    UNION ALL SELECT 1 FROM runs WHERE project_id=? AND state IN ('created','starting','running') LIMIT 1
  `).get(store.projectId, store.projectId)) return { action: "busy" };
  // An old error string may clarify the label only after every safety gate.
  return { action: "rebuild", resumeFailure: rejection === "legacy" ? resumeFailure(step.errorMessage ?? "") : rejection };
}

// Run only after explicit queue verification or on reopen. A stale discussion
// never creates work here. A safely rolled-back claim retains the original job.
export function reconcileRecoveredChat(store: WorkspaceStore, d: Discussion, timestamp: string) {
  const step = d.steps?.at(-1);
  if (!isMemberChat(d) || !step?.jobId || step.resultMessageId || d.reservedTurns !== step.stepIndex + 1 ||
      !(d.state === "unknown" && step.state === "interrupted_unknown" && d.activeStepId === null ||
        d.state === "paused" && d.activeStepId === step.id && ["running", "queued"].includes(step.state))) return;
  const job = boundJob(store, d, step);
  if (!job) return;
  if (job.state === "queued" && !job.run_id && !job.stage) {
    if (step.state === "queued") return;
    if (job.attempt !== 0 && !store.db.prepare(`SELECT 1 FROM run_queue_attempts
        WHERE project_id=? AND job_id=? AND attempt=? AND state='rolled_back' AND stage='after_claim'
        AND NOT EXISTS (SELECT 1 FROM agent_attempts WHERE job_id=?)`)
        .get(store.projectId, step.jobId, job.attempt, step.jobId)) return;
    store.db.prepare("UPDATE collaboration_steps SET state='queued', error_message=NULL, updated_at=? WHERE id=?")
      .run(timestamp, step.id);
    store.db.prepare(`UPDATE collaboration_discussions SET state='paused', active_step_id=?, revision=revision+1,
      last_error=NULL, blocked_reason=NULL, updated_at=? WHERE id=?`).run(step.id, timestamp, d.id);
    return;
  }
  if (job.stage !== "terminal" || !job.run_id) return;
  if (job.state === "failed" || job.state === "cancelled" || job.state === "timed_out") {
    if (!store.db.prepare(`SELECT 1 FROM run_queue_attempts a
        JOIN runs r ON r.id=a.run_id AND r.project_id=a.project_id AND r.state=a.state
        WHERE a.job_id=? AND a.project_id=? AND a.run_id=? AND a.attempt=? AND a.state=? AND a.stage='terminal'`)
        .get(step.jobId, store.projectId, job.run_id, job.attempt, job.state)) return;
    const reason = job.state === "cancelled" ? "执行已取消" : job.state === "timed_out" ? "执行超时" : "执行失败";
    const exhausted = (d.elapsedMs ?? 0) >= d.totalTimeMs;
    store.db.prepare("UPDATE collaboration_steps SET state=?, error_message=?, updated_at=? WHERE id=?")
      .run(exhausted ? "timed_out" : job.state, reason, timestamp, step.id);
    store.db.prepare(`UPDATE collaboration_discussions SET state=?, active_step_id=NULL, revision=revision+1,
      last_error=?, blocked_reason=NULL, updated_at=? WHERE id=?`)
      .run(exhausted ? "budget_exhausted" : job.state === "cancelled" ? "cancelled" : "failed", reason, timestamp, d.id);
    return;
  }
  if (job.state !== "succeeded") return;
  const delivered = store.db.prepare(`
    SELECT a.session_id, a.result_message_id FROM agent_attempts a
      JOIN messages m ON m.id=a.result_message_id AND m.agent_session_id=a.session_id AND m.agent_turn_id=a.turn_id
      JOIN runs r ON r.id=a.run_id AND r.project_id=a.project_id AND r.state='succeeded'
    WHERE a.job_id=? AND a.project_id=? AND a.run_id=? AND a.attempt=? AND a.agent_request_id=?
      AND a.state='succeeded' AND m.role_id=? AND COALESCE(m.conversation_id,'default')=?
  `).get(step.jobId, store.projectId, job.run_id, job.attempt, step.agentRequestId, step.roleId, job.conversation_id);
  if (!delivered) return;
  store.db.prepare(`UPDATE collaboration_steps SET state='succeeded', session_id=?, result_message_id=?,
    error_message=NULL, updated_at=? WHERE id=?`).run(delivered.session_id, delivered.result_message_id, timestamp, step.id);
  const done = d.completedTurns + 1 >= d.maxTurns;
  store.db.prepare(`UPDATE collaboration_discussions SET state=?, completed_turns=completed_turns+1,
    active_step_id=NULL, revision=revision+1, last_error=NULL, blocked_reason=NULL, updated_at=?, completed_at=? WHERE id=?`)
    .run(done ? "completed" : "paused", timestamp, done ? timestamp : null, d.id);
}
