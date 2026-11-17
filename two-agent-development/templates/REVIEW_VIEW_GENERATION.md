# Deterministic human-review views

Machine facts are edited once. The Task Steward owns `PROJECT_GOALS.json`,
`DEVELOPMENT_STATUS.json`, and `COMPONENT_REGISTRY.json`; a renderer produces the Markdown
views mapped in `review-views.json`. Views are not independent fact sources. The project
brief, consultations, architecture decisions, task contracts, instructions, and verification
narratives remain authored documents, not renderer output.

## Output contract

- Render deterministic UTF-8/LF, stable rows/fields, and no wall-clock timestamps or
  environment-dependent paths.
- Begin each generated file with a marker naming source JSON files and raw-byte SHA-256
  digests. Never put the output's digest in itself.
- `--check` is strictly read-only: render in memory and compare complete output bytes.
  Missing, stale, manually changed, or stronger-than-source views fail. `--write` is
  Task-Steward-only and writes only exact configured outputs.
- A source/status/evidence update and all affected views are one governance change; append
  the relevant event in that change. The checker validates final source, rendered bytes,
  event chain, and cited evidence. It never regenerates views as a repair.
- Facts, assumptions, risks, gaps, limitations, evidence level, and maturity come from JSON.
  If a needed human statement has no source field, approve a schema change or keep it in a
  separate authored decision note. Never parse Markdown back into status.

To avoid reproducing eight overlapping pages, this template generates three outputs:
`docs/GOVERNANCE_REVIEW.zh-CN.md` (separate sections for goals, status, component registry,
and overall planning), `TASK_CATALOG.md`, and `TRACEABILITY_MATRIX.md`. English task contracts
and authored decision narratives remain separate. Do not overwrite authored roadmap prose.

Generation removes manual synchronization, not the tokens consumed when a model reads
the output. The default agent route loads no generated views; the Task Steward reads only
the consolidated Chinese entry unless a decision needs a detailed table. Never load all
generated pages merely because they exist. JSON remains the only status authority.

An Implementation Agent must implement/adapt the renderer and read-only check under the
agreed exact-path P0 governance task; Task Steward does not write renderer/checker code.
Positive tests cover deterministic generation and all mappings. Negative tests alter a
generated claim, remove an output, change JSON without regeneration, and attempt output
outside the allowlist. Task Steward independently tests both modes in scratch, proves
`--check` makes no writes, then activates the workflow. Until then this is a **configured
contract**, not an active control; no business task may be approved.
