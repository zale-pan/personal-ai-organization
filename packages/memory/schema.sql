PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS workspace (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('implementation', 'review', 'discussion')),
  agent_config TEXT NOT NULL DEFAULT 'none',
  backend TEXT NOT NULL DEFAULT 'none',
  provider TEXT,
  model TEXT,
  effort TEXT,
  config_version INTEGER NOT NULL DEFAULT 1,
  provider_status TEXT NOT NULL DEFAULT 'disconnected',
  created_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  role_id TEXT REFERENCES roles(id),
  conversation_id TEXT,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT '',
  mentions TEXT NOT NULL DEFAULT '[]',
  request_id TEXT UNIQUE,
  agent_session_id TEXT,
  agent_turn_id TEXT,
  agent_item_id TEXT,
  agent_attempt INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  object_sha TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft',
  synthetic INTEGER NOT NULL DEFAULT 1,
  origin TEXT NOT NULL DEFAULT 'user',
  container_kind TEXT NOT NULL DEFAULT 'standard',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_work_tasks (
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id)
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);

CREATE INDEX IF NOT EXISTS task_dependencies_depends_on
  ON task_dependencies(depends_on_task_id, task_id);

CREATE TABLE IF NOT EXISTS rounds (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft',
  synthetic INTEGER NOT NULL DEFAULT 1,
  origin TEXT NOT NULL DEFAULT 'user',
  container_kind TEXT NOT NULL DEFAULT 'standard',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS requests (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  result TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  round_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('created','starting','running','succeeded','failed','cancelled','timed_out','interrupted_unknown')),
  attempt INTEGER NOT NULL DEFAULT 1,
  request_id TEXT NOT NULL UNIQUE,
  request_fingerprint TEXT NOT NULL,
  acknowledge_unknown_run_id TEXT,
  acknowledged_by_run_id TEXT,
  owner_pid INTEGER,
  owner_started_at TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  exit_code INTEGER,
  end_reason TEXT,
  stdout_bytes INTEGER NOT NULL DEFAULT 0,
  stderr_bytes INTEGER NOT NULL DEFAULT 0,
  stdout_sha256 TEXT,
  stderr_sha256 TEXT,
  log_truncated INTEGER NOT NULL DEFAULT 0,
  command_path TEXT NOT NULL,
  result_path TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_run
  ON runs(project_id) WHERE state IN ('created','starting','running');
CREATE INDEX IF NOT EXISTS runs_project_created ON runs(project_id, created_at);

CREATE TABLE IF NOT EXISTS run_queue_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  round_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  backend_version TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  input_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','starting','running','succeeded','failed','cancelled','timed_out','interrupted_unknown')),
  attempt INTEGER NOT NULL DEFAULT 0,
  run_id TEXT,
  owner_token TEXT,
  owner_pid INTEGER,
  owner_started_at TEXT,
  last_sequence INTEGER NOT NULL DEFAULT 0,
  stage TEXT CHECK (stage IS NULL OR stage IN ('after_claim','before_spawn','after_spawn','after_receipt','terminal')),
  session_id TEXT,
  agent_request_id TEXT,
  unknown_reason TEXT,
  unknown_live_cleared INTEGER NOT NULL DEFAULT 0,
  acknowledged_request_id TEXT UNIQUE,
  acknowledged_fingerprint TEXT,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, sequence)
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_queue_job
  ON run_queue_jobs(project_id) WHERE state IN ('starting','running');
CREATE INDEX IF NOT EXISTS run_queue_jobs_project_seq
  ON run_queue_jobs(project_id, sequence ASC);

CREATE TABLE IF NOT EXISTS run_queue_attempts (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES run_queue_jobs(id),
  project_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  owner_token TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting','running','succeeded','failed','cancelled','timed_out','interrupted_unknown','rolled_back')),
  stage TEXT CHECK (stage IS NULL OR stage IN ('after_claim','before_spawn','after_spawn','after_receipt','terminal')),
  session_id TEXT,
  cmd_fingerprint TEXT,
  owner_pid INTEGER,
  owner_started_at TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  exit_code INTEGER,
  end_reason TEXT,
  UNIQUE(job_id, attempt)
);

CREATE INDEX IF NOT EXISTS run_queue_attempts_job
  ON run_queue_attempts(job_id, attempt ASC);

