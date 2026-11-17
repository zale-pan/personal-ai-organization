# Task interaction audit records

This directory is append-only and records what was actually dispatched and reported.

`_templates/` contains blank format examples only. Files there are never a dispatch,
claim, review, or verification record and must never be cited as evidence. Create a real
`<task-id>/round-NNN/` directory only after the task is approved and actually dispatched.
Each new round contains `instruction.md` and a Steward-created
`package/` with `round-manifest.json` and copies of all supplied input bytes. It freezes
at `task_dispatched`. The P0 bootstrap exception does not grant business-task authority.

- `tasks/**`: intended work and exact authorization.
- `task_interactions/**`: actual instructions and agent claims.
- `artifacts/verification/**`: independent Task Steward observations.
- `DEVELOPMENT_STATUS.json`: accepted status and next action.

The Implementation Agent may write only the exact current `completion-report.yaml`
declared by the manifest. It must not edit instructions, reviews, verification, other
rounds, or ledgers. A correction always creates the next zero-padded round. Missing or
invalid reports remain missing or invalid; never reconstruct or silently repair them.
