# First-consultation temporal witness contract

This is a normative bootstrap requirement, not an implemented checker or a project event.
The new project's Implementation Agent must implement and test it under an approved exact
P0 manifest. The Task Steward independently verifies it before policy activation.

## Vocabulary and event boundary

Consultation states: not_started, awaiting_discussion, awaiting_decision,
ready_for_review, agreed, rejected. Execution, consultation and per-round dispatch are
separate state domains; superseded belongs to task replacement, not this consultation
vocabulary. Merely listing not_started does not authorize work.

Preparing a discussion may move metadata from not_started through awaiting_discussion to
awaiting_decision. Preserve each accepted metadata change in an immutable ledger baseline
bound by a project governance_metadata_updated self-transition. These snapshots are not
approval. The first genuine agreement is a consultation event; subsequent consultation
states follow the tracked event chain. Do not fabricate user agreement or template events.

## Exact predecessor algorithm

For a first consultation event at position p for task T:

1. Read only hash-valid immutable artifacts/events/baselines/**/DEVELOPMENT_STATUS.json
   snapshots bound by events strictly before p, recording the event position and T's state.
   The live ledger, wrong-task snapshots and future or same-event witnesses cannot prove
   an earlier predecessor. Unreadable/malformed/hash-invalid artifacts remain independent
   validation failures; selecting another good witness must not hide them.
2. Find the highest earlier event position containing a witness for T. Use all witnesses
   for T at that one position. Exactly one distinct state determines the predecessor;
   conflicting states at that same position fail closed regardless of artifact ordering.
   Different states at older positions are legitimate temporal evolution, not ambiguity.
3. The event's previous_state must equal that predecessor. An older matching state cannot
   override the latest position. With no eligible witness, only awaiting_decision retains
   the documented default; not_started and awaiting_discussion require evidence.
4. Validate the allowed transition. In particular not_started may only reach its first
   agreed event; it is not a bypass to ready_for_review, rejected or execution approval.
5. After a consultation event is tracked, follow its event chain. Later metadata snapshots
   cannot reset agreed or justify repeated agreement. Judge every historical event using
   only evidence before that historical event, never a later current snapshot.

Existing sequence, JCS hashes, artifact integrity, final-ledger agreement and legal
transition checks remain mandatory. Do not weaken them to repair a temporal mismatch.

## Mandatory integrated acceptance matrix

Positive: no-witness awaiting_decision default; witnessed awaiting_discussion;
direct witnessed not_started to agreed; not_started then awaiting_decision at different
positions then agreed; multiple agreeing artifacts at the latest position; unrelated
later task witnesses; later snapshots not retroactively invalidating earlier events.

Negative: conflicting artifacts at the same latest position (both orderings and matching
older states); stale declaration; missing/wrong-task/future/same-event-only evidence;
tampered/malformed/unreadable witnesses, including older bad evidence followed by good
evidence; duplicate agreement; illegal transition; final-ledger mismatch; historical
sequence/chain/artifact tampering; later metadata attempting to reset a tracked state.

Use integrated synthetic event chains outside the repository, not helper-only tests.
Compare read-only inventories. Run a fresh-project initialization -> metadata evolution
-> first agreement -> approval -> current-round dispatch -> report -> independent
verification lifecycle, plus failed-round correction and undispatched-package replacement
projections, before business dispatch. Do not reuse this template's illustrative IDs or
any previous project's acceptance counts as proof.