CREATE TABLE IF NOT EXISTS agent_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  round_id TEXT NOT NULL REFERENCES rounds(id),
  role_id TEXT NOT NULL REFERENCES roles(id),
  candidate_id TEXT NOT NULL,
  session_id TEXT,
  conversation_id TEXT,
  purpose TEXT NOT NULL DEFAULT 'execute',
  context_snapshot_id TEXT,
  visibility_json TEXT NOT NULL DEFAULT '[]',
  prompt TEXT NOT NULL,
  backend TEXT NOT NULL DEFAULT 'codex-app-server',
  provider TEXT,
  model TEXT NOT NULL,
  effort TEXT,
  member_config_version INTEGER NOT NULL DEFAULT 1,
  member_config_fingerprint TEXT,
  effective_policy TEXT NOT NULL,
  candidate_baseline_hash TEXT NOT NULL,
  input_version INTEGER NOT NULL DEFAULT 1,
  schema_version INTEGER NOT NULL DEFAULT 1,
  input_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_requests_project_created
  ON agent_requests(project_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS agent_sessions (
  binding_generation INTEGER,
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id),
  candidate_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  backend_version TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  provider TEXT,
  model TEXT NOT NULL,
  effort TEXT,
  member_config_version INTEGER NOT NULL DEFAULT 1,
  member_config_fingerprint TEXT,
  purpose TEXT NOT NULL DEFAULT 'execute',
  visibility_json TEXT NOT NULL DEFAULT '[]',
  policy_key TEXT NOT NULL,
  effective_policy TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','closed','unavailable')),
  native_available INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE INDEX IF NOT EXISTS agent_sessions_project_role
  ON agent_sessions(project_id, role_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS agent_attempts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  agent_request_id TEXT NOT NULL REFERENCES agent_requests(id),
  session_id TEXT NOT NULL REFERENCES agent_sessions(id),
  thread_id TEXT NOT NULL,
  turn_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('start','resume')),
  state TEXT NOT NULL CHECK (state IN ('starting','running','succeeded','failed','cancelled','timed_out','interrupted_unknown')),
  result_message_id TEXT,
  last_item_id TEXT,
  unknown_reason TEXT,
  actual_provider TEXT,
  actual_model TEXT,
  actual_effort TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(job_id, attempt)
);

CREATE INDEX IF NOT EXISTS agent_attempts_run
  ON agent_attempts(project_id, run_id);

CREATE TABLE IF NOT EXISTS agent_approvals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id),
  session_id TEXT NOT NULL REFERENCES agent_sessions(id),
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  job_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  provider_request_id_json TEXT NOT NULL,
  provider_request_id_type TEXT NOT NULL CHECK (provider_request_id_type IN ('string','number')),
  kind TEXT NOT NULL CHECK (kind IN ('command','file','permissions')),
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','decided','expired')),
  decision TEXT CHECK (decision IS NULL OR decision IN ('accept','decline','cancel')),
  decision_request_id TEXT UNIQUE,
  decision_fingerprint TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  expired_at TEXT,
  UNIQUE(attempt, thread_id, turn_id, item_id, provider_request_id_json)
);

