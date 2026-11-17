Retention clarification: checks are actions, not permanent artifacts. Closed round process records end as ONE short Markdown. Legacy event ledgers are transitional only: follow the five exit conditions in docs/STEWARD_STORAGE_VALIDATION.zh-CN.md. This applies after explicit migration; it does not alter an active frozen contract. Legacy text below requiring perpetual originals or append-only history ceases to apply to retired objects; do not replace it with a permanent event database.

> 2026-11-12 默认路线：新项目采用 docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md 的轻量流程和 docs/STEWARD_STORAGE_VALIDATION.zh-CN.md 的逐类清理条件。只检查当前任务、实际依赖与所需关闭摘要；不默认全历史原件验链、双副本或每项目重建P0治理平台。模板配置不等于宿主已实现。以下文件式协议属于 legacy 兼容说明，仅适用于明确仍使用该模式的项目；旧冻结合同必须经明确切换，不能自动跳过。实施权限、真实批准/dispatch和独立验收始终保留。

# Repository Instructions for Coding Agents

## Required startup order

1. If acting as the Implementation Agent, read `tasks/CURRENT_TASK.md` first and obey
   its stop/authorization state before inspecting implementation files.
2. Read `AGENTS.md`, locate the exact package named by the approved current route,
   and verify every package entry's raw-byte hash with a tool. Stop on any mismatch.
3. Compare the live route with its frozen package copy, then read the frozen
   `COLLABORATION_POLICY.json`, task manifest, English task document and round instruction.
4. Resolve Goal/AC references using the frozen `PROJECT_GOALS.json`; inspect only the
   relevant phase and next action in the frozen `DEVELOPMENT_STATUS.json`.
5. Read other packaged snapshots or implementation files only when the task requires them.
   Read the frozen consultation only to confirm `agreed`; other Chinese views are optional.
6. Run the project consistency check before development.

Bootstrap exception: while the checks do not yet exist, only the dedicated governance
bootstrap task may be approved. The Task Steward must manually validate its references,
exact paths, and protected-surface exclusions first. No business task may use this exception.

## Source-of-truth rules

- `PROJECT_GOALS.json` owns goals and acceptance criteria.
- `DEVELOPMENT_STATUS.json` owns phase status, accepted progress, and next action.
- `COLLABORATION_POLICY.json` owns role permissions.
- The English task document plus JSON manifest own the current implementation contract.
- Completion reports are agent claims, not verification evidence.
- Every new dispatched round is bound to an immutable `package/round-manifest.json`
  and raw-byte copies of all Steward-provided inputs. Verify all hashes with a tool; read
  only the minimum `agent_read_set` by default.
- `artifacts/events/governance-events.jsonl` is append-only transition history; the status
  ledger remains authoritative for current state.
- Markdown explains intent; file presence proves configured at most.
- Keep configured, implemented, exercised, and verified distinct.

## Change protocol

- The Implementation Agent works only on the first pending task in `next_actions`, and
  only when that task is explicitly `approved`.
- Before approving a task, the Task Steward must create its Chinese consultation record,
  discuss scope and design with the user, and record an explicit `agreed` decision.
- Do not dispatch or implement a task while its consultation has unresolved material
  questions or lacks user agreement.
- The implementation agent may write only exact manifest paths.
- Run scope and project checks before handoff.
- The Task Steward reviews implementation read-only and independently proves all required gates; reuse valid evidence under the orchestration rule.
- Corrections create a new round; never overwrite completed rounds.
- After dispatch, an input hash mismatch requires a new round. Only the Task Steward may
  append governance events or create round provenance manifests.
- Update status, evidence, limitations, queue, and human tracking together.
- Never mark verified without resolvable independent evidence.
- Never modify protected surfaces unless the user explicitly creates an authorized task.

## Human-review protocol

- Machine facts have deterministic generated review views and a read-only stale-view check.
  Before the P0 checker is verified, the Task Steward manually checks these views; no
  business task may be approved in that bootstrap state.
- Goal, roadmap, task catalog, traceability, component-boundary, and current-progress
  views must distinguish facts, assumptions, risks, open decisions, and evidence level.
- Chinese review documents are derived views and may not assert a stronger status than
  the machine ledger.

## Temporal and dispatch gates

P0 must implement and independently verify CONSULTATION_WITNESS_RULES.md, including
different-position evolution, same-position conflict and historical-event causality.
Approval is not dispatch. Before edits, require an exact current manifest-hash dispatch
binding and compare explicit task/round IDs across live/frozen task, route and package.
Do not inherit previous-project verification or request unchanged recorded consent again.

## Independent acceptance execution

Follow COLLABORATION_POLICY.json.verification_execution and docs/ACCEPTANCE_EXECUTION_RULES.zh-CN.md. Freeze an exact acceptance plan using tasks/_templates/acceptance-plan.template.json. Complete safe independent checks and collect all findings after ordinary failures;one full suite,without a near-full focused duplicate. Stop only affected checks for safety/provenance or impossible dependencies and report the reason. Never overwrite dispatched inputs;authorized Steward-only review amendments bind the original manifest/plan and immutable metadata evidence without changing implementation permission. Template configuration is not automatic enforcement or project activation.

## Steward orchestration and deduplication

Follow docs/STEWARD_ORCHESTRATION_RULES.zh-CN.md. Reuse one attributable inventory and one external candidate per logical operation;check identities,exact paths and immutable event references before expensive checks. Reuse independent results only with matching input/environment/state check keys and resolvable evidence;resume failed candidates from the affected step. Dispatch does not normally run business acceptance tests. Keep one approved main regression plus unique probes;explicit approved affected-only coverage overrides the full-suite default. Governance closure alone does not invalidate unchanged business results. Preserve live publication reconciliation and every mandatory checker gate;do not invent incremental checker/cache support or change implementation without exact authorization. Freeze this orchestration rule in new round plans;existing frozen inputs remain unchanged.

Follow docs/STEWARD_STORAGE_VALIDATION.zh-CN.md, including section 6. Register owned paths, purpose, consumers and release conditions. After independent closure, retain one short Markdown per round, release active references, accept any required retirement checkpoint, then clean expired run data. Keep source and formal tests. Record cleanup separately as cleaned, partial or blocked with exact remaining pins and retry triggers. Active evidence and unknown losses remain protected. Retirement support and LIFE-01 through LIFE-06 require independent validation; documentation does not prove implementation. Do not rewrite frozen packages or infer new implementation/deletion permission.
