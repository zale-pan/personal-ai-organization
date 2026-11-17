"""Layered project consistency checker (planning / bootstrap / execution).

``planning``   — structural planning checks; an uninitialized draft project is
                 legal, but approval/verification claims are rejected.
``bootstrap``  — the narrowly authorized P0 governance bootstrap: a properly
                 witnessed P0-only configured project with an exact current
                 round package, dispatch binding, storage receipt and views.
``execution``  — the general project gate: formal initialization, agreed
                 consultation, current-round dispatch and complete evidence.

The checker is read-only.  Each layer fails closed and reports stable codes with
an error subtype rather than silently skipping a mandatory input.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Mapping

from . import common
from . import event_check
from . import scope_check
from . import v2_review
from .v2_package import PackageError, verify_package

MODES = ("planning", "bootstrap", "execution")
_matches_scope = common.matches_scope
FACT_SOURCES = {
    "goals": "PROJECT_GOALS.json",
    "status": "DEVELOPMENT_STATUS.json",
    "registry": "COMPONENT_REGISTRY.json",
    "policy": "COLLABORATION_POLICY.json",
}
PHASE_STATES = {"planned", "active", "completed", "blocked", "not_started"}
GOAL_STATES = {"planned", "in_progress", "completed", "verified", "blocked", "rejected"}


class Context:
    """Mutable accumulator shared by the layered checks."""

    def __init__(self, root: Path, mode: str = "planning") -> None:
        self.root = Path(root)
        self.mode = mode
        self.issues: list[common.Issue] = []
        self.coverage: dict[str, Any] = {}
        self.limitations: list[str] = []
        self.unable = False
        self.activation_ok = False
        self.activation_paths: dict[str, str] = {}
        self.activation_record_rel: str | None = None

    def add(self, code: str, path: str | None = None, details: str = "",
            subtype: str | None = None) -> None:
        self.issues.append(common.Issue(code, path, details, subtype))

    def extend(self, issues: list[common.Issue]) -> None:
        self.issues.extend(issues)

    def limit(self, message: str) -> None:
        if message not in self.limitations:
            self.limitations.append(message)

    def payload(self) -> dict[str, Any]:
        result = "error" if self.unable else ("fail" if self.issues else "pass")
        return {
            "tool": "project_check",
            "mode": self.mode,
            "result": result,
            "errors": [issue.as_dict() for issue in self.issues],
            "coverage": self.coverage,
            "limitations": self.limitations,
        }


def _load_required(ctx: Context) -> dict[str, Mapping[str, Any]] | None:
    loaded: dict[str, Mapping[str, Any]] = {}
    ok = True
    for key, rel in FACT_SOURCES.items():
        try:
            path = common.safe_join(ctx.root, rel, must_exist=True, must_be_file=True)
            value = common.read_json_strict(path)
        except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
            ctx.add("EVIDENCE_MISSING", rel, f"mandatory fact source is unreadable: {exc}", "fact_source")
            ctx.unable = True
            ok = False
            continue
        if not isinstance(value, Mapping):
            ctx.add("PLAN_REFERENCE", rel, "fact source must be a JSON object", "schema")
            ctx.unable = True
            ok = False
            continue
        loaded[key] = value
    return loaded if ok else None


# ---------------------------------------------------------------------------
# REQ-01 planning structure


def _graph_cycle(edges: Mapping[str, list[str]]) -> list[str] | None:
    state: dict[str, int] = {}
    stack: list[str] = []

    def visit(node: str) -> list[str] | None:
        marker = state.get(node, 0)
        if marker == 1:
            index = stack.index(node)
            return stack[index:] + [node]
        if marker == 2:
            return None
        state[node] = 1
        stack.append(node)
        for target in edges.get(node, []):
            if target in edges:
                found = visit(target)
                if found:
                    return found
        stack.pop()
        state[node] = 2
        return None

    for node in edges:
        found = visit(node)
        if found:
            return found
    return None


def _check_plan(ctx: Context, goals: Mapping[str, Any], status: Mapping[str, Any],
                registry: Mapping[str, Any], policy: Mapping[str, Any]) -> None:
    goal_map, ac_map, ac_owner = common.goals_index(goals)
    if not goal_map:
        ctx.add("PLAN_REFERENCE", "PROJECT_GOALS.json", "project defines no goals", "goals")
    ac_seen: dict[str, int] = {}
    for goal_id, goal in goal_map.items():
        state = goal.get("status")
        if state not in GOAL_STATES:
            ctx.add("PLAN_REFERENCE", "PROJECT_GOALS.json", f"unknown goal status {state!r} for {goal_id}",
                    "goal_status")
        verification = goal.get("verification")
        if isinstance(verification, Mapping) and verification.get("status") == "verified":
            if not verification.get("evidence"):
                ctx.add("EVIDENCE_MISSING", "PROJECT_GOALS.json",
                        f"goal {goal_id} claims verified without evidence", "goal_evidence")
        for ac in goal.get("acceptance_criteria", []) if isinstance(
                goal.get("acceptance_criteria"), list) else []:
            if not isinstance(ac, Mapping) or not isinstance(ac.get("id"), str):
                ctx.add("PLAN_REFERENCE", "PROJECT_GOALS.json", f"goal {goal_id} has an invalid AC",
                        "acceptance_criteria")
                continue
            ac_seen[ac["id"]] = ac_seen.get(ac["id"], 0) + 1
            if ac.get("status") == "verified" and not ac.get("evidence"):
                ctx.add("EVIDENCE_MISSING", "PROJECT_GOALS.json",
                        f"AC {ac['id']} claims verified without evidence", "ac_evidence")
    if any(count > 1 for count in ac_seen.values()):
        ctx.add("PLAN_REFERENCE", "PROJECT_GOALS.json",
                "duplicate acceptance criterion IDs: " + ", ".join(
                    ac_id for ac_id, count in ac_seen.items() if count > 1), "ac_duplicate")

    component_map: dict[str, Mapping[str, Any]] = {}
    for component in registry.get("components", []) if isinstance(
            registry.get("components"), list) else []:
        if not isinstance(component, Mapping) or not isinstance(component.get("component_id"), str):
            ctx.add("PLAN_REFERENCE", "COMPONENT_REGISTRY.json", "invalid component entry",
                    "component")
            continue
        component_id = component["component_id"]
        if component_id in component_map:
            ctx.add("PLAN_REFERENCE", "COMPONENT_REGISTRY.json",
                    f"duplicate component identity {component_id}", "component")
        component_map[component_id] = component
    component_edges: dict[str, list[str]] = {}
    for component_id, component in component_map.items():
        dependencies = component.get("dependencies", [])
        if not isinstance(dependencies, list):
            ctx.add("PLAN_REFERENCE", "COMPONENT_REGISTRY.json",
                    f"component {component_id} dependencies must be an array", "component")
            dependencies = []
        component_edges[component_id] = [str(item) for item in dependencies]
        for dependency in dependencies:
            if dependency not in component_map:
                ctx.add("PLAN_REFERENCE", "COMPONENT_REGISTRY.json",
                        f"component {component_id} depends on unknown {dependency}", "component_ref")
    cycle = _graph_cycle(component_edges)
    if cycle:
        ctx.add("DEPENDENCY_CYCLE", "COMPONENT_REGISTRY.json",
                "component dependency cycle: " + " -> ".join(cycle), "component")

    task_fields = {"id", "summary", "dependencies", "execution_status", "consultation_status"}
    task_state: dict[str, Mapping[str, Any]] = {}
    task_edges: dict[str, list[str]] = {}
    phase_ids: set[str] = set()
    for phase in status.get("phases", []) if isinstance(status.get("phases"), list) else []:
        if not isinstance(phase, Mapping) or not isinstance(phase.get("id"), str):
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json", "invalid phase entry", "phase")
            continue
        phase_id = phase["id"]
        if phase_id in phase_ids:
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json", f"duplicate phase {phase_id}", "phase")
        phase_ids.add(phase_id)
        state = phase.get("status")
        if state is not None and state not in PHASE_STATES:
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"unknown phase status {state!r} for {phase_id}", "phase_status")
        completed = phase.get("completed_details", [])
        pending = phase.get("pending_items", [])
        if not isinstance(completed, list) or not isinstance(pending, list):
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"phase {phase_id} item lists must be arrays", "phase")
            completed, pending = [], []
        progress = phase.get("progress")
        if isinstance(progress, Mapping):
            total = progress.get("total_items")
            done = progress.get("completed_items")
            if total != len(completed) + len(pending):
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                        f"phase {phase_id} progress.total_items disagrees with its item lists",
                        "phase_progress")
            if done != len(completed):
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                        f"phase {phase_id} progress.completed_items disagrees with completed details",
                        "phase_progress")
        for task in list(completed) + list(pending):
            if not isinstance(task, Mapping):
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json", "invalid task entry", "task")
                continue
            task_id = task.get("id") or task.get("task_id")
            if not common.valid_task_id(task_id):
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json", "invalid task ID", "task")
                continue
            if task_id in task_state:
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json", f"duplicate task ID {task_id}",
                        "task")
            task_state[str(task_id)] = task
    for task_id, task in task_state.items():
        dependencies = task.get("dependencies", [])
        if not isinstance(dependencies, list):
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"task {task_id} dependencies must be an array", "task")
            dependencies = []
        task_edges[task_id] = [str(item) for item in dependencies]
        for dependency in dependencies:
            if dependency not in task_state:
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                        f"task {task_id} depends on unknown {dependency}", "task_ref")
        execution = task.get("execution_status")
        consultation = task.get("consultation_status")
        dispatch = task.get("dispatch_status")
        if execution not in common.STATUS_VOCABULARY:
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"task {task_id} has an illegal execution_status {execution!r}", "status_vocabulary")
        if consultation is not None and consultation not in common.CONSULTATION_VOCABULARY:
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"task {task_id} has an illegal consultation_status {consultation!r}",
                    "status_vocabulary")
        if dispatch is not None and dispatch not in common.DISPATCH_VOCABULARY:
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"task {task_id} has an illegal dispatch_status {dispatch!r}", "status_vocabulary")
        goal_refs = task.get("goal_refs", [])
        acceptance_refs = task.get("acceptance_refs", [])
        if not isinstance(goal_refs, list) or not isinstance(acceptance_refs, list):
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"task {task_id} references must be arrays", "task_ref")
            goal_refs, acceptance_refs = [], []
        for goal_ref in goal_refs:
            if goal_ref not in goal_map:
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                        f"task {task_id} references unknown goal {goal_ref}", "goal_ref")
        for ac_ref in acceptance_refs:
            if ac_ref not in ac_map:
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                        f"task {task_id} references unknown acceptance criterion {ac_ref}", "ac_ref")
            elif ac_owner.get(ac_ref) not in goal_refs:
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                        f"task {task_id} references AC {ac_ref} without owning goal "
                        f"{ac_owner.get(ac_ref)}", "ac_ownership")
        for component_ref in task.get("component_refs", []) if isinstance(
                task.get("component_refs", []), list) else []:
            if component_ref not in component_map:
                ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                        f"task {task_id} references unknown component {component_ref}", "component_ref")
        owner = task.get("owner_role")
        if owner is not None and owner not in policy.get("roles", {}):
            ctx.add("ROLE_DENIED", "DEVELOPMENT_STATUS.json",
                    f"task {task_id} has an unbound owner_role {owner!r}", "owner_role")
        if execution in ("implementation_in_progress", "implementation_submitted",
                         "verification_failed", "verified"):
            if consultation != "agreed":
                ctx.add("ROLE_DENIED", "DEVELOPMENT_STATUS.json",
                        f"task {task_id} is {execution} without an agreed consultation",
                        "execution_without_agreement")
            if dispatch != "dispatched":
                ctx.add("DISPATCH_MISSING", "DEVELOPMENT_STATUS.json",
                        f"task {task_id} is {execution} without a dispatch", "execution_without_dispatch")
        if execution == "verified" and not task.get("evidence"):
            ctx.add("EVIDENCE_MISSING", "DEVELOPMENT_STATUS.json",
                    f"task {task_id} claims verified without evidence", "task_evidence")
    cycle = _graph_cycle(task_edges)
    if cycle:
        ctx.add("DEPENDENCY_CYCLE", "DEVELOPMENT_STATUS.json",
                "task dependency cycle: " + " -> ".join(cycle), "task")

    next_actions = status.get("next_actions", [])
    if not isinstance(next_actions, list):
        ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json", "next_actions must be an array",
                "next_action")
        next_actions = []
    orders: set[int] = set()
    for action in next_actions:
        if not isinstance(action, Mapping):
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json", "invalid next action", "next_action")
            continue
        task_id = action.get("task_id")
        if task_id not in task_state:
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"next action references unknown task {task_id}", "next_action")
            continue
        order = action.get("order")
        if isinstance(order, bool) or not isinstance(order, int) or order <= 0 or order in orders:
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    "next action order must be a unique positive integer", "next_action")
        orders.add(order if isinstance(order, int) else 0)
        if task_state[task_id].get("execution_status") == "verified":
            ctx.add("PLAN_REFERENCE", "DEVELOPMENT_STATUS.json",
                    f"next action points at already verified task {task_id}", "next_action")
    ctx.coverage.update({
        "goals": len(goal_map), "acceptance_criteria": len(ac_map),
        "components": len(component_map), "phases": len(phase_ids), "tasks": len(task_state),
        "next_actions": len(next_actions),
    })


# ---------------------------------------------------------------------------
# REQ-07 roles


def _check_roles(ctx: Context, policy: Mapping[str, Any]) -> None:
    if policy.get("implementation_authorized") is not True:
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                "implementation is not authorized by policy", "authorization")
    bindings = policy.get("role_bindings")
    if not isinstance(bindings, Mapping):
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json", "role_bindings is missing", "binding")
        return
    for role in ("task_steward", "implementation_agent"):
        binding = bindings.get(role)
        if not isinstance(binding, Mapping):
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json", f"role {role} is unbound", "binding")
            continue
        if binding.get("status") != "assigned":
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json", f"role {role} is not assigned",
                    "binding")
        if not isinstance(binding.get("runtime"), str) or not binding.get("runtime"):
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    f"role {role} lacks a non-null runtime binding", "runtime")
    discussion = bindings.get("discussion_agent")
    if discussion is not None:
        if not isinstance(discussion, Mapping):
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json", "invalid discussion binding", "binding")
        elif discussion.get("status") not in ("absent", "assigned"):
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "discussion binding has an unknown status", "binding")
    roles = policy.get("roles", {})
    if isinstance(roles, Mapping):
        discussion_roles = roles.get("discussion_agent")
        if isinstance(discussion_roles, Mapping) and discussion_roles.get("can_approve"):
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "the discussion role cannot approve implementation", "discussion_approval")
    if policy.get("verification_owner") not in (None, "task_steward"):
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                "verification must remain owned by the Task Steward", "verification_owner")
    steward = bindings.get("task_steward") if isinstance(bindings.get("task_steward"), Mapping) else {}
    implementer = bindings.get("implementation_agent") if isinstance(
        bindings.get("implementation_agent"), Mapping) else {}
    if steward.get("runtime") and steward.get("runtime") == implementer.get("runtime"):
        if not steward.get("session_id") or steward.get("session_id") == implementer.get("session_id"):
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "the same Agent configuration serves two roles without distinct role sessions",
                    "shared_session")
    ctx.coverage["role_bindings"] = sorted(bindings)


# ---------------------------------------------------------------------------
# ACT-F1: mode/policy-state matrix and activation evidence


def _safe_repo_json(ctx: Context, rel: str, code: str, subtype: str) -> tuple[Path, Mapping[str, Any]] | None:
    try:
        common.validate_relpath(rel)
        path = common.safe_join(ctx.root, rel, must_exist=True, must_be_file=True)
        doc = common.read_json_strict(path)
    except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
        ctx.add(code, rel, f"unreadable or malformed governance record: {exc}", subtype)
        return None
    if not isinstance(doc, Mapping):
        ctx.add(code, rel, "governance record must be an object", subtype)
        return None
    return path, doc


def _bound_by_event(ctx: Context, rel: str, digest: str, events: list[Mapping[str, Any]],
                    *, before_sequence: int | None = None) -> Mapping[str, Any] | None:
    for event in events:
        if before_sequence is not None and event.get("sequence", 0) >= before_sequence:
            continue
        hashes = event.get("artifact_hashes")
        if isinstance(hashes, Mapping) and hashes.get(rel) == digest:
            return event
    ctx.add("ROLE_DENIED", rel, "activation evidence is not bound by accepted history",
            "activation_binding")
    return None


def _accepted_publication_set(ctx: Context, events: list[Mapping[str, Any]],
                              record: Mapping[str, Any], acceptance_rel: str,
                              acceptance_sha: str,
                              activation_event: Mapping[str, Any] | None) -> dict[str, str] | None:
    """Derive the exact published source set from the accepted submission inventory."""
    task_id = record.get("accepted_task_id")
    round_id = record.get("accepted_round_id")
    activation_sequence = activation_event.get("sequence", 0) if activation_event else 0
    verification_event = None
    for event in events:
        if event.get("event_type") != "task_verified" or \
                event.get("task_id") != task_id or event.get("round_id") != round_id:
            continue
        if event.get("sequence", 0) >= activation_sequence:
            continue
        if (event.get("artifact_hashes") or {}).get(acceptance_rel) == acceptance_sha:
            verification_event = event
            break
    if verification_event is None:
        ctx.add("ROLE_DENIED", acceptance_rel,
                "activation acceptance is not the exact task_verified event",
                "activation_verification")
        return None
    verification = common.read_json_strict(ctx.root / Path(*acceptance_rel.split("/")))
    if verification.get("result") not in ("pass", "passed") or \
            verification.get("document_type") not in ("verification_v2", None):
        ctx.add("ROLE_DENIED", acceptance_rel,
                "activation acceptance is not an implementation verification",
                "activation_verification")
        return None
    submission_id = verification.get("submission_event_id")
    capture_sha = verification.get("submission_capture_sha256")
    inventory_sha = verification.get("submitted_inventory_sha256")
    if not isinstance(submission_id, str) or not common.valid_sha256(capture_sha) \
            or not common.valid_sha256(inventory_sha):
        ctx.add("ROLE_DENIED", acceptance_rel,
                "accepted verification lacks its submission capture/inventory hashes",
                "activation_verification")
        return None
    submission_event = next((event for event in events
                             if event.get("event_id") == submission_id), None)
    if submission_event is None or submission_event.get("event_type") != "implementation_submitted" \
            or submission_event.get("task_id") != task_id \
            or submission_event.get("round_id") != round_id:
        ctx.add("ROLE_DENIED", acceptance_rel,
                "accepted submission event is missing or belongs to another task/round",
                "activation_verification")
        return None
    capture_rel = None
    for rel, digest in (submission_event.get("artifact_hashes") or {}).items():
        if isinstance(rel, str) and digest == capture_sha and rel.endswith(".json"):
            capture_rel = rel
            break
    if capture_rel is None:
        ctx.add("ROLE_DENIED", acceptance_rel,
                "accepted submission capture is not bound by its event",
                "activation_verification")
        return None
    capture = common.read_json_strict(ctx.root / Path(*capture_rel.split("/")))
    inventory_rel = capture.get("full_inventory_path")
    if not isinstance(inventory_rel, str) or \
            capture.get("full_inventory_sha256") != inventory_sha:
        ctx.add("ROLE_DENIED", capture_rel,
                "accepted submission capture lacks the accepted inventory",
                "activation_verification")
        return None
    try:
        common.validate_relpath(inventory_rel)
        inventory_path = common.safe_join(ctx.root, inventory_rel, must_exist=True,
                                          must_be_file=True)
    except common.GovernanceError:
        ctx.add("ROLE_DENIED", inventory_rel, "accepted submission inventory is missing",
                "activation_verification")
        return None
    if common.sha256_file(inventory_path) != inventory_sha:
        ctx.add("ROLE_DENIED", inventory_rel,
                "accepted submission inventory hash disagrees", "activation_verification")
        return None
    inventory = common.read_json_strict(inventory_path)
    if inventory.get("task_id") not in (None, task_id) or \
            inventory.get("round_id") not in (None, round_id):
        ctx.add("ROLE_DENIED", inventory_rel,
                "accepted inventory identity disagrees", "activation_verification")
        return None
    expected: dict[str, str] = {}
    for entry in inventory.get("entries", []) if isinstance(inventory.get("entries"), list) else []:
        if not isinstance(entry, Mapping) or not isinstance(entry.get("path"), str):
            continue
        if entry["path"].startswith(("governance/", "tests/governance/")) and \
                common.valid_sha256(entry.get("sha256")):
            expected[entry["path"]] = entry["sha256"]
    if not expected:
        ctx.add("ROLE_DENIED", inventory_rel,
                "accepted inventory has no governance source set", "activation_verification")
        return None
    return expected


def _check_activation(ctx: Context, policy: Mapping[str, Any]) -> bool:
    """Validate an immutable activation record and post-activation reconciliation."""
    before = len(ctx.issues)
    activation = policy.get("activation")
    record_rel = activation.get("record_path") if isinstance(activation, Mapping) else None
    if not isinstance(record_rel, str):
        candidates = sorted((ctx.root / "artifacts" / "activation").glob(
            "*/activation-record.json"))
        if len(candidates) == 1:
            record_rel = candidates[0].relative_to(ctx.root).as_posix()
        elif not candidates:
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "active policy has no activation record", "activation_record")
            return False
        else:
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "active policy has ambiguous activation records", "activation_record")
            return False
    loaded = _safe_repo_json(ctx, record_rel, "ROLE_DENIED", "activation_record")
    if loaded is None:
        return False
    record_path, record = loaded
    record_sha = common.sha256_file(record_path)
    ctx.activation_paths[record_rel] = record_sha
    ctx.activation_record_rel = record_rel
    if record.get("document_type") != "governance_activation_record" or \
            record.get("schema_version") != "1.0.0":
        ctx.add("ROLE_DENIED", record_rel, "activation record schema is invalid",
                "activation_record")
    if record.get("result") not in ("active", "approved"):
        ctx.add("ROLE_DENIED", record_rel, "activation record is not approved",
                "activation_record")
    events, _, _ = event_check.load_events(ctx.root)
    activation_event = None
    event_id = record.get("activation_event_id")
    for event in events:
        if event.get("event_id") == event_id:
            activation_event = event
            break
    if activation_event is None:
        ctx.add("ROLE_DENIED", record_rel, "activation event is missing", "activation_event")
    else:
        hashes = activation_event.get("artifact_hashes") or {}
        if hashes.get(record_rel) != record_sha:
            ctx.add("ROLE_DENIED", record_rel,
                    "activation event does not bind this record", "activation_event")
        if activation_event.get("event_type") != "governance_metadata_updated":
            ctx.add("ROLE_DENIED", record_rel,
                    "activation must be a project metadata self-transition", "activation_event")
        activated_at = record.get("activated_at")
        if not common.valid_timestamp(activated_at) or \
                activated_at > str(activation_event.get("occurred_at")):
            ctx.add("ROLE_DENIED", record_rel,
                    "activation record time is invalid or after its event", "activation_event")
    acceptance_rel = record.get("governance_verification_path")
    acceptance_sha = record.get("governance_verification_sha256")
    expected_publication: dict[str, str] | None = None
    if not isinstance(acceptance_rel, str) or not common.valid_sha256(acceptance_sha):
        ctx.add("ROLE_DENIED", record_rel, "activation record lacks acceptance evidence",
                "activation_verification")
    else:
        loaded_acceptance = _safe_repo_json(ctx, acceptance_rel, "ROLE_DENIED",
                                            "activation_verification")
        if loaded_acceptance is not None:
            path, doc = loaded_acceptance
            if common.sha256_file(path) != acceptance_sha:
                ctx.add("ROLE_DENIED", acceptance_rel,
                        "activation acceptance hash disagrees", "activation_verification")
            if doc.get("result") not in ("verified", "pass", "passed"):
                ctx.add("ROLE_DENIED", acceptance_rel,
                        "activation acceptance is not verified", "activation_verification")
            if record.get("accepted_task_id") not in (None, doc.get("task_id")) or \
                    record.get("accepted_round_id") not in (None, doc.get("round_id")):
                ctx.add("ROLE_DENIED", acceptance_rel,
                        "activation acceptance identity disagrees", "activation_verification")
            _bound_by_event(ctx, acceptance_rel, acceptance_sha, events,
                            before_sequence=activation_event.get("sequence")
                            if activation_event else None)
            expected_publication = _accepted_publication_set(
                ctx, events, record, acceptance_rel, acceptance_sha, activation_event)
    publication_rel = record.get("publication_receipt_path")
    publication_sha = record.get("publication_receipt_sha256")
    if not isinstance(publication_rel, str) or not common.valid_sha256(publication_sha):
        ctx.add("ROLE_DENIED", record_rel, "activation record lacks publication evidence",
                "activation_publication")
    else:
        loaded_publication = _safe_repo_json(ctx, publication_rel, "ROLE_DENIED",
                                             "activation_publication")
        if loaded_publication is not None:
            path, doc = loaded_publication
            if common.sha256_file(path) != publication_sha:
                ctx.add("ROLE_DENIED", publication_rel,
                        "activation publication hash disagrees", "activation_publication")
            if doc.get("status") != "published":
                ctx.add("ROLE_DENIED", publication_rel,
                        "activation publication is not published", "activation_publication")
            files = doc.get("files")
            if not isinstance(files, list) or not files:
                ctx.add("ROLE_DENIED", publication_rel,
                        "activation publication lacks a file inventory", "activation_publication")
            elif expected_publication is None:
                ctx.add("ROLE_DENIED", publication_rel,
                        "publication cannot be compared without the accepted source set",
                        "activation_publication")
            else:
                published: dict[str, str] = {}
                for item in files:
                    if not isinstance(item, Mapping) or not isinstance(item.get("path"), str) \
                            or not common.valid_sha256(item.get("sha256")):
                        ctx.add("ROLE_DENIED", publication_rel,
                                "activation publication entry is invalid", "activation_publication")
                        continue
                    if item["path"] in published:
                        ctx.add("ROLE_DENIED", item["path"],
                                "activation publication contains a duplicate source",
                                "activation_publication")
                        continue
                    published[item["path"]] = item["sha256"]
                missing = sorted(set(expected_publication) - set(published))
                extra = sorted(set(published) - set(expected_publication))
                if missing:
                    ctx.add("ROLE_DENIED", publication_rel,
                            "publication omits accepted sources: " + ", ".join(missing[:5]),
                            "activation_publication")
                if extra:
                    ctx.add("ROLE_DENIED", publication_rel,
                            "publication includes sources outside the accepted set: "
                            + ", ".join(extra[:5]), "activation_publication")
                for rel, expected_sha in expected_publication.items():
                    if published.get(rel) != expected_sha:
                        ctx.add("ROLE_DENIED", rel,
                                "publication hash differs from the accepted source inventory",
                                "activation_publication")
                        continue
                    try:
                        current = common.safe_join(ctx.root, rel, must_exist=True,
                                                   must_be_file=True)
                    except common.GovernanceError:
                        ctx.add("ROLE_DENIED", rel, "published source is missing",
                                "activation_publication")
                        continue
                    if common.sha256_file(current) != expected_sha:
                        ctx.add("ROLE_DENIED", rel,
                                "current source differs from the accepted verified source",
                                "activation_publication")
            ctx.activation_paths[publication_rel] = publication_sha
            _bound_by_event(ctx, publication_rel, publication_sha, events,
                            before_sequence=activation_event.get("sequence") + 1
                            if activation_event else None)
    review_rel = record.get("activation_review_path")
    review_sha = record.get("activation_review_sha256")
    if not isinstance(review_rel, str) or not common.valid_sha256(review_sha):
        ctx.add("ROLE_DENIED", record_rel, "activation record lacks review evidence",
                "activation_review")
    else:
        loaded_review = _safe_repo_json(ctx, review_rel, "ROLE_DENIED", "activation_review")
        if loaded_review is not None:
            path, doc = loaded_review
            if common.sha256_file(path) != review_sha:
                ctx.add("ROLE_DENIED", review_rel, "activation review hash disagrees",
                        "activation_review")
            if doc.get("result") not in ("pass", "verified", "approved"):
                ctx.add("ROLE_DENIED", review_rel, "activation review is not passing",
                        "activation_review")
        ctx.activation_paths[review_rel] = review_sha
    preflight_rel = record.get("preflight_evidence_path")
    preflight_sha = record.get("preflight_evidence_sha256")
    if not isinstance(preflight_rel, str) or not common.valid_sha256(preflight_sha):
        ctx.add("ROLE_DENIED", record_rel, "activation record lacks preflight evidence",
                "activation_preflight")
    else:
        loaded_preflight = _safe_repo_json(ctx, preflight_rel, "ROLE_DENIED",
                                           "activation_preflight")
        if loaded_preflight is not None:
            path, doc = loaded_preflight
            if common.sha256_file(path) != preflight_sha:
                ctx.add("ROLE_DENIED", preflight_rel, "activation preflight hash disagrees",
                        "activation_preflight")
            if doc.get("result") != "pass":
                ctx.add("ROLE_DENIED", preflight_rel, "activation preflight is not passing",
                        "activation_preflight")
        ctx.activation_paths[preflight_rel] = preflight_sha
    reconciliation = False
    activation_sequence = activation_event.get("sequence", 0) if activation_event else 0
    for event in events:
        if event.get("sequence", 0) <= activation_sequence or \
                event.get("event_type") != "governance_metadata_updated":
            continue
        for rel, digest in (event.get("artifact_hashes") or {}).items():
            if not isinstance(rel, str) or not isinstance(digest, str) or not rel.endswith(".json"):
                continue
            try:
                doc = common.read_json_strict(ctx.root / Path(*rel.split("/")))
            except (OSError, UnicodeDecodeError, ValueError):
                continue
            if not isinstance(doc, Mapping) or \
                    doc.get("document_type") != "activation_reconciliation" or \
                    doc.get("result") != "pass":
                continue
            if doc.get("activation_record_path") != record_rel or \
                    doc.get("activation_record_sha256") != record_sha or \
                    doc.get("activation_id") != record.get("activation_id") or \
                    doc.get("activation_event_id") != event_id:
                ctx.add("ROLE_DENIED", rel,
                        "reconciliation identifiers do not match the activation record/event",
                        "activation_reconciliation")
                continue
            recorded_at = doc.get("recorded_at")
            if not common.valid_timestamp(recorded_at) or activation_event is None or \
                    not common.valid_timestamp(activation_event.get("occurred_at")) or \
                    not common.valid_timestamp(event.get("occurred_at")) or \
                    recorded_at < activation_event["occurred_at"] or \
                    recorded_at > event["occurred_at"]:
                ctx.add("ROLE_DENIED", rel,
                        "reconciliation time is outside its activation-transition window",
                        "activation_reconciliation")
                continue
            reconciliation = True
            ctx.activation_paths[rel] = digest
            break
        if reconciliation:
            break
    if not reconciliation:
        ctx.add("ROLE_DENIED", record_rel,
                "active policy lacks post-activation reconciliation evidence",
                "activation_reconciliation")
    if len(ctx.issues) == before:
        ctx.activation_ok = True
        ctx.coverage["activation"] = {"record": record_rel, "sha256": record_sha,
                                      "event_id": event_id}
    return len(ctx.issues) == before


def _check_policy_state(ctx: Context, policy: Mapping[str, Any], mode: str) -> None:
    status = policy.get("policy_status")
    if status not in ("configured", "active"):
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                f"unsupported policy_status {status!r}", "policy_status")
        return
    if mode == "bootstrap":
        if status != "configured":
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "bootstrap mode requires the configured bootstrap policy", "policy_status")
        return
    if mode == "execution":
        if status != "active":
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "execution mode requires an active policy with activation evidence",
                    "configured_execution")
        else:
            _check_activation(ctx, policy)
        return
    # planning accepts either known state; execution claims are checked elsewhere.
    if status == "active":
        _check_activation(ctx, policy)


# ---------------------------------------------------------------------------
# REQ-03 / REQ-06 route, package and dispatch identity


def _load_task_manifest(ctx: Context, rel: str) -> Mapping[str, Any] | None:
    try:
        path = common.safe_join(ctx.root, rel, must_exist=True, must_be_file=True)
        doc = common.read_json_strict(path)
    except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
        ctx.add("ROUND_IDENTITY", rel, f"task manifest is unreadable: {exc}", "task_manifest")
        return None
    if not isinstance(doc, Mapping):
        ctx.add("ROUND_IDENTITY", rel, "task manifest must be an object", "task_manifest")
        return None
    return doc


def _check_route(ctx: Context, status: Mapping[str, Any], tasks: Mapping[str, Mapping[str, Any]],
                 policy: Mapping[str, Any]) -> None:
    route_rel = "tasks/CURRENT_TASK.md"
    try:
        route_text = common.safe_join(ctx.root, route_rel, must_exist=True,
                                      must_be_file=True).read_text(encoding="utf-8")
        front = common.front_matter(route_text)
    except (common.GovernanceError, OSError, UnicodeDecodeError) as exc:
        ctx.add("ROUND_IDENTITY", route_rel, f"current route is unreadable: {exc}", "route")
        return
    task_id = front.get("task_id")
    round_id = front.get("round_id")
    if not common.valid_task_id(task_id):
        ctx.add("ROUND_IDENTITY", route_rel, "route has an invalid task_id", "route_task")
        return
    if not common.valid_round_id(round_id):
        ctx.add("ROUND_IDENTITY", route_rel, "route has an invalid round_id", "route_round")
        return
    task = tasks.get(task_id)
    if task is None:
        ctx.add("PLAN_REFERENCE", route_rel, f"route task {task_id} is not in the ledger", "route_task")
        return
    expected_manifest = f"tasks/active/{task_id}.task.json"
    expected_report = f"task_interactions/{task_id}/{round_id}/completion-report.yaml"
    expected_instruction = f"task_interactions/{task_id}/{round_id}/instruction.md"
    if front.get("instruction") != expected_instruction:
        ctx.add("ROUND_IDENTITY", route_rel, "route instruction path disagrees with task/round",
                "route_instruction")
    if front.get("round_manifest") != f"task_interactions/{task_id}/{round_id}/package/round-manifest.json":
        ctx.add("ROUND_IDENTITY", route_rel, "route round_manifest path disagrees with task/round",
                "route_manifest")
    if front.get("task_manifest") != expected_manifest:
        ctx.add("ROUND_IDENTITY", route_rel, "route task_manifest path disagrees with task ID",
                "route_manifest")
    if task.get("task_manifest") not in (None, expected_manifest):
        ctx.add("ROUND_IDENTITY", route_rel, "live task manifest disagrees with the ledger",
                "route_manifest")
    if task.get("round_id") not in (None, round_id):
        ctx.add("ROUND_IDENTITY", route_rel, "route round disagrees with the ledger", "route_round")
    if task.get("execution_status") not in ("verified", "verification_failed") and \
            task.get("execution_status") not in (None, front.get("execution_status")):
        ctx.add("ROUND_IDENTITY", route_rel, "route execution status disagrees with the ledger",
                "route_status")
    if task.get("consultation_ref") not in (None, front.get("consultation_ref")):
        ctx.add("ROUND_IDENTITY", route_rel, "route consultation reference disagrees with the ledger",
                "route_consultation")
    if front.get("task_doc") != task.get("task_doc") and task.get("task_doc"):
        ctx.add("ROUND_IDENTITY", route_rel, "route task document disagrees with the ledger",
                "route_task_doc")

    route_status = front.get("execution_status")
    terminal = task.get("execution_status") in ("verified", "verification_failed")
    if ctx.mode == "planning":
        if route_status in ("approved", "implementation_in_progress", "implementation_submitted",
                            "verification_failed", "verified"):
            ctx.add("PLAN_REFERENCE", route_rel,
                    "planning mode cannot carry an approved or verified route", "planning_claim")
        return
    if not terminal and route_status != "approved":
        ctx.add("ROLE_DENIED", route_rel,
                "the current route is not approved for implementation", "route_not_approved")
    consultation_rel = front.get("consultation_ref")
    if not consultation_rel:
        ctx.add("ROLE_DENIED", route_rel, "route lacks a consultation reference", "route_consultation")
    else:
        try:
            consultation = common.safe_join(ctx.root, consultation_rel, must_exist=True,
                                            must_be_file=True).read_text(encoding="utf-8")
        except (common.GovernanceError, OSError, UnicodeDecodeError) as exc:
            ctx.add("EVIDENCE_MISSING", consultation_rel,
                    f"consultation record is unreadable: {exc}", "consultation")
        else:
            if not common.has_agreed_consultation(consultation):
                ctx.add("ROLE_DENIED", consultation_rel,
                        "consultation has no genuine agreed decision", "consultation_not_agreed")
    task_manifest = _load_task_manifest(ctx, expected_manifest)
    if task_manifest is None:
        return
    for field, expected in (("task_id", task_id), ("round_id", round_id),
                            ("round_manifest_path", front.get("round_manifest")),
                            ("completion_report_path", expected_report)):
        if task_manifest.get(field) != expected:
            ctx.add("ROUND_IDENTITY", expected_manifest,
                    f"task manifest {field} disagrees with the exact current round", "task_manifest")
    allowed = task_manifest.get("allowed_write_paths")
    if not isinstance(allowed, list) or not allowed:
        ctx.add("SCOPE_DENIED", expected_manifest, "task manifest has no allowed_write_paths",
                "task_manifest")
    else:
        for rel in allowed:
            try:
                common.validate_relpath(rel)
            except common.PathSafetyError as exc:
                ctx.add("PATH_UNSAFE", expected_manifest, f"authorized path is unsafe: {exc}",
                        "allowed_path")
            if common.contains_glob(rel):
                ctx.add("SCOPE_DENIED", expected_manifest,
                        f"wildcard authorization is forbidden: {rel}", "allowed_path")
            if rel.startswith("task_interactions/") and "/package/" in rel:
                ctx.add("SCOPE_DENIED", expected_manifest,
                        f"package path cannot be authorized for writing: {rel}", "package_write")
        if expected_report not in allowed:
            ctx.add("SCOPE_DENIED", expected_manifest,
                    "completion report is not exactly authorized", "report_path")
        ledger_allowed = task.get("allowed_write_paths")
        if isinstance(ledger_allowed, list) and ledger_allowed != allowed:
            ctx.add("SCOPE_DENIED", expected_manifest,
                    "live ledger allowed_write_paths disagree with the task manifest", "scope_drift")
    report_path = ctx.root / Path(*expected_report.split("/"))
    if report_path.is_file():
        header = common.parse_report_header(report_path.read_bytes())
        if header is None:
            ctx.add("EVIDENCE_MISSING", expected_report,
                    "completion report is not valid UTF-8 YAML", "report_encoding")
        else:
            if header.get("task_id") != task_id:
                ctx.add("ROUND_IDENTITY", expected_report,
                        "completion report task_id disagrees", "report_identity")
            if header.get("round_id") != round_id:
                ctx.add("ROUND_IDENTITY", expected_report,
                        "completion report round_id disagrees", "report_identity")
            if header.get("round_manifest_path") != front.get("round_manifest"):
                ctx.add("ROUND_IDENTITY", expected_report,
                        "completion report manifest path disagrees", "report_identity")
            if task_manifest.get("round_manifest_path") == front.get("round_manifest"):
                report_manifest_rel = front.get("round_manifest")
                if isinstance(report_manifest_rel, str):
                    report_manifest = ctx.root / Path(*report_manifest_rel.split("/"))
                    if report_manifest.is_file():
                        actual_manifest = common.sha256_file(report_manifest)
                        if header.get("round_manifest_sha256") != actual_manifest:
                            ctx.add("EVIDENCE_MISSING", expected_report,
                                    "completion report manifest hash disagrees", "report_hash")
            if header.get("implementation_status") != "submitted":
                ctx.add("EVIDENCE_MISSING", expected_report,
                        f"completion report claims {header.get('implementation_status')!r}; only "
                        "'submitted' is a claim, and verified needs independent evidence",
                        "report_claim")
    if ctx.mode == "bootstrap":
        exception = policy.get("bootstrap_exception")
        allowed_task = exception.get("allowed_task") if isinstance(exception, Mapping) else None
        if allowed_task != task_id:
            ctx.add("ROLE_DENIED", route_rel,
                    "bootstrap accepts only the separately authorized P0 governance task",
                    "bootstrap_task")
        for other_id, other in tasks.items():
            if other_id == task_id:
                continue
            if other.get("execution_status") == "verified":
                continue
            if other.get("execution_status") not in (None, "draft", "ready_for_review") or \
                    other.get("dispatch_status") == "dispatched":
                ctx.add("ROLE_DENIED", "DEVELOPMENT_STATUS.json",
                        f"bootstrap cannot dispatch business task {other_id}", "bootstrap_business")
    manifest_rel = front.get("round_manifest")
    if not isinstance(manifest_rel, str):
        return
    try:
        info = verify_package(ctx.root, manifest_rel, check_route=not terminal,
                              require_dispatch=True)
    except (PackageError, OSError, UnicodeDecodeError, ValueError) as exc:
        ctx.add("PROJECT_ROUND_PACKAGE_INVALID", manifest_rel,
                f"frozen round package failed verification: {exc}", "package")
    else:
        ctx.coverage["round_package"] = info
        frozen_rel = f"task_interactions/{task_id}/{round_id}/package/inputs/{expected_manifest}"
        frozen = _load_task_manifest(ctx, frozen_rel) if ctx.root.joinpath(
            Path(*frozen_rel.split("/"))).is_file() else None
        if frozen is not None:
            for field in ("task_id", "round_id", "round_manifest_path", "completion_report_path"):
                if frozen.get(field) != task_manifest.get(field):
                    ctx.add("ROUND_IDENTITY", expected_manifest,
                            f"live task manifest {field} drifts from the frozen package copy",
                            "frozen_identity")
            if frozen.get("allowed_write_paths") != task_manifest.get("allowed_write_paths"):
                ctx.add("SCOPE_DENIED", expected_manifest,
                        "live allowed_write_paths drift from the frozen package copy",
                        "frozen_scope")
    storage_rel = task_manifest.get("storage_receipt")
    if isinstance(storage_rel, str):
        _, receipt_issues, storage_coverage = common.validate_storage_receipt(
            ctx.root, storage_rel, expected_task=task_id, expected_round=round_id,
            completion_report_rel=expected_report)
        ctx.extend(receipt_issues)
        ctx.coverage["storage"] = storage_coverage
    elif ctx.mode in ("bootstrap", "execution"):
        ctx.add("STORAGE_INCOMPLETE", expected_manifest,
                "task manifest does not bind a storage receipt", "storage_receipt")
    release_rel = task_manifest.get("release_receipt")
    if isinstance(release_rel, str):
        try:
            release = common.read_json_strict(
                common.safe_join(ctx.root, release_rel, must_exist=True, must_be_file=True))
        except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
            ctx.add("DISPATCH_MISSING", release_rel, f"release receipt is unreadable: {exc}",
                    "release_receipt")
        else:
            if not isinstance(release, Mapping) or release.get("task_id") != task_id or \
                    release.get("round_id") != round_id:
                ctx.add("ROUND_IDENTITY", release_rel,
                        "release receipt identity disagrees with the current round", "release")
            elif release.get("round_manifest_path") != manifest_rel:
                ctx.add("ROUND_IDENTITY", release_rel,
                        "release receipt points at a different manifest", "release")
    elif ctx.mode in ("bootstrap", "execution"):
        ctx.add("DISPATCH_MISSING", expected_manifest,
                "task manifest does not bind a release receipt", "release_receipt")


def _check_round_manifests(ctx: Context, status: Any, front: Mapping[str, str]) -> list[dict[str, Any]]:
    """Compatibility helper: verify every round manifest named by the route/status."""
    manifests: list[str] = []
    candidate = front.get("round_manifest") if isinstance(front, Mapping) else None
    if isinstance(candidate, str) and candidate:
        manifests.append(candidate)
    if isinstance(status, Mapping):
        for value in status.values():
            if isinstance(value, Mapping):
                rel = value.get("round_manifest_path")
                if isinstance(rel, str) and rel not in manifests:
                    manifests.append(rel)
    rounds: list[dict[str, Any]] = []
    for rel in manifests:
        try:
            info = verify_package(ctx.root, rel)
        except (PackageError, OSError, UnicodeDecodeError, ValueError) as exc:
            ctx.add("PROJECT_ROUND_PACKAGE_INVALID", rel,
                    f"round package failed verification: {exc}", "package")
            continue
        rounds.append({"path": rel, "v2": True, **info})
    return rounds


# ---------------------------------------------------------------------------
# REQ-02 / REQ-09 scope and storage


def _baseline_policy(ctx: Context, task: Mapping[str, Any]) -> Mapping[str, Any] | None:
    baseline_rel = task.get("baseline_inventory")
    receipt_rel = task.get("storage_receipt")
    if not isinstance(baseline_rel, str) or not isinstance(receipt_rel, str):
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                "activation policy has no witnessed prior baseline", "activation_policy")
        return None
    try:
        inventory = common.read_json_strict(ctx.root / Path(*baseline_rel.split("/")))
        receipt = common.read_json_strict(ctx.root / Path(*receipt_rel.split("/")))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        ctx.add("ROLE_DENIED", baseline_rel, f"activation baseline is unreadable: {exc}",
                "activation_policy")
        return None
    entry = next((item for item in inventory.get("entries", [])
                  if isinstance(item, Mapping) and
                  item.get("path") == "COLLABORATION_POLICY.json"), None)
    primary = receipt.get("primary_object_root")
    if entry is None or not isinstance(primary, str) or \
            not common.valid_sha256(entry.get("sha256")):
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                "activation baseline lacks the witnessed policy object", "activation_policy")
        return None
    primary_root = Path(primary)
    if not primary_root.is_absolute():
        primary_root = ctx.root / primary_root
    candidate = primary_root / entry["sha256"]
    if not candidate.is_file():
        candidate = primary_root / "objects" / entry["sha256"]
    try:
        raw = candidate.read_bytes()
        if common.sha256_bytes(raw) != entry["sha256"]:
            raise ValueError("policy object hash mismatch")
        return json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                f"activation baseline policy is unavailable: {exc}", "activation_policy")
        return None


def _policy_delta_ok(ctx: Context, task: Mapping[str, Any],
                     record_rel: str | None) -> bool:
    baseline = _baseline_policy(ctx, task)
    if baseline is None:
        return False
    try:
        current = common.read_json_strict(ctx.root / "COLLABORATION_POLICY.json")
    except (OSError, UnicodeDecodeError, ValueError):
        return False
    expected = dict(baseline)
    expected["policy_status"] = "active"
    expected["activation"] = {"record_path": record_rel}
    if "bootstrap_exception" in expected:
        if current.get("bootstrap_exception") not in (expected["bootstrap_exception"], None):
            ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                    "activation changed the bootstrap exception beyond closure",
                    "activation_policy")
            return False
        expected.pop("bootstrap_exception", None)
    current_copy = dict(current)
    current_copy.pop("bootstrap_exception", None)
    if current_copy != expected:
        ctx.add("ROLE_DENIED", "COLLABORATION_POLICY.json",
                "policy differs from the witnessed prior policy beyond activation state/reference",
                "activation_policy")
        return False
    return True


def _check_scope(ctx: Context, task_id: str, task: Mapping[str, Any]) -> None:
    task_manifest_rel = f"tasks/active/{task_id}.task.json"
    try:
        task_manifest = common.read_json_strict(ctx.root / Path(*task_manifest_rel.split("/")))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        ctx.add("SCOPE_DENIED", task_manifest_rel, f"task manifest is unreadable: {exc}",
                "task_manifest")
        return
    if not isinstance(task_manifest, Mapping):
        return
    baseline_rel = task_manifest.get("baseline_inventory")
    if not isinstance(baseline_rel, str):
        if ctx.mode in ("bootstrap", "execution"):
            ctx.add("BASELINE_MISSING", task_manifest_rel,
                    "task manifest does not declare a baseline inventory", "baseline")
        return
    result = scope_check.analyze(ctx.root, baseline_rel, task_manifest_rel)
    issues = result.issues
    if ctx.activation_ok:
        filtered = []
        policy_ok = False
        for issue in issues:
            if issue.code == "SCOPE_DENIED" and isinstance(issue.path, str):
                expected = ctx.activation_paths.get(issue.path)
                if expected is not None:
                    try:
                        current = common.safe_join(ctx.root, issue.path, must_exist=True,
                                                   must_be_file=True)
                    except common.GovernanceError:
                        current = None
                    if current is not None and common.sha256_file(current) == expected:
                        continue
                if issue.path == "COLLABORATION_POLICY.json":
                    if not policy_ok and ctx.activation_record_rel:
                        policy_ok = _policy_delta_ok(ctx, task_manifest,
                                                     ctx.activation_record_rel)
                    if policy_ok:
                        continue
            filtered.append(issue)
        issues = filtered
    ctx.extend(issues)
    ctx.coverage["scope"] = result.coverage
    if result.unable:
        ctx.unable = True
    for limitation in result.limitations:
        ctx.limit(limitation)


# ---------------------------------------------------------------------------
# REQ-04 views and REQ-08 evidence


def _check_views(ctx: Context) -> None:
    config_rel = "review-views.json"
    if not (ctx.root / config_rel).is_file():
        if ctx.mode == "planning":
            ctx.limit("planning mode: no review-view mapping configured yet")
        else:
            ctx.add("VIEW_STALE", config_rel, "review-view mapping is missing", "mapping")
        return
    try:
        stale = v2_review.check_views(ctx.root, config_rel)
    except (OSError, v2_review.ViewError) as exc:
        ctx.add("VIEW_STALE", config_rel, f"views cannot be rendered: {exc}", "render")
        return
    if stale:
        ctx.add("VIEW_STALE", stale[0], "generated views are stale or missing: " + ", ".join(stale),
                "stale")
    ctx.coverage["views"] = {"checked": 3, "stale": stale}


def _check_evidence(ctx: Context, goals: Mapping[str, Any], status: Mapping[str, Any]) -> None:
    for _, task in common.iter_tasks(status):
        task_id = task.get("id") or task.get("task_id")
        state = task.get("execution_status")
        if state == "verified" and not task.get("evidence"):
            ctx.add("EVIDENCE_MISSING", common.LIVE_LEDGER_PATH,
                    f"task {task_id} is verified without resolvable evidence", "task_evidence")
        if state in ("implementation_submitted", "verification_failed"):
            report = task.get("report")
            if report is not None and not isinstance(report, str):
                ctx.add("EVIDENCE_MISSING", common.LIVE_LEDGER_PATH,
                        f"task {task_id} report reference is malformed", "report_reference")
    goal_map, ac_map, _ = common.goals_index(goals)
    for goal_id, goal in goal_map.items():
        verification = goal.get("verification")
        if isinstance(verification, Mapping) and verification.get("status") == "verified":
            if not verification.get("evidence"):
                ctx.add("EVIDENCE_MISSING", "PROJECT_GOALS.json",
                        f"goal {goal_id} verification is unproven", "goal_evidence")
        for ac in goal.get("acceptance_criteria", []) if isinstance(
                goal.get("acceptance_criteria"), list) else []:
            if isinstance(ac, Mapping) and ac.get("status") == "verified" and not ac.get("evidence"):
                ctx.add("EVIDENCE_MISSING", "PROJECT_GOALS.json",
                        f"AC {ac.get('id')} verification is unproven", "ac_evidence")


# ---------------------------------------------------------------------------
# entry points


def run(root: Path, mode: str = "planning") -> Context:
    ctx = Context(root, mode)
    if mode not in MODES:
        ctx.add("PLAN_REFERENCE", None, f"unknown mode {mode!r}", "mode")
        ctx.unable = True
        return ctx
    loaded = _load_required(ctx)
    if loaded is None:
        return ctx
    goals, status, registry, policy = (
        loaded["goals"], loaded["status"], loaded["registry"], loaded["policy"])
    _check_plan(ctx, goals, status, registry, policy)
    _check_roles(ctx, policy)
    _check_policy_state(ctx, policy, mode)
    tasks = common.task_index(status)
    _check_route(ctx, status, tasks, policy)
    _check_evidence(ctx, goals, status)
    _check_views(ctx)
    if mode in ("bootstrap", "execution"):
        events = event_check.analyze(ctx.root, status)
        ctx.extend(events.issues)
        ctx.coverage["events"] = events.coverage
        if events.unable:
            ctx.unable = True
        for limitation in events.limitations:
            ctx.limit(limitation)
    elif mode == "planning":
        for _, task in common.iter_tasks(status):
            task_id = task.get("id") or task.get("task_id")
            if task.get("execution_status") in ("approved", "implementation_in_progress",
                                                "implementation_submitted",
                                                "verification_failed", "verified"):
                ctx.add("PLAN_REFERENCE", common.LIVE_LEDGER_PATH,
                        f"planning mode cannot claim {task.get('execution_status')} for {task_id}",
                        "planning_claim")
    route_path = ctx.root / "tasks" / "CURRENT_TASK.md"
    route_task = None
    if route_path.is_file():
        try:
            route_task = common.front_matter(route_path.read_text(encoding="utf-8")).get("task_id")
        except (common.GovernanceError, OSError, UnicodeDecodeError):
            route_task = None
    if route_task and route_task in tasks and mode in ("bootstrap", "execution"):
        _check_scope(ctx, route_task, tasks[route_task])
    elif mode == "planning":
        ctx.limit("planning mode: scope/dispatch/storage gates apply only after dispatch")
    ctx.coverage["mode"] = mode
    ctx.limit("These checks are offline governance contracts; they are not OS isolation, an "
              "external timestamp or a backup service.")
    return ctx


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--mode", choices=MODES, default="planning")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    ctx = run(args.root, args.mode)
    print(json.dumps(ctx.payload(), ensure_ascii=False))
    return {"pass": 0, "fail": 1, "error": 2}[ctx.payload()["result"]]


if __name__ == "__main__":
    raise SystemExit(main())