CREATE INDEX IF NOT EXISTS agent_approvals_project_state
  ON agent_approvals(project_id, state, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS collaboration_config (
  project_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  implementation_role_id TEXT REFERENCES roles(id),
  review_role_id TEXT REFERENCES roles(id),
  discussion_role_id TEXT REFERENCES roles(id),
  backend_config_version TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collaboration_discussions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  request_id TEXT NOT NULL UNIQUE,
  trigger_message_id TEXT NOT NULL REFERENCES messages(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  round_id TEXT NOT NULL REFERENCES rounds(id),
  candidate_id TEXT NOT NULL,
  participant_role_ids_json TEXT NOT NULL,
  participant_configs_json TEXT NOT NULL DEFAULT '[]',
  visibility_json TEXT NOT NULL,
  max_turns INTEGER NOT NULL CHECK (max_turns BETWEEN 1 AND 6),
  reserved_turns INTEGER NOT NULL DEFAULT 0,
  completed_turns INTEGER NOT NULL DEFAULT 0,
  timeout_ms INTEGER NOT NULL,
  total_time_ms INTEGER NOT NULL,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('prepared','running','paused','blocked','completed','failed','cancelled','unknown','budget_exhausted')),
  active_step_id TEXT,
  blocked_reason TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS collaboration_discussions_project_created
  ON collaboration_discussions(project_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS context_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  round_id TEXT NOT NULL REFERENCES rounds(id),
  text TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sources_json TEXT NOT NULL,
  cursor_json TEXT,
  truncated INTEGER NOT NULL DEFAULT 0,
  omitted INTEGER NOT NULL DEFAULT 0,
  input_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS context_snapshots_project_lookup
  ON context_snapshots(project_id, role_id, task_id, round_id, input_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS collaboration_steps (
  id TEXT PRIMARY KEY,
  discussion_id TEXT NOT NULL REFERENCES collaboration_discussions(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id),
  role_kind TEXT NOT NULL CHECK (role_kind IN ('implementation','review','discussion')),
  purpose TEXT NOT NULL CHECK (purpose IN ('planning')),
  mode TEXT NOT NULL CHECK (mode IN ('start','resume')),
  request_id TEXT NOT NULL UNIQUE,
  agent_request_id TEXT REFERENCES agent_requests(id),
  job_id TEXT,
  session_id TEXT REFERENCES agent_sessions(id),
  context_snapshot_id TEXT REFERENCES context_snapshots(id),
  result_message_id TEXT REFERENCES messages(id),
  state TEXT NOT NULL CHECK (state IN ('reserved','queued','running','succeeded','failed','cancelled','timed_out','interrupted_unknown','blocked')),
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(discussion_id, step_index)
);

CREATE INDEX IF NOT EXISTS collaboration_steps_discussion_idx
  ON collaboration_steps(discussion_id, step_index ASC);

CREATE TABLE IF NOT EXISTS collaboration_plans (
  source_message_id TEXT,
  plan_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  request_id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  round_id TEXT NOT NULL REFERENCES rounds(id),
  candidate_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  inputs_json TEXT NOT NULL,
  acceptance_json TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  visibility_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft','review_pending','awaiting_user','approved','rejected')),
  fingerprint TEXT NOT NULL,
  config_revision INTEGER,
  review_request_id TEXT,
  review_discussion_id TEXT REFERENCES collaboration_discussions(id),
  review_result_message_id TEXT REFERENCES messages(id),
  decision TEXT CHECK (decision IS NULL OR decision IN ('approve','reject')),
  decision_reason TEXT,
  decision_request_id TEXT UNIQUE,
  decided_by TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, version)
);

CREATE INDEX IF NOT EXISTS collaboration_plans_project_created
  ON collaboration_plans(project_id, created_at ASC, plan_id ASC, version ASC);

CREATE TABLE IF NOT EXISTS project_knowledge (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  text TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  visibility_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','confirmed','invalidated')),
  invalidated_reason TEXT,
  request_id TEXT NOT NULL UNIQUE,
  confirm_request_id TEXT UNIQUE,
  invalidate_request_id TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS project_knowledge_project_created
  ON project_knowledge(project_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS development_rounds (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  parent_round_id TEXT REFERENCES development_rounds(id),
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  plan_fingerprint TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  round_id TEXT NOT NULL REFERENCES rounds(id),
  candidate_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('frozen','dispatched','running','submitted','verifying','verified','failed','unknown','applying','apply_conflict','applied')),
  write_permission INTEGER NOT NULL DEFAULT 0,
  request_id TEXT NOT NULL UNIQUE,
  dispatch_request_id TEXT UNIQUE,
  submit_request_id TEXT UNIQUE,
  verify_request_id TEXT UNIQUE,
  retry_request_id TEXT UNIQUE,
  apply_request_id TEXT UNIQUE,
  manifest_hash TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  commands_json TEXT NOT NULL DEFAULT '[]',
  job_id TEXT,
  agent_request_id TEXT,
  review_job_id TEXT,
  review_session_id TEXT,
  implementation_session_id TEXT,
  submission_json TEXT,
  checks_json TEXT NOT NULL DEFAULT '[]',
  conflicts_json TEXT NOT NULL DEFAULT '[]',
  apply_progress_json TEXT,
  summary_path TEXT,
  failure_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (plan_id, plan_version) REFERENCES collaboration_plans(plan_id, version)
);

CREATE INDEX IF NOT EXISTS development_rounds_project_created
  ON development_rounds(project_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS message_dispatches (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  project_id TEXT NOT NULL,
  request_id TEXT,
  status TEXT NOT NULL,
  mode TEXT,
  code TEXT,
  reason TEXT,
  discussion_id TEXT,
  candidate_id TEXT,
  targets_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_api_calls (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  agent_request_id TEXT NOT NULL,
  authorization_id TEXT,
  session_id TEXT,
  backend TEXT NOT NULL,
  provider TEXT NOT NULL,
  requested_model TEXT NOT NULL,
  actual_model TEXT,
  step_index INTEGER NOT NULL,
  provider_request_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('started','succeeded','failed','cancelled','unknown')),
  input_tokens INTEGER,
  output_tokens INTEGER,
  estimated_cost_usd REAL,
  error_message TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE INDEX IF NOT EXISTS model_api_calls_request
  ON model_api_calls(project_id, agent_request_id, step_index ASC);

CREATE INDEX IF NOT EXISTS model_api_calls_auth
  ON model_api_calls(project_id, authorization_id, backend);

CREATE TABLE IF NOT EXISTS model_api_tool_calls (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  agent_request_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_sha256 TEXT NOT NULL,
  args_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed','completed','failed','unknown')),
  result_json TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, backend, agent_request_id, call_id)
);

CREATE INDEX IF NOT EXISTS model_api_tool_calls_lookup
  ON model_api_tool_calls(project_id, backend, agent_request_id, call_id);

CREATE TABLE IF NOT EXISTS model_api_checkpoints (
  agent_request_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  member_config_fingerprint TEXT,
  step_index INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('awaiting_dispatch','dispatching','tools_completed','completed')),
  conversation_state_json TEXT NOT NULL,
  tool_call_ids_json TEXT NOT NULL DEFAULT '[]',
  args_digests_json TEXT NOT NULL DEFAULT '[]',
  outbound_call_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_deliveries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  round_id TEXT NOT NULL REFERENCES rounds(id),
  candidate_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('planning','execute')),
  session_id TEXT REFERENCES agent_sessions(id),
  thread_id TEXT,
  generation_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  member_config_version INTEGER NOT NULL DEFAULT 1,
  member_config_fingerprint TEXT,
  request_id TEXT NOT NULL UNIQUE,
  agent_request_id TEXT REFERENCES agent_requests(id),
  attempt_id TEXT,
  turn_id TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('initial','delta','rebuild')),
  state TEXT NOT NULL CHECK (state IN ('planned','in_flight','acknowledged','failed','unknown','rebuild_required')),
  rebuild_reason TEXT,
  input_hash TEXT NOT NULL,
  context_text TEXT NOT NULL,
  context_bytes INTEGER NOT NULL,
  payload_hash TEXT,
  prompt_bytes INTEGER,
  visibility_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  omissions_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  acknowledged_at TEXT
);

CREATE INDEX IF NOT EXISTS context_deliveries_project_recent
  ON context_deliveries(project_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS context_deliveries_session_lookup
  ON context_deliveries(project_id, session_id, purpose, state, created_at DESC);

CREATE INDEX IF NOT EXISTS context_deliveries_agent_req
  ON context_deliveries(project_id, agent_request_id);

CREATE TABLE IF NOT EXISTS context_delivery_items (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES context_deliveries(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  session_id TEXT REFERENCES agent_sessions(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('planning','execute')),
  generation_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('message','plan','knowledge')),
  source_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  effective_status TEXT NOT NULL,
  change_type TEXT NOT NULL DEFAULT 'new',
  segment_start INTEGER NOT NULL CHECK (segment_start >= 0),
  segment_end INTEGER NOT NULL CHECK (segment_end >= segment_start),
  total_bytes INTEGER NOT NULL CHECK (total_bytes >= segment_end),
  complete INTEGER NOT NULL DEFAULT 1 CHECK (complete IN (0, 1)),
  visibility_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS context_delivery_items_delivery
  ON context_delivery_items(delivery_id, source_kind, source_id);

CREATE INDEX IF NOT EXISTS context_delivery_items_session
  ON context_delivery_items(project_id, session_id, purpose, source_kind, source_id);

CREATE TABLE IF NOT EXISTS project_discussion_scopes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  container_kind TEXT NOT NULL CHECK (container_kind IN ('system_project_discussion')),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  round_id TEXT NOT NULL REFERENCES rounds(id),
  candidate_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','closed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_project_discussion_scope
  ON project_discussion_scopes(project_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS member_bindings (
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id),
  generation INTEGER NOT NULL DEFAULT 1,
  backend TEXT NOT NULL DEFAULT 'none',
  provider TEXT,
  model TEXT,
  effort TEXT,
  member_config_version INTEGER NOT NULL DEFAULT 1,
  member_config_fingerprint TEXT,
  discussion_scope_id TEXT REFERENCES project_discussion_scopes(id),
  session_id TEXT REFERENCES agent_sessions(id),
  status TEXT NOT NULL CHECK (status IN ('unprepared','preparing','ready_without_session','connected','blocked','rebuild_required','unknown','closed')),
  reason TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, role_id)
);

CREATE INDEX IF NOT EXISTS member_bindings_project_status
  ON member_bindings(project_id, status);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'plan' CHECK (mode IN ('plan', 'build')),
  source_conversation_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE INDEX IF NOT EXISTS conversations_project_updated
  ON conversations(project_id, archived_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS conversation_handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  from_conversation_id TEXT NOT NULL,
  to_conversation_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'build' CHECK (mode IN ('plan', 'build')),
  source_message_ids_json TEXT NOT NULL DEFAULT '[]',
  task_id TEXT,
  target_message_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS direct_builds (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  round_id TEXT NOT NULL,
  job_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('running','ready','applied','discarded','failed')),
  summary_message_id TEXT,
  error_message TEXT,
  ready_digest TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS direct_builds_project_conv_idx
  ON direct_builds(project_id, conversation_id, created_at);
