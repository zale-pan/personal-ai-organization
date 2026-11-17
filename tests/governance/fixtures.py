"""Isolated synthetic project fixtures for the governance tests.

Synthetic projects are generated under the declared external scratch root and
removed after the test.  Synthetic durable-store simulations are created under
the task's explicit ``fixture_storage_root`` (outside the candidate cache and
system Temp), so production storage gates are never weakened for fixtures.
"""

from __future__ import annotations

import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

from governance import common
from governance import v2_review
from governance.v2_package import build_package

TASK = "P0-T01"
ROUND = "round-001"
SECOND_ROUND = "round-002"
EVENT_LOG = common.EVENT_LOG_PATH
REQUIRED_COMMANDS = [
    "python -B -m unittest discover -s tests/governance -p test_*.py -v",
]
FIXTURE_STORAGE_DEFAULT = Path(
    r"D:\PythonProject\personal agent\.agent-local\test-data\P0-T01\round-003")


def scratch_root() -> Path:
    configured = os.environ.get("P0_T01_SCRATCH")
    root = Path(configured) if configured else Path(
        r"D:\PythonProject\personal agent\.agent-local\workspaces\P0-T01\scratch-round-003")
    root.mkdir(parents=True, exist_ok=True)
    return root


def fixture_root() -> Path:
    configured = os.environ.get("P0_T01_FIXTURE_STORAGE")
    root = Path(configured) if configured else FIXTURE_STORAGE_DEFAULT
    root.mkdir(parents=True, exist_ok=True)
    return root


def utc(offset_seconds: int = 0) -> str:
    moment = datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def sha(path: Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write_bytes(root: Path, rel: str, raw: bytes) -> Path:
    path = root / Path(*rel.split("/"))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)
    return path


def write_text(root: Path, rel: str, text: str) -> Path:
    return write_bytes(root, rel, text.encode("utf-8"))


