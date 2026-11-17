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
  provider_status TEXT NOT NULL DEFAULT 'disconnected',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL REFERENCES roles(id),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT '',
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
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rounds (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft',
  synthetic INTEGER NOT NULL DEFAULT 1,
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
  prompt TEXT NOT NULL,
  model TEXT NOT NULL,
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
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id),
  candidate_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  backend_version TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  model TEXT NOT NULL,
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
