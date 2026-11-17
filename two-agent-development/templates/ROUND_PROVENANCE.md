Retention clarification: checks are actions, not permanent artifacts. Closed round process records end as ONE short Markdown. Legacy event ledgers are transitional only: follow the five exit conditions in docs/STEWARD_STORAGE_VALIDATION.zh-CN.md. This applies after explicit migration; it does not alter an active frozen contract. Legacy text below requiring perpetual originals or append-only history ceases to apply to retired objects; do not replace it with a permanent event database.

> 2026-11-12 默认路线：新项目采用 docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 的轻量流程和 docs/STEWARD_STORAGE_VALIDATION.zh-CN.md 的逐类清理条件。只检查当前任务、实际依赖与所需关闭摘要；不默认全历史原件验链、双副本或每项目重建P0治理平台。模板配置不等于宿主已实现。以下文件式协议属于 legacy 兼容说明，仅适用于明确仍使用该模式的项目；旧冻结合同必须经明确切换，不能自动跳过。实施权限、真实批准/dispatch和独立验收始终保留。

# Immutable round package protocol

This is the only round-input protocol for new projects created from this template.
Copying files does not activate or verify the protocol. Before P0 checker verification,
only the separately authorized governance bootstrap task may use a manually reviewed
package; no business task may be dispatched.

## Package layout

The Task Steward creates `task_interactions/<task-id>/round-NNN/package/` before dispatch:

```text
package/
  round-manifest.json            # inventory; never an input to itself
  inputs/<repository-relative-path>  # path-preserving raw-byte copies
```

The package contains **every Steward-provided input the Implementation Agent is told to
use**, not merely hashes of mutable live documents. Minimum inventory: configured stable
prompt source, `AGENTS.md`, `COLLABORATION_POLICY.json`, `PROJECT_GOALS.json`,
`DEVELOPMENT_STATUS.json`, `tasks/CURRENT_TASK.md`, agreed consultation, English task
document, exact task manifest, and round instruction. Add every optional design/reference
document and supplied source baseline named as an input. A named but unlisted input is a
dispatch failure. Do not implicitly package a whole repository or copy secrets, credentials,
real enterprise data, or protected inputs. Large/binary inputs need an explicit path, size,
hash, and approved inclusion; otherwise narrow the task. Runtime tool outputs are evidence,
not retroactive frozen inputs.
The approved task manifest declares a closed, exact `governed_input_paths` inventory;
the builder requires it to equal the package inventory. This is distinct from
`allowed_write_paths`, which authorizes outputs only.

`tasks/CURRENT_TASK.md` remains a **mutable route**, not a historical fact source. It
points to the current package manifest and carries approval/draft state. Its pre-dispatch
bytes are copied into `package/inputs/tasks/CURRENT_TASK.md`; that snapshot is the round
input. The route must not contain the package manifest digest, avoiding a self-hash cycle.
The manifest itself is bound by the `task_dispatched` event artifact hash. The Implementation
Agent uses the live route only to find the current package, then reads governed documents
**from the package**, not mutable originals. Stop if route, snapshot, event, task/round ID,
approval, consultation, or exact write paths disagree. Historical packages remain valid
when the live ledger moves on.

The exact authorized `round-NNN/completion-report.yaml` is outside `package/`. Verification
and event records are also outside it. The Implementation Agent may never write, delete,
rename, or replace package paths. Output authorization never covers `package/`.

The manifest also names a small `agent_read_set`: task contract, exact authorization, and
round instruction by default. The agent verifies hashes for **all** package entries with
a tool, but does not load all their contents into model context. It opens other snapshots
only when a numbered requirement needs them. Package copying improves provenance; it
does not by itself reduce model tokens, and unnecessary broad reading defeats the goal.

## Hash and lifecycle rules

Use `round-manifest.template.json`. Each input records `kind`, advisory live
`source_path`, authoritative `snapshot_path`, raw-byte length, and lowercase SHA-256.
Paths are POSIX-style, repository-relative, exact, unique after Unicode normalization and
case folding, and must resolve inside the package. Reject traversal, absolute paths,
symlinks/reparse points, missing files, duplicate paths, and unexpected files under
`package/inputs/`. Hash raw bytes; never normalize newlines, Unicode, or whitespace.
The manifest is deterministic UTF-8/LF JSON; its own hash is in the dispatch event.

Before dispatch, compare each copy byte-for-byte with its declared live source and check
the complete inventory, scope, consultation, status, generated views, and project state.
After dispatch, **never require historical copies to match mutable live sources**. Rehash
the package and validate event binding. Any correction or added input needs a new package.
Do not repair an old one. If the provider cannot export its received system prompt, the
prompt digest proves only the configured repository source. Hashes are not external
signatures, trusted timestamps, or OS immutability; use ACLs/separate identities for that.

## Activation gate

The Implementation Agent must implement/adapt the read-only package/project/scope checks
and positive/negative tests under the agreed exact-path P0 governance task. The Task
Steward independently reruns and records evidence before policy activation or any business
task approval. The P0 manually reviewed package is a bootstrap exception, not an alternate
round protocol or proof that automated checks were exercised before they existed.

## Exact round identities and shared-workspace release

Task manifests declare an explicit round_id. Independently compare task_id and round_id
in live task, frozen task, route, package and report, plus the exact report path and
manifest digest. Replacing text in paths is insufficient; a stale top-level round_id must
reject. Preserve live-source equality only before dispatch, never as a historical gate.

With prior exact user consent and a shared workspace, publish the verified package through
CURRENT_TASK and preserve a route/hash, manifest/hash, release-time/channel receipt in
the same governance change. Append the actual task_dispatched binding after project,
scope, sources, identities and views pass. Approval/package presence alone is not dispatch.
Publication proves no provider receipt/start. The report is naturally absent at this
point: record the genuine missing finding, never fabricate a placeholder report.

Preserve superseded undispatched preparations and failed packages in new-round recovery,
as described by STATUS_TRANSITIONS.md. Include CONSULTATION_WITNESS_RULES.md in the P0
governed_input_paths when supplying these requirements; all provided references require
path-preserving immutable copies, including test/source baselines actually supplied.

## Steward execution cost

Follow docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md for one reusable external candidate,
input inventory reuse,cheap identity/reference prechecks and resuming failed steps.
Freeze every declared input,but do not copy the entire historical workspace merely to
prepare each state. Existing tools may still require one complete projection or full
hash verification;record that limitation and execute the required gate. Reuse does not
remove raw-byte provenance,drift guards,actual release receipts or live reconciliation.

Follow docs/STEWARD_STORAGE_VALIDATION.zh-CN.md. Persist the complete required scope
inventory before implementation and hash-bind its immutable path;do not keep the only
baseline/inventory copy in system Temp. Store required raw objects or verified references
in durable audit storage;reuse content-addressed objects instead of copying all history.
Document coverage,exclusions,capture event head and verified copies without self-hash
cycles. A post-loss inventory cannot prove pre-implementation bytes or erase a proof gap.
