Retention clarification: checks are actions, not permanent artifacts. Closed round process records end as ONE short Markdown. Legacy event ledgers are transitional only: follow the five exit conditions in docs/STEWARD_STORAGE_VALIDATION.zh-CN.md. This applies after explicit migration; it does not alter an active frozen contract. Legacy text below requiring perpetual originals or append-only history ceases to apply to retired objects; do not replace it with a permanent event database.

> 2026-11-12 默认路线：新项目采用 docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 的轻量流程和 docs/STEWARD_STORAGE_VALIDATION.zh-CN.md 的逐类清理条件。只检查当前任务、实际依赖与所需关闭摘要；不默认全历史原件验链、双副本或每项目重建P0治理平台。模板配置不等于宿主已实现。以下文件式协议属于 legacy 兼容说明，仅适用于明确仍使用该模式的项目；旧冻结合同必须经明确切换，不能自动跳过。实施权限、真实批准/dispatch和独立验收始终保留。

# Append-only governance event protocol

`artifacts/events/governance-events.jsonl` records accepted governance transitions. It is
an audit history; `DEVELOPMENT_STATUS.json` remains authoritative for current state.

## Ownership and creation

- Only the Task Steward appends events.
- The Implementation Agent has no event-log write permission.
- A copied template contains no event log. The Task Steward creates the log only when the
  target project records its first real event.
- One UTF-8 JSON object is appended per line. Existing lines are never edited or removed.

## Required event fields

- `schema_version`, globally unique `event_id`, positive `sequence`, `event_type`, and
  RFC 3339 UTC `occurred_at`;
- durable `actor_role` and optional runtime assignment;
- `task_id` when the event concerns a task;
- `state_domain` plus `previous_state` and `new_state` when state changes;
- `artifact_hashes` for artifacts that justify the transition;
- `previous_event_hash` and `event_hash`;
- optional `reason`, `limitations`, and `supersedes_event_id`.

## Hash-chain rules

To compute `event_hash`, remove only the `event_hash` field and serialize the remaining
object with RFC 8785 JSON Canonicalization Scheme (JCS). Hash those exact UTF-8 bytes with
SHA-256 and store lowercase hex. NaN, Infinity, duplicate keys, and non-JSON values are
invalid. `sequence` is an integer; times and hashes are strings.
The first event uses `previous_event_hash: null`; every later event copies the immediately
preceding event's `event_hash`. Newline bytes are not part of the event hash.

Do not include `governance-events.jsonl` itself in `artifact_hashes`; that would create a
circular digest. Hash an immutable ledger transition baseline, round manifest, report,
or verification artifact. Do not hash a mutable live ledger or generated view directly:
later legitimate changes would break historical event validation.

## Minimum transition events

- `project_initialized`;
- `consultation_agreed`;
- `task_approved`;
- `task_dispatched`;
- `implementation_started` when observable;
- `implementation_submitted`;
- `verification_failed` or `task_verified`;
- `task_superseded` or `task_blocked` when applicable.
- `governance_metadata_updated` only for an authorized project metadata self-transition
  (`initialized` → `initialized`) linked to an immutable baseline; it does not approve
  implementation or prove independent verification.

Corrections append a new event and may identify `supersedes_event_id`; they never rewrite
history. The project checker must verify JSON parsing, unique monotonic sequence numbers,
event IDs, RFC 3339 timestamps, the complete hash chain, allowed transitions per
`state_domain`, referenced artifact hashes, and agreement between the final relevant event
and the current ledger state.

An intact hash chain detects repository-record tampering; it is not an external timestamp,
signature, immutable store, or operating-system security boundary.

## First-consultation evidence and current-round dispatch

Follow CONSULTATION_WITNESS_RULES.md. Extract task-specific states only from hash-valid
immutable DEVELOPMENT_STATUS.json baselines bound by earlier events. For a first
consultation event, the latest earlier position is authoritative; all artifacts at that
position must agree. Older different states are chronological evolution. Future evidence
and the live ledger cannot prove the past. Once tracked, consultation follows its event
chain; subsequent metadata never resets it. Invalid artifacts always remain errors.

Validate every historical event/hash/artifact, but reconcile live dispatch_status only
with the task's current round. A previous round's dispatched event cannot approve the new
round. task_dispatched must bind the exact current manifest hash. Shared-workspace release
also binds a Steward-owned receipt of route hash, manifest hash, release time and channel;
publication does not imply provider receipt, start or successful implementation.

Preflight proposed events against an external isolated projection before appending them
to the accepted log. Projection candidates are audit evidence, not repository events.
If preflight fails, preserve evidence and stop that transition; never append an invalid
candidate to the real chain or assume routine permission to delete accepted history.

Before expensive projection checks,validate explicit identities,transition fields and
reference locations. Bind immutable baselines or package snapshots,never live proposals,
ledgers or generated views. Preserve a rejected external candidate and its raw error;
repair only the unaccepted projection and resume affected checks in the same candidate
when safe. Do not recopy the whole history or rerun unchanged business suites for event
metadata fixes. Approved and dispatched states may be checked in one candidate and
published in one governance operation with distinct append-only events and a real
release receipt. Follow docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md;mandatory event-chain
validation and final live-state reconciliation remain required.

Baseline inventory files and migration/recovery indexes that justify a transition must
have immutable paths and hashes with documented capture scope. Temp paths cannot be the
sole durable basis of later acceptance. Preserve original event references when objects
move;append versioned migration evidence and verify copied bytes rather than rewriting
history. Follow docs/STEWARD_STORAGE_VALIDATION.zh-CN.md for retention and proof-loss
handling;neither cleanup nor a generic request to continue authorizes a historical waiver.
