import { createHash } from "node:crypto";
import type { WorkspaceStore } from "../workspace/project-store.ts";

// Only written by the Codex thread/resume rejection branch, before a turn or
// agent attempt exists. A provider error string is never evidence of delivery.
function fingerprint(store: WorkspaceStore, jobId: string, runId: string, attempt: number) {
  const row = store.db.prepare(`
    SELECT j.id AS queue_id, j.run_id, j.attempt, j.owner_token, j.input_hash AS job_hash,
      m.body AS trigger_body, m.audience AS trigger_audience, m.conversation_id AS trigger_conversation,
      b.generation AS member_epoch, b.session_id AS last_session, b.discussion_scope_id AS member_scope,
      b.member_config_version AS bound_version, b.member_config_fingerprint AS bound_config,
      d.id AS discussion, d.trigger_message_id, d.participant_role_ids_json, d.participant_configs_json,
      d.visibility_json AS recipients, d.max_turns, d.total_time_ms, d.timeout_ms,
      s.id AS step, s.step_index, s.role_kind, s.context_delivery_id, t.thread_id, t.binding_generation,
      a.* FROM run_queue_jobs j
    JOIN agent_requests a ON a.id=j.agent_request_id AND a.project_id=j.project_id
    JOIN agent_sessions t ON t.id=a.session_id AND t.project_id=j.project_id AND t.role_id=a.role_id
    JOIN collaboration_steps s ON s.job_id=j.id AND s.agent_request_id=a.id AND s.project_id=j.project_id
      AND s.request_id=a.request_id AND s.role_id=a.role_id AND s.session_id=t.id AND s.mode='resume'
    JOIN collaboration_discussions d ON d.id=s.discussion_id AND d.project_id=j.project_id
      AND d.task_id=j.task_id AND d.round_id=j.round_id AND d.candidate_id=a.candidate_id
    JOIN messages m ON m.id=d.trigger_message_id
    JOIN member_bindings b ON b.project_id=j.project_id AND b.role_id=a.role_id
    WHERE j.project_id=? AND j.id=? AND j.run_id=? AND j.attempt=? AND j.backend='codex-app-server'
      AND a.purpose='planning' AND a.backend=j.backend AND a.task_id=j.task_id AND a.round_id=j.round_id
      AND d.request_id='chat-mention-disc:' || d.trigger_message_id
      AND j.request_id='queue-' || s.request_id
  `).get(store.projectId, jobId, runId, attempt);
  return row && createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

export function recordRejectedResume(
  store: WorkspaceStore, job: { jobId: string; runId: string; attempt: number },
) {
  const hash = fingerprint(store, job.jobId, job.runId, job.attempt);
  if (!hash) return;
  store.db.prepare("INSERT INTO requests(key, fingerprint, result) VALUES (?, ?, '{}')")
    .run("codex-resume-rejected:" + job.runId, hash);
  store.db.prepare(`UPDATE context_deliveries SET state='failed', updated_at=?
      WHERE project_id=? AND agent_request_id=(SELECT agent_request_id FROM run_queue_jobs WHERE id=? AND run_id=?)
      AND state='planned' AND turn_id IS NULL AND attempt_id IS NULL AND acknowledged_at IS NULL`)
    .run(new Date().toISOString(), store.projectId, job.jobId, job.runId);
}

export function hasRejectedResume(store: WorkspaceStore, jobId: string, runId: string, attempt: number) {
  const receipt = store.db.prepare("SELECT fingerprint FROM requests WHERE key=?")
    .get("codex-resume-rejected:" + runId);
  return !!receipt && receipt.fingerprint === fingerprint(store, jobId, runId, attempt);
}