def write_json(root: Path, rel: str, value: object) -> Path:
    return write_bytes(root, rel, (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def read_json(root: Path, rel: str) -> dict:
    return json.loads((root / Path(*rel.split("/"))).read_text(encoding="utf-8"))


def goal_document() -> dict:
    return {
        "schema_version": "0.1.0", "document_type": "project_goals", "project": "Synthetic",
        "goals": [{
            "id": "G01", "name_zh": "合成目标", "status": "planned",
            "acceptance_criteria": [{
                "id": "G01-AC01", "description": "合成验收", "status": "planned", "evidence": [],
            }],
            "planned_components": ["governance"],
            "limitations": ["合成夹具"],
            "implementation": {"status": "planned", "components": [], "evidence": []},
            "exercise": {"status": "planned", "paths": [], "evidence": []},
            "verification": {"status": "planned", "evidence": []},
        }],
        "assumptions": ["合成"], "risks": [], "non_goals": [],
    }


def registry_document() -> dict:
    return {
        "schema_version": "2.0.0", "document_type": "component_registry",
        "default_mutation_mode": "forbidden",
        "components": [{
            "component_id": "governance", "owner": "implementation_agent",
            "availability": "planned", "risk_level": "high",
            "path_scope": {"include": ["governance/**"], "exclude": []},
            "mutation": {"mode": "task_authorized", "allowed_operations": ["add_file"],
                         "requires_approval": True},
            "interface": {"input_contract": "x", "output_contract": "y"},
            "validation": {"commands": [], "required_checks": [], "command_status": "per_task"},
            "rollback": {"strategy": "restore"}, "dependencies": [],
        }],
    }


def policy_document(task_id: str = TASK, *, implementation_runtime: str = "DeepSeek Harness Desktop",
                    session_id: str | None = None, discussion_status: str = "absent",
                    implementation_status: str = "assigned") -> dict:
    return {
        "schema_version": "0.1.0", "document_type": "collaboration_policy",
        "project": "Synthetic", "policy_status": "configured", "implementation_authorized": True,
        "role_bindings": {
            "task_steward": {"runtime": "Codex 当前聊天", "status": "assigned", "session_id": None},
            "implementation_agent": {"runtime": implementation_runtime,
                                     "status": implementation_status, "session_id": session_id},
            "discussion_agent": {"runtime": None, "status": discussion_status},
        },
        "roles": {
            "task_steward": {"write_scopes": ["docs/**"]},
            "implementation_agent": {"default_write_scopes": []},
            "discussion_agent": {"default_write_scopes": [], "read_only": True, "can_approve": False},
        },
        "bootstrap_exception": {"allowed_task": task_id, "business_implementation_allowed": False},
        "verification_owner": "task_steward",
    }


def status_document(task_id: str, *, consultation: str = "not_started",
                    execution: str = "draft", dispatch: str = "not_dispatched",
                    round_id: str | None = None, evidence: list | None = None,
                    allowed: list | None = None, task_manifest: str | None = None,
                    task_doc: str | None = None, consultation_ref: str | None = None,
                    superseded: list | None = None, overall: str = "bootstrap",
                    log_status: str = "initialized", report: str | None = None) -> dict:
    task = {
        "id": task_id, "summary": "synthetic governance task", "priority": "high",
        "goal_refs": ["G01"], "acceptance_refs": ["G01-AC01"], "dependencies": [],
        "component_refs": ["governance"], "owner_role": "implementation_agent",
        "execution_status": execution, "consultation_status": consultation,
        "consultation_ref": consultation_ref,
        "task_doc": task_doc, "task_manifest": task_manifest,
        "round_id": round_id, "dispatch_status": dispatch,
        "allowed_write_paths": allowed if allowed is not None else [],
        "readiness": "test", "blockers": [], "evidence": evidence if evidence is not None else [],
    }
    if report is not None:
        task["report"] = report
    if superseded:
        task["superseded_rounds"] = superseded
    return {
        "schema_version": "0.1.0", "document_type": "development_status",
        "project": "Synthetic", "current_phase": "P0", "overall_status": overall,
        "governance_event_log": {"path": EVENT_LOG, "status": log_status},
        "human_review_views": sorted(common.VIEW_OUTPUTS),
        "status_vocabulary": list(common.STATUS_VOCABULARY),
        "consultation_vocabulary": list(common.CONSULTATION_VOCABULARY),
        "phases": [{
            "id": "P0", "name_zh": "P0", "status": "active",
            "progress": {"completed_items": 0, "total_items": 1, "phase_gate_passed": False},
            "completed_details": [], "pending_items": [task],
            "readiness": "test", "blockers": [], "exit_gate": ["test"],
        }],
        "next_actions": [{"order": 1, "task_id": task_id, "reason": "test"}],
        "risks": [], "handoff_notes": [],
    }


class Project:
    """One isolated synthetic project with a real append-only event chain."""

    def __init__(self, case: "ScratchCase", task_id: str = TASK, round_id: str = ROUND,
                 *, consultation_agreed: bool = True,
                 allowed: list[str] | None = None, root: Path | None = None) -> None:
        self.case = case
        self.root = root if root is not None else case.root
        self.fixture_case = fixture_root() / "unittest" / case.base.name / self.root.name
        self.secondary = self.fixture_case / "secondary"
        self.primary_store = self.fixture_case / "primary-objects"
        self.secondary_store = self.fixture_case / "secondary-objects"
        self.secondary.mkdir(parents=True, exist_ok=True)
        self.primary_store.mkdir(parents=True, exist_ok=True)
        self.secondary_store.mkdir(parents=True, exist_ok=True)
        self.task_id = task_id
        self.round_id = round_id
        self.report_rel = f"task_interactions/{task_id}/{round_id}/completion-report.yaml"
        self.manifest_rel = f"task_interactions/{task_id}/{round_id}/package/round-manifest.json"
        self.instruction_rel = f"task_interactions/{task_id}/{round_id}/instruction.md"
        self.baseline_rel = f"artifacts/events/baselines/{task_id}-{round_id}/inventory.json"
        self.receipt_rel = f"artifacts/storage/{task_id}-{round_id}-receipt.json"
        self.release_rel = f"artifacts/dispatch/{task_id}-{round_id}.json"
        self.verification_rel = f"artifacts/verification/{task_id}-{round_id}/verification.json"
        self.verification_dir = Path(*self.verification_rel.split("/")).parent.as_posix()
        self.capture_rel = f"{self.verification_dir}/submission-capture.json"
        self.inventory_v2_rel = f"{self.verification_dir}/submit-inventory-v2.json"
        self.object_index_rel = f"{self.verification_dir}/raw-object-index-v2.json"
        self.runtime_rel = f"{self.verification_dir}/runtime-receipt.json"
        self.command_rel = f"{self.verification_dir}/command-1.json"
        self.submission: dict = {}
        self.task_manifest_rel = f"tasks/active/{task_id}.task.json"
        self.task_doc_rel = f"tasks/active/{task_id}.en.md"
        self.consultation_rel = f"tasks/consultations/{task_id}.zh-CN.md"
        self.user_decision_rel = "docs/TEST_USER_DECISION.zh-CN.md"
        self.allowed = list(allowed) if allowed is not None else [
            "governance/new_tool.py", self.report_rel, self.verification_rel]
        self.inputs = [
            "IMPLEMENTATION_AGENT_PROMPT.en.md", "AGENTS.md",
            "COLLABORATION_POLICY.json", "PROJECT_GOALS.json", "DEVELOPMENT_STATUS.json",
            "COMPONENT_REGISTRY.json", "tasks/CURRENT_TASK.md",
            self.consultation_rel, self.task_doc_rel, self.task_manifest_rel,
            self.instruction_rel, self.user_decision_rel,
        ]
        self.events: list[dict] = []
        self.seq = 0
        self.prev: str | None = None
        self._write_core(consultation_agreed)

    # -- core files ------------------------------------------------------
    def _write_core(self, agreed: bool) -> None:
        write_text(self.root, "IMPLEMENTATION_AGENT_PROMPT.en.md", "synthetic prompt\n")
        write_text(self.root, "AGENTS.md", "synthetic agents\n")
        write_json(self.root, "PROJECT_GOALS.json", goal_document())
        write_json(self.root, "COMPONENT_REGISTRY.json", registry_document())
        write_json(self.root, "COLLABORATION_POLICY.json", policy_document(self.task_id))
        write_text(self.root, self.task_doc_rel, "# synthetic task\n\nREQ-01..\n")
        write_text(self.root, self.instruction_rel, "# synthetic instruction\n")
        write_text(self.root, self.user_decision_rel, "用户同意合成范围。\n")
        write_text(self.root, self.consultation_rel,
                   "# synthetic consultation\n\n商讨状态：" + ("`agreed`" if agreed else "`awaiting_decision`") + "\n")
        write_json(self.root, self.task_manifest_rel, {
            "schema_version": "0.1.0", "task_id": self.task_id,
            "round_id": self.round_id, "round_manifest_path": self.manifest_rel,
            "completion_report_path": self.report_rel, "allowed_write_paths": self.allowed,
            "governed_input_paths": self.inputs, "required_commands": list(REQUIRED_COMMANDS),
            "baseline_inventory": self.baseline_rel, "storage_receipt": self.receipt_rel,
            "release_receipt": self.release_rel,
            "execution_root": str(self.root), "scratch_root": str(self.case.base / "scratch"),
        })
        write_json(self.root, "review-views.json", {
            "schema_version": "2.0.0", "document_type": "review_view_mapping",
            "views": [
                {"output": "docs/GOVERNANCE_REVIEW.zh-CN.md",
                 "sources": ["PROJECT_GOALS.json", "DEVELOPMENT_STATUS.json", "COMPONENT_REGISTRY.json"]},
                {"output": "TASK_CATALOG.md", "sources": ["DEVELOPMENT_STATUS.json"]},
                {"output": "TRACEABILITY_MATRIX.md",
                 "sources": ["PROJECT_GOALS.json", "DEVELOPMENT_STATUS.json"]},
            ],
        })
        self.write_status(consultation="not_started", execution="draft")
        self.write_route(execution="draft", round_id=ROUND)
        v2_review.write_views(self.root)

    # -- status and route ------------------------------------------------
    def status(self, **kwargs) -> dict:
        base = dict(consultation="not_started", execution="draft", dispatch="not_dispatched",
                    round_id=None, allowed=self.allowed, task_manifest=self.task_manifest_rel,
                    task_doc=self.task_doc_rel, consultation_ref=self.consultation_rel)
        base.update(kwargs)
        return status_document(self.task_id, **base)

    def write_status(self, **kwargs) -> dict:
        doc = self.status(**kwargs)
        write_json(self.root, "DEVELOPMENT_STATUS.json", doc)
        return doc

    def snapshot_status(self, baseline_id: str, **kwargs) -> str:
        rel = f"artifacts/events/baselines/{baseline_id}/DEVELOPMENT_STATUS.json"
        write_json(self.root, rel, self.status(**kwargs))
        return rel

    def write_route(self, *, execution: str = "approved", round_id: str = ROUND) -> None:
        front = [
            "---",
            f"task_id: {self.task_id}",
            f"round_id: {round_id}",
            f"execution_status: {execution}",
            "dispatch_status: dispatched",
            f"consultation_ref: {self.consultation_rel}",
            f"task_doc: {self.task_doc_rel}",
            f"task_manifest: {self.task_manifest_rel}",
            f"instruction: {self.instruction_rel}",
            f"round_manifest: task_interactions/{self.task_id}/{round_id}/package/round-manifest.json",
            "---",
            "",
            "# current task",
            "",
        ]
        write_text(self.root, "tasks/CURRENT_TASK.md", "\n".join(front))

    def write_views(self) -> None:
        v2_review.write_views(self.root)

    # -- events ----------------------------------------------------------
    def artifact(self, *rels: str) -> dict[str, str]:
        return {rel: sha(self.root / Path(*rel.split("/"))) for rel in rels}

    def append(self, event_type: str, *, state_domain: str, previous_state, new_state,
               task_id: str | None = None, round_id: str | None = None,
               artifacts: dict[str, str] | None = None, actor: str = "task_steward",
               occurred_at: str | None = None, event_id: str | None = None) -> dict:
        self.seq += 1
        event = {
            "schema_version": "0.1.0", "canonicalization": "rfc8785-jcs",
            "hash_algorithm": "sha256", "event_id": event_id or str(uuid.uuid4()),
            "sequence": self.seq, "event_type": event_type,
            "occurred_at": occurred_at or utc(), "actor_role": actor,
            "actor_runtime": "synthetic", "task_id": task_id, "round_id": round_id,
            "state_domain": state_domain, "previous_state": previous_state,
            "new_state": new_state, "artifact_hashes": artifacts or {},
            "reason": "synthetic governance event", "limitations": ["synthetic"],
            "previous_event_hash": self.prev,
        }
        event["event_hash"] = common.compute_event_hash(event)
        self.prev = event["event_hash"]
        self.events.append(event)
        self.rewrite_log()
        return event

    def rewrite_log(self) -> None:
        write_text(self.root, EVENT_LOG,
                   "".join(json.dumps(event, ensure_ascii=False) + "\n" for event in self.events))

    def log_bytes(self) -> bytes:
        return (self.root / EVENT_LOG).read_bytes()

    # -- package / baseline / dispatch ----------------------------------
    def build_package(self) -> dict:
        return build_package(self.root, self.task_id, self.round_id, self.inputs,
                             [self.task_doc_rel, self.task_manifest_rel, self.instruction_rel],
                             runtime="synthetic", prepared_at=utc())

    def exclusions(self) -> list[str]:
        return [
            "artifacts/storage/objects/", EVENT_LOG, self.baseline_rel,
            self.receipt_rel, self.release_rel,
        ]

    def build_baseline(self, *, baseline_rel: str | None = None,
                       receipt_rel: str | None = None,
                       capture_head: str | None = None) -> tuple[str, str]:
        baseline_rel = baseline_rel or self.baseline_rel
        receipt_rel = receipt_rel or self.receipt_rel
        exclusions = self.exclusions()
        if baseline_rel not in exclusions:
            exclusions.append(baseline_rel)
        if receipt_rel not in exclusions:
            exclusions.append(receipt_rel)
        files, _ = common.walk_project(self.root, exclusions)
        entries = []
        for rel in sorted(files):
            raw = files[rel].read_bytes()
            entries.append({"path": rel, "type": "file", "bytes": len(raw),
                            "sha256": common.sha256_bytes(raw)})
        prefix = self.log_bytes()
        inventory = {
            "schema_version": "0.1.0", "baseline_id": Path(baseline_rel).parent.name,
            "project_id": "synthetic", "captured_at": utc(),
            "source_root": str(self.root), "execution_root": str(self.root),
            "coverage": "all synthetic project files except declared outputs",
            "exclusions": [
                {"path": "artifacts/storage/objects/", "kind": "content_addressed_directory",
                 "validation": "filename equals SHA-256 and second copy checked"},
                {"path": EVENT_LOG, "kind": "publication_output",
                 "validation": "validated by event chain and captured prefix"},
                {"path": baseline_rel, "kind": "publication_output",
                 "validation": "hash-bound by the dispatch event"},
                {"path": receipt_rel, "kind": "publication_output",
                 "validation": "hash-bound by the dispatch event"},
                {"path": self.release_rel, "kind": "publication_output",
                 "validation": "hash-bound by the dispatch event"},
            ],
            "capture_event_head": capture_head if capture_head is not None else self.prev,
            "event_log_prefix": {"bytes": len(prefix), "sha256": common.sha256_bytes(prefix)},
            "entries": entries,
        }
        write_json(self.root, baseline_rel, inventory)
        primary = self.primary_store
        secondary = self.secondary_store
        primary.mkdir(parents=True, exist_ok=True)
        secondary.mkdir(parents=True, exist_ok=True)
        unique: dict[str, bytes] = {}
        for entry in entries:
            raw = (self.root / Path(*entry["path"].split("/"))).read_bytes()
            unique[common.sha256_bytes(raw)] = raw
            write_bytes(primary, common.sha256_bytes(raw), raw)
            write_bytes(secondary, common.sha256_bytes(raw), raw)
        secondary_inventory = self.secondary / f"inventory-{Path(baseline_rel).parent.name}.json"
        secondary_inventory.write_bytes((self.root / Path(*baseline_rel.split("/"))).read_bytes())
        receipt = {
            "schema_version": "0.1.0", "task_id": self.task_id, "round_id": self.round_id,
            "verified_at": utc(), "status": "verified",
            "baseline_inventory": baseline_rel,
            "baseline_sha256": sha(self.root / Path(*baseline_rel.split("/"))),
            "primary_object_root": str(primary).replace("\\", "/"),
            "secondary_object_root": str(secondary).replace("\\", "/"),
            "secondary_inventory_path": str(secondary_inventory).replace("\\", "/"),
            "files_captured": len(entries), "all_objects_verified": len(unique),
            "verification": "raw SHA-256 readback at both synthetic stores",
            "limitations": ["synthetic fixture"],
        }
        write_json(self.root, receipt_rel, receipt)
        return baseline_rel, receipt_rel

    def write_release(self, *, round_id: str | None = None,
                      release_rel: str | None = None,
                      receipt_rel: str | None = None) -> str:
        round_id = round_id or self.round_id
        release_rel = release_rel or self.release_rel
        receipt_rel = receipt_rel or self.receipt_rel
        manifest_rel = f"task_interactions/{self.task_id}/{round_id}/package/round-manifest.json"
        route_snapshot = f"task_interactions/{self.task_id}/{round_id}/package/inputs/tasks/CURRENT_TASK.md"
        release = {
            "schema_version": "0.1.0", "task_id": self.task_id, "round_id": round_id,
            "released_at": utc(), "channel": "synthetic_shared_workspace",
            "recipient_runtime": "Synthetic Harness", "recipient_session_id": None,
            "user_open_root": str(self.root), "execution_root": str(self.root),
            "route_path": "tasks/CURRENT_TASK.md",
            "route_sha256": sha(self.root / Path(*route_snapshot.split("/"))),
            "round_manifest_path": manifest_rel,
            "round_manifest_sha256": sha(self.root / Path(*manifest_rel.split("/"))),
            "storage_receipt": receipt_rel,
            "storage_receipt_sha256": sha(self.root / Path(*receipt_rel.split("/"))),
            "provider_received": False, "implementation_started": False,
        }
        write_json(self.root, release_rel, release)
        return release_rel

    def dispatch(self, *, round_id: str | None = None) -> dict:
        round_id = round_id or self.round_id
        self.write_status(consultation="agreed", execution="approved", dispatch="dispatched",
                          round_id=round_id)
        self.write_route(execution="approved", round_id=round_id)
        self.write_views()
        baseline_rel, receipt_rel = self.build_baseline(
            baseline_rel=f"artifacts/events/baselines/{self.task_id}-{round_id}/inventory.json",
            receipt_rel=f"artifacts/storage/{self.task_id}-{round_id}-receipt.json")
        release_rel = self.write_release(
            round_id=round_id, release_rel=f"artifacts/dispatch/{self.task_id}-{round_id}.json",
            receipt_rel=receipt_rel)
        manifest_rel = f"task_interactions/{self.task_id}/{round_id}/package/round-manifest.json"
        return self.append(
            "task_dispatched", state_domain="dispatch", previous_state="not_dispatched",
            new_state="dispatched", task_id=self.task_id, round_id=round_id,
            artifacts=self.artifact(manifest_rel, baseline_rel, receipt_rel, release_rel))

    # -- lifecycle helpers ----------------------------------------------
    def init_and_agree(self, *, witness: str | None = "awaiting_discussion",
                       decision_witness: str | None = None) -> None:
        """First project event plus genuine agreement at position 2."""
        artifacts: dict[str, str] = {}
        if witness is None:
            policy_snapshot = "artifacts/events/baselines/planning-001/COLLABORATION_POLICY.json"
            write_json(self.root, policy_snapshot, read_json(self.root, "COLLABORATION_POLICY.json"))
            artifacts.update(self.artifact(policy_snapshot))
        else:
            snapshot = self.snapshot_status("planning-001", consultation=witness,
                                            execution="draft", dispatch="not_dispatched")
            artifacts.update(self.artifact(snapshot))
        self.append("project_initialized", state_domain="project", previous_state=None,
                    new_state="initialized", task_id=None, artifacts=artifacts,
                    occurred_at=utc(-10))
        self.write_status(consultation="agreed", execution="draft")
        self.write_route(execution="draft", round_id=self.round_id)
        self.write_views()
        agree_artifacts = self.artifact(self.user_decision_rel, self.consultation_rel)
        state_artifacts: dict[str, str] = {}
        if decision_witness is not None:
            state_path = self.snapshot_status("decision-evidence",
                                              consultation=decision_witness)
            state_artifacts.update(self.artifact(state_path))
        previous = witness if witness is not None else "awaiting_decision"
        if decision_witness is not None:
            previous = decision_witness
        self.append("consultation_agreed", state_domain="consultation",
                    previous_state=previous, new_state="agreed",
                    task_id=self.task_id,
                    artifacts={**agree_artifacts, **state_artifacts})

    def approve_and_package(self) -> None:
        self.write_status(consultation="agreed", execution="approved")
        self.write_route(execution="approved")
        self.write_views()
        self.build_package()
        approved_snapshot = self.snapshot_status("approved-" + self.round_id,
                                                 consultation="agreed", execution="approved")
        self.append("task_approved", state_domain="execution", previous_state="draft",
                    new_state="approved", task_id=self.task_id, round_id=self.round_id,
                    artifacts=self.artifact(self.manifest_rel, approved_snapshot))

    def submit(self, *, implementation_status: str = "submitted",
               manifest_sha: str | None = None) -> dict:
        manifest_sha = manifest_sha or sha(self.root / Path(*self.manifest_rel.split("/")))
        write_text(self.root, "governance/new_tool.py", "synthetic implementation\n")
        report = "\n".join([
            f"task_id: {self.task_id}",
            f"round_id: {self.round_id}",
            f"round_manifest_path: {self.manifest_rel}",
            f"round_manifest_sha256: {manifest_sha}",
            f"implementation_status: {implementation_status}",
            "changed_files:",
            "  - path: governance/new_tool.py",
            "    purpose: synthetic",
            "requirements_completed:",
            "  - REQ-01",
            "commands_run:",
            "  - command: python -B -m unittest",
            "    exit_code: 0",
            "known_limitations:",
            "  - synthetic",
            "scope_exceptions: []",
            "steward_owned_files_modified: []",
            "",
        ])
        write_text(self.root, self.report_rel, report)
        capture = self.create_submission_capture()
        self.write_status(consultation="agreed", execution="implementation_submitted",
                          dispatch="dispatched", round_id=self.round_id)
        published_snapshot = self.bind_status_snapshot(
            f"submitted-{self.task_id}-{self.round_id}")
        self.write_views()
        event = self.append("implementation_submitted", state_domain="execution",
                            previous_state="implementation_in_progress"
                            if self._has_start() else "approved",
                            new_state="implementation_submitted", task_id=self.task_id,
                            round_id=self.round_id,
                            artifacts=self.artifact(
                                self.report_rel, capture["capture_rel"],
                                capture["inventory_rel"], capture["object_index_rel"],
                                published_snapshot, self.manifest_rel))
        self.submission = {
            "event_id": event["event_id"],
            "capture_rel": capture["capture_rel"],
            "capture_sha256": sha(self.root / Path(*capture["capture_rel"].split("/"))),
            "inventory_rel": capture["inventory_rel"],
            "inventory_sha256": sha(self.root / Path(*capture["inventory_rel"].split("/"))),
            "report_rel": self.report_rel,
            "report_sha256": sha(self.root / Path(*self.report_rel.split("/"))),
        }
        return event

    def create_submission_capture(self) -> dict:
        baseline = read_json(self.root, self.baseline_rel)
        baseline_sha = sha(self.root / Path(*self.baseline_rel.split("/")))
        evidence_dir = self.verification_dir
        exclusion_paths = [item["path"].rstrip("/") for item in baseline["exclusions"]]
        exclusion_paths = list(dict.fromkeys(exclusion_paths + [evidence_dir]))
        files, _ = common.walk_project(self.root, [path + "/" for path in exclusion_paths])
        entries = []
        objects = []
        for rel, path in sorted(files.items()):
            raw = path.read_bytes()
            digest = common.sha256_bytes(raw)
            entries.append({"path": rel, "type": "file", "bytes": len(raw),
                            "sha256": digest})
            object_rel = f"{evidence_dir}/submission-objects/{digest}"
            write_bytes(self.root, object_rel, raw)
            objects.append({"path": rel, "object_path": f"submission-objects/{digest}",
                            "bytes": len(raw), "sha256": digest})
        capture_time = utc(-5)
        inventory = {
            "schema_version": "2.0.0", "document_type": "candidate_inventory_v2",
            "task_id": self.task_id, "round_id": self.round_id,
            "capture_scope_version": "P0-CANDIDATE-V2", "capture_time": capture_time,
            "capture_scope": "complete candidate universe: baseline plus authorized delta",
            "baseline_inventory_path": self.baseline_rel,
            "baseline_inventory_sha256": baseline_sha,
            "exclusions": [{
                "path": path, "kind": "baseline_or_generated_evidence",
                "validation": "excluded by the immutable baseline or published as separate evidence",
                "proof_path": self.baseline_rel, "proof_sha256": baseline_sha,
            } for path in exclusion_paths],
            "entries": entries,
        }
        write_json(self.root, self.inventory_v2_rel, inventory)
        object_index = {
            "schema_version": "2.0.0", "document_type": "raw_object_index_v2",
            "task_id": self.task_id, "round_id": self.round_id,
            "objects": objects,
        }
        write_json(self.root, self.object_index_rel, object_index)
        dispatch = None
        for event in reversed(self.events):
            if event.get("event_type") == "task_dispatched" and \
                    event.get("round_id") == self.round_id:
                dispatch = event
                break
        capture = {
            "schema_version": "2.0.0", "document_type": "submission_capture_v2",
            "task_id": self.task_id, "round_id": self.round_id,
            "dispatch_event_id": dispatch["event_id"] if dispatch else None,
            "round_manifest_sha256": sha(self.root / Path(*self.manifest_rel.split("/"))),
            "report_path": self.report_rel,
            "report_sha256": sha(self.root / Path(*self.report_rel.split("/"))),
            "capture_scope_version": "P0-CANDIDATE-V2",
            "full_inventory_path": self.inventory_v2_rel,
            "full_inventory_sha256": sha(self.root / Path(*self.inventory_v2_rel.split("/"))),
            "raw_object_index_path": self.object_index_rel,
            "raw_object_index_sha256": sha(self.root / Path(*self.object_index_rel.split("/"))),
            "capture_time": capture_time,
        }
        write_json(self.root, self.capture_rel, capture)
        return {"capture_rel": self.capture_rel,
                "inventory_rel": self.inventory_v2_rel,
                "object_index_rel": self.object_index_rel}

    def bind_status_snapshot(self, label: str) -> str:
        rel = f"artifacts/events/baselines/{label}/DEVELOPMENT_STATUS.json"
        write_bytes(self.root, rel,
                    (self.root / "DEVELOPMENT_STATUS.json").read_bytes())
        return rel

    def _has_start(self) -> bool:
        return any(event.get("event_type") == "implementation_started" for event in self.events)

    def verification_document(self, *, result: str = "pass", exit_code: int = 0) -> dict:
        directory = Path(*self.verification_rel.split("/")).parent
        if not self.submission:
            raise RuntimeError("verification requires a submitted capture")
        live_manifest = read_json(self.root, self.task_manifest_rel)
        command = REQUIRED_COMMANDS[0]
        if isinstance(live_manifest.get("required_commands"), list) and \
                live_manifest["required_commands"]:
            command = live_manifest["required_commands"][0]
        required_argv = shlex.split(command, posix=True)
        executable = sys.executable
        argv = [executable] + required_argv[1:]
        display = subprocess.list2cmdline(argv)
        runtime_probe_rel = (directory / "runtime-probe.stdout").as_posix()
        write_text(self.root, runtime_probe_rel, "CPython synthetic probe\n")
        runtime = {
            "schema_version": "2.0.0", "document_type": "runtime_receipt_v2",
            "runtime_id": "python-cpython",
            "resolved_executable_path_at_capture": executable,
            "executable_sha256_at_capture": sha(Path(executable)),
            "reported_implementation": "CPython",
            "reported_version": "synthetic",
            "platform": "win32-synthetic",
            "capture_time": utc(-5),
            "probe_argv": [executable, "-B", "-c", "import sys;print(sys.version)"],
            "probe_exit_code": 0,
            "raw_probe_output_path": "runtime-probe.stdout",
            "raw_probe_output_sha256": sha(self.root / Path(*runtime_probe_rel.split("/"))),
        }
        write_json(self.root, self.runtime_rel, runtime)
        stdout_rel = (directory / "command-1.stdout").as_posix()
        stderr_rel = (directory / "command-1.stderr").as_posix()
        write_text(self.root, stdout_rel, "synthetic command output\n")
        write_text(self.root, stderr_rel, "")
        inventory_hash = self.submission["inventory_sha256"]
        receipt = {
            "schema_version": "2.0.0", "document_type": "command_receipt_v2",
            "task_id": self.task_id, "round_id": self.round_id,
            "run_id": f"{self.task_id}-{self.round_id}-command-1",
            "runtime_receipt_path": Path(*self.runtime_rel.split("/")).name,
            "runtime_receipt_sha256": sha(self.root / Path(*self.runtime_rel.split("/"))),
            "submitted_inventory_sha256": inventory_hash,
            "actual_argv": argv,
            "command": display,
            "cwd_at_run": str(self.root),
            "started_at": utc(-1), "ended_at": utc(0),
            "exit_code": exit_code,
            "stdout_path": "command-1.stdout",
            "stdout_sha256": sha(self.root / Path(*stdout_rel.split("/"))),
            "stderr_path": "command-1.stderr",
            "stderr_sha256": sha(self.root / Path(*stderr_rel.split("/"))),
            "source_fingerprint_before": "sha256:" + inventory_hash,
            "source_fingerprint_after": "sha256:" + inventory_hash,
        }
        write_json(self.root, self.command_rel, receipt)
        acceptance_refs = live_manifest.get("acceptance_refs") or ["G01-AC01"]
        return {
            "schema_version": "2.0.0", "document_type": "verification_v2",
            "task_id": self.task_id, "round_id": self.round_id, "result": result,
            "submission_event_id": self.submission["event_id"],
            "submission_capture_sha256": self.submission["capture_sha256"],
            "submitted_inventory_sha256": inventory_hash,
            "historical_manifest_sha256": sha(
                self.root / Path(*self.manifest_rel.split("/"))),
            "runtime_receipt": {
                "path": Path(*self.runtime_rel.split("/")).name,
                "sha256": sha(self.root / Path(*self.runtime_rel.split("/"))),
            },
            "command_receipts": [{
                "path": Path(*self.command_rel.split("/")).name,
                "sha256": sha(self.root / Path(*self.command_rel.split("/"))),
            }],
            "commands": [{
                "command": display, "argv": argv, "exit_code": exit_code,
                "stdout": "command-1.stdout",
                "stdout_sha256": sha(self.root / Path(*stdout_rel.split("/"))),
                "stderr": "command-1.stderr",
                "stderr_sha256": sha(self.root / Path(*stderr_rel.split("/"))),
            }],
            "acceptance_refs": acceptance_refs,
        }

    def verify(self, *, result: str = "pass", exit_code: int = 0) -> dict:
        doc = self.verification_document(result=result, exit_code=exit_code)
        write_json(self.root, self.verification_rel, doc)
        new_state = "verified" if result == "pass" and exit_code == 0 else "verification_failed"
        self.write_status(consultation="agreed", execution=new_state, dispatch="dispatched",
                          round_id=self.round_id, evidence=[self.verification_rel])
        document = read_json(self.root, "DEVELOPMENT_STATUS.json")
        document["next_actions"] = []
        write_json(self.root, "DEVELOPMENT_STATUS.json", document)
        published_snapshot = self.bind_status_snapshot(
            f"{new_state}-{self.task_id}-{self.round_id}")
        self.write_views()
        return self.append("task_verified" if new_state == "verified" else "verification_failed",
                           state_domain="execution", previous_state="implementation_submitted",
                           new_state=new_state, task_id=self.task_id, round_id=self.round_id,
                           artifacts=self.artifact(self.verification_rel, self.runtime_rel,
                                                   self.command_rel, published_snapshot,
                                                   self.manifest_rel))

    def activate(self) -> dict:
        activation_dir = "artifacts/activation/P0-T03-activation-001"
        publication_rel = f"{activation_dir}/publication-receipt.json"
        review_rel = f"{activation_dir}/activation-review.json"
        preflight_rel = f"{activation_dir}/activation-preflight.json"
        record_rel = f"{activation_dir}/activation-record.json"
        reconciliation_rel = f"{activation_dir}/activation-reconciliation.json"
        files, _ = common.walk_project(self.root, [])
        published = [{"path": rel, "sha256": common.sha256_bytes(path.read_bytes()),
                      "bytes": len(path.read_bytes()), "previous_state": "absent"}
                     for rel, path in sorted(files.items())
                     if rel.startswith(("governance/", "tests/governance/"))]
        write_json(self.root, publication_rel, {
            "status": "published", "published_at": utc(-8), "files": published,
            "conflicts": [], "policy_status": "configured",
        })
        write_json(self.root, review_rel, {
            "document_type": "activation_review", "result": "pass", "recorded_at": utc(-7)})
        write_json(self.root, preflight_rel, {
            "document_type": "activation_preflight", "result": "pass", "recorded_at": utc(-6)})
        event_id = str(uuid.uuid4())
        record = {
            "schema_version": "1.0.0",
            "document_type": "governance_activation_record",
            "activation_id": "P0-T03-activation-001",
            "result": "active",
            "accepted_task_id": self.task_id,
            "accepted_round_id": self.round_id,
            "governance_verification_path": self.verification_rel,
            "governance_verification_sha256": sha(self.root / Path(*self.verification_rel.split("/"))),
            "publication_receipt_path": publication_rel,
            "publication_receipt_sha256": sha(self.root / Path(*publication_rel.split("/"))),
            "activation_review_path": review_rel,
            "activation_review_sha256": sha(self.root / Path(*review_rel.split("/"))),
            "preflight_evidence_path": preflight_rel,
            "preflight_evidence_sha256": sha(self.root / Path(*preflight_rel.split("/"))),
            "activation_event_id": event_id,
            "activated_at": utc(-2),
        }
        write_json(self.root, record_rel, record)
        policy = read_json(self.root, "COLLABORATION_POLICY.json")
        policy["policy_status"] = "active"
        policy["activation"] = {"record_path": record_rel}
        write_json(self.root, "COLLABORATION_POLICY.json", policy)
        snapshot = self.snapshot_status(
            f"activated-{self.task_id}-{self.round_id}", consultation="agreed",
            execution="verified", dispatch="dispatched", round_id=self.round_id,
            evidence=[self.verification_rel])
        activation_event = self.append(
            "governance_metadata_updated", state_domain="project", previous_state="initialized",
            new_state="initialized", task_id=None, event_id=event_id,
            artifacts=self.artifact(record_rel, publication_rel, review_rel, preflight_rel,
                                    self.verification_rel, snapshot))
        write_json(self.root, reconciliation_rel, {
            "document_type": "activation_reconciliation", "result": "pass",
            "activation_record_path": record_rel,
            "activation_record_sha256": sha(self.root / Path(*record_rel.split("/"))),
            "activation_id": "P0-T03-activation-001",
            "activation_event_id": activation_event["event_id"],
            "recorded_at": utc(),
        })
        reconciliation_snapshot = self.snapshot_status(
            f"activated-reconciled-{self.task_id}-{self.round_id}", consultation="agreed",
            execution="verified", dispatch="dispatched", round_id=self.round_id,
            evidence=[self.verification_rel])
        self.append("governance_metadata_updated", state_domain="project",
                    previous_state="initialized", new_state="initialized", task_id=None,
                    artifacts=self.artifact(reconciliation_rel, reconciliation_snapshot))
        return {"record_rel": record_rel,
                "record_sha256": sha(self.root / Path(*record_rel.split("/"))),
                "activation_event_id": event_id}

    def completed_project(self) -> "Project":
        self.init_and_agree()
        self.approve_and_package()
        self.dispatch()
        self.submit()
        self.verify()
        return self


class ScratchCase(unittest.TestCase):
    """Base test case owning one disposable synthetic scratch directory."""

    def setUp(self) -> None:
        self.base = scratch_root() / "unittest" / uuid.uuid4().hex
        self.base.mkdir(parents=True, exist_ok=False)
        self.root = self.base
        self.secondary = self.base / "second"
        self.secondary.mkdir()
        self.scratch = self.base / "scratch"
        self.scratch.mkdir()
        self._projects = 0

    def tearDown(self) -> None:
        shutil.rmtree(self.base, ignore_errors=True)
        shutil.rmtree(fixture_root() / "unittest" / self.base.name, ignore_errors=True)

    def project(self, **kwargs) -> Project:
        self._projects += 1
        root = self.base / f"project-{self._projects}"
        root.mkdir()
        self.root = root
        return Project(self, root=root, **kwargs)

    def fingerprint(self, root: Path | None = None) -> dict[str, str]:
        root = root or self.root
        files, _ = common.walk_project(root, [".agent-local/"])
        return {rel: sha(path) for rel, path in sorted(files.items())}
