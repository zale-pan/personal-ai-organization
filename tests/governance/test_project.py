"""REQ-01 / REQ-06 / REQ-07: planning references, roles, route and modes."""

from __future__ import annotations

import json
import unittest

from fixtures import ScratchCase, policy_document, registry_document, sha, status_document, write_json, write_text
from governance import project_check


class ProjectTests(ScratchCase):
    def run_check(self, mode: str):
        return project_check.run(self.root, mode)

    def mutate_status(self, project, mutate) -> None:
        document = json.loads((self.root / "DEVELOPMENT_STATUS.json").read_text(encoding="utf-8"))
        mutate(document)
        write_json(self.root, "DEVELOPMENT_STATUS.json", document)

    def task(self, document) -> dict:
        return document["phases"][0]["pending_items"][0]

    def test_valid_draft_planning_project_passes(self) -> None:
        project = self.project()
        before = self.fingerprint()
        result = self.run_check("planning")
        self.assertEqual(result.issues, [])
        self.assertEqual(result.payload()["result"], "pass")
        self.assertEqual(self.fingerprint(), before)

    def test_planning_rejects_approved_and_verified_claims(self) -> None:
        project = self.project()
        project.write_status(consultation="agreed", execution="approved")
        project.write_route(execution="approved")
        project.write_views()
        result = self.run_check("planning")
        self.assertIn("planning_claim", {issue.subtype for issue in result.issues})
        project.write_status(consultation="agreed", execution="verified",
                             evidence=["artifacts/verification/x.json"])
        project.write_views()
        self.assertIn("planning_claim", {issue.subtype for issue in self.run_check("planning").issues})

    def test_unknown_goal_orphan_ac_and_ownership(self) -> None:
        project = self.project()
        self.mutate_status(project, lambda doc: self.task(doc).update(goal_refs=["G99"]))
        self.assertIn("goal_ref", {issue.subtype for issue in self.run_check("planning").issues})

        project = self.project()
        self.mutate_status(project, lambda doc: self.task(doc).update(acceptance_refs=["G99-AC01"]))
        self.assertIn("ac_ref", {issue.subtype for issue in self.run_check("planning").issues})

        project = self.project()
        self.mutate_status(project, lambda doc: self.task(doc).update(acceptance_refs=["G01-AC01"],
                                                                     goal_refs=["G02"]))
        write_json(self.root, "PROJECT_GOALS.json", {
            "goals": [
                {"id": "G01", "status": "planned", "acceptance_criteria": [
                    {"id": "G01-AC01", "status": "planned", "evidence": []}]},
                {"id": "G02", "status": "planned", "acceptance_criteria": []},
            ]})
        self.assertIn("ac_ownership", {issue.subtype for issue in self.run_check("planning").issues})

    def test_task_and_component_dependency_cycles(self) -> None:
        project = self.project()
        extra = self.task(status_document("P0-T02"))

        def add_task(document):
            task = self.task(document)
            task["dependencies"] = ["P0-T02"]
            extra["dependencies"] = ["P0-T01"]
            document["phases"][0]["pending_items"].append(extra)
            document["phases"][0]["progress"]["total_items"] = 2
        self.mutate_status(project, add_task)
        self.assertIn("DEPENDENCY_CYCLE", {issue.code for issue in self.run_check("planning").issues})

        project = self.project()
        registry = registry_document()
        registry["components"][0]["dependencies"] = ["other"]
        registry["components"].append({
            "component_id": "other", "owner": "implementation_agent", "availability": "planned",
            "path_scope": {"include": ["other/**"], "exclude": []},
            "mutation": {"mode": "task_authorized"}, "validation": {"commands": []},
            "rollback": {"strategy": "restore"}, "dependencies": ["governance"],
        })
        write_json(self.root, "COMPONENT_REGISTRY.json", registry)
        self.assertIn("DEPENDENCY_CYCLE", {issue.code for issue in self.run_check("planning").issues})

    def test_phase_count_and_next_action_consistency(self) -> None:
        project = self.project()
        self.mutate_status(project, lambda doc: doc["phases"][0]["progress"].update(total_items=5))
        self.assertIn("phase_progress", {issue.subtype for issue in self.run_check("planning").issues})

        project = self.project()
        self.mutate_status(project, lambda doc: doc["next_actions"].append(
            {"order": 1, "task_id": "MISSING", "reason": "x"}))
        self.assertIn("next_action", {issue.subtype for issue in self.run_check("planning").issues})

    def test_illegal_status_vocabulary(self) -> None:
        project = self.project()
        self.mutate_status(project, lambda doc: self.task(doc).update(execution_status="done"))
        self.assertIn("status_vocabulary", {issue.subtype for issue in self.run_check("planning").issues})

    def test_role_binding_identity_and_optional_discussant(self) -> None:
        project = self.project()
        policy = policy_document(implementation_status="absent")
        write_json(self.root, "COLLABORATION_POLICY.json", policy)
        self.assertIn("binding", {issue.subtype for issue in self.run_check("planning").issues})

        project = self.project()
        write_json(self.root, "COLLABORATION_POLICY.json",
                   policy_document(implementation_runtime=""))
        self.assertIn("runtime", {issue.subtype for issue in self.run_check("planning").issues})

        project = self.project()
        shared = policy_document()
        shared["role_bindings"]["implementation_agent"]["runtime"] = "Codex 当前聊天"
        shared["role_bindings"]["implementation_agent"]["session_id"] = None
        shared["role_bindings"]["task_steward"]["session_id"] = None
        write_json(self.root, "COLLABORATION_POLICY.json", shared)
        self.assertIn("shared_session", {issue.subtype for issue in self.run_check("planning").issues})

        project = self.project()
        approver = policy_document()
        approver["roles"]["discussion_agent"]["can_approve"] = True
        write_json(self.root, "COLLABORATION_POLICY.json", approver)
        self.assertIn("discussion_approval", {issue.subtype for issue in self.run_check("planning").issues})

        absent = self.project()
        self.assertEqual(self.run_check("planning").issues, [])

    def test_verified_without_evidence_fails(self) -> None:
        project = self.project()
        goals = json.loads((self.root / "PROJECT_GOALS.json").read_text(encoding="utf-8"))
        goals["goals"][0]["verification"]["status"] = "verified"
        goals["goals"][0]["acceptance_criteria"][0]["status"] = "verified"
        write_json(self.root, "PROJECT_GOALS.json", goals)
        codes = {issue.subtype for issue in self.run_check("planning").issues}
        self.assertIn("goal_evidence", codes)
        self.assertIn("ac_evidence", codes)

    def test_route_identity_mismatch_is_rejected(self) -> None:
        project = self.project()
        project.write_status(consultation="not_started", execution="draft", round_id="round-001")
        project.write_route(execution="draft", round_id="round-009")
        self.assertIn("route_round", {issue.subtype for issue in self.run_check("planning").issues})

        project = self.project()
        text = (self.root / "tasks/CURRENT_TASK.md").read_text(encoding="utf-8")
        write_json(self.root, "tasks/CURRENT_TASK.md", text)  # deliberately wrong type
        self.assertTrue({"ROUND_IDENTITY", "EVIDENCE_MISSING"} & {
            issue.code for issue in self.run_check("planning").issues})

    def test_valid_bootstrap_project_passes(self) -> None:
        project = self.project()
        project.init_and_agree()
        project.approve_and_package()
        project.dispatch()
        before = self.fingerprint()
        result = self.run_check("bootstrap")
        self.assertEqual(result.issues, [])
        self.assertEqual(result.payload()["result"], "pass")
        self.assertEqual(self.fingerprint(), before)
        self.assertIn("round_package", result.coverage)

    def test_bootstrap_rejects_business_dispatch(self) -> None:
        project = self.project()
        project.init_and_agree()
        project.approve_and_package()
        project.dispatch()
        document = json.loads((self.root / "DEVELOPMENT_STATUS.json").read_text(encoding="utf-8"))
        business = status_document("P1-T01", consultation="agreed", execution="approved",
                                   dispatch="dispatched", round_id="round-001")
        document["phases"][0]["pending_items"].append(business["phases"][0]["pending_items"][0])
        document["phases"][0]["progress"]["total_items"] = 2
        write_json(self.root, "DEVELOPMENT_STATUS.json", document)
        project.write_views()
        self.assertIn("bootstrap_business", {issue.subtype for issue in self.run_check("bootstrap").issues})

    def test_execution_requires_agreement_and_dispatch(self) -> None:
        project = self.project()
        self.assertTrue({"ROLE_DENIED", "DISPATCH_MISSING", "PROJECT_ROUND_PACKAGE_INVALID"} <= {
            issue.code for issue in self.run_check("execution").issues})
        project.init_and_agree()
        project.approve_and_package()
        result = self.run_check("execution")
        self.assertIn("DISPATCH_MISSING", {issue.code for issue in result.issues})

    def test_completed_lifecycle_passes_execution(self) -> None:
        project = self.project()
        project.completed_project()
        project.activate()
        result = self.run_check("execution")
        self.assertEqual(result.issues, [])
        self.assertEqual(result.payload()["result"], "pass")

    def test_stale_views_are_reported(self) -> None:
        project = self.project()
        project.init_and_agree()
        project.approve_and_package()
        project.dispatch()
        (self.root / "TASK_CATALOG.md").write_text("# forged\n", encoding="utf-8")
        self.assertIn("VIEW_STALE", {issue.code for issue in self.run_check("bootstrap").issues})

    def test_completion_report_is_a_claim_not_verification(self) -> None:
        project = self.project()
        project.init_and_agree()
        project.approve_and_package()
        project.dispatch()
        manifest_hash = sha(self.root / project.manifest_rel)
        write_text(self.root, project.report_rel, "\n".join([
            "task_id: P0-T01", "round_id: round-001",
            f"round_manifest_path: {project.manifest_rel}",
            f"round_manifest_sha256: {'0' * 64}",
            "implementation_status: submitted", "",
        ]))
        self.assertIn("report_hash", {issue.subtype for issue in self.run_check("bootstrap").issues})
        write_text(self.root, project.report_rel, "\n".join([
            "task_id: P0-T01", "round_id: round-001",
            f"round_manifest_path: {project.manifest_rel}",
            f"round_manifest_sha256: {manifest_hash}",
            "implementation_status: verified", "",
        ]))
        result = self.run_check("bootstrap")
        self.assertIn("report_claim", {issue.subtype for issue in result.issues})
        write_text(self.root, project.report_rel, "\n".join([
            "task_id: P0-T01", "round_id: round-001",
            f"round_manifest_path: {project.manifest_rel}",
            f"round_manifest_sha256: {manifest_hash}",
            "implementation_status: submitted", "",
        ]))
        self.assertEqual(self.run_check("bootstrap").issues, [])

    def test_act_f1_configured_execution_is_rejected(self) -> None:
        project = self.project()
        result = self.run_check("execution")
        self.assertIn("configured_execution", {issue.subtype for issue in result.issues})

    def test_act_f1_unknown_policy_status_is_rejected(self) -> None:
        project = self.project()
        policy = policy_document()
        policy["policy_status"] = "bogus"
        write_json(self.root, "COLLABORATION_POLICY.json", policy)
        for mode in ("bootstrap", "execution"):
            self.assertIn("policy_status", {
                issue.subtype for issue in self.run_check(mode).issues})

    def test_act_f1_active_requires_activation_evidence(self) -> None:
        project = self.project()
        project.completed_project()
        policy = json.loads((self.root / "COLLABORATION_POLICY.json").read_text(encoding="utf-8"))
        policy["policy_status"] = "active"
        write_json(self.root, "COLLABORATION_POLICY.json", policy)
        self.assertIn("activation_record", {
            issue.subtype for issue in self.run_check("execution").issues})

    def test_act_f1_active_with_valid_activation_passes_execution(self) -> None:
        project = self.project()
        project.completed_project()
        project.activate()
        result = self.run_check("execution")
        self.assertEqual(result.issues, [])
        self.assertTrue(result.activation_ok)

    def test_act_f1_tampered_publication_or_evidence_fails(self) -> None:
        project = self.project()
        project.completed_project()
        activation = project.activate()
        write_text(self.root, "governance/new_tool.py", "changed after publication\n")
        self.assertIn("activation_publication", {
            issue.subtype for issue in self.run_check("execution").issues})

        project = self.project()
        project.completed_project()
        activation = project.activate()
        publication = json.loads((self.root / "artifacts/activation/P0-T03-activation-001/"
                                  "activation-review.json").read_text(encoding="utf-8"))
        publication["result"] = "blocked"
        write_json(self.root, "artifacts/activation/P0-T03-activation-001/activation-review.json",
                   publication)
        self.assertIn("activation_review", {
            issue.subtype for issue in self.run_check("execution").issues})

    def test_act_f1_missing_reconciliation_or_event_binding_fails(self) -> None:
        project = self.project()
        project.completed_project()
        project.activate()
        project.events.pop()
        project.rewrite_log()
        self.assertIn("activation_reconciliation", {
            issue.subtype for issue in self.run_check("execution").issues})

        project = self.project()
        project.completed_project()
        activation = project.activate()
        for index, event in enumerate(project.events):
            if event.get("event_id") == activation["activation_event_id"]:
                project.events.pop(index)
                break
        project.rewrite_log()
        self.assertIn("activation_event", {
            issue.subtype for issue in self.run_check("execution").issues})

    def test_t03_f1_unreviewed_source_change_cannot_be_published(self) -> None:
        project = self.project()
        project.completed_project()
        write_text(self.root, "governance/new_tool.py", "unreviewed change after verification\n")
        project.activate()
        self.assertIn("activation_publication", {
            issue.subtype for issue in self.run_check("execution").issues})

    def test_t03_f2_unattributed_activation_addition_fails(self) -> None:
        project = self.project()
        project.completed_project()
        project.activate()
        write_json(self.root, "artifacts/activation/P0-T03-activation-001/unattributed.json",
                   {"result": "pass"})
        self.assertIn("SCOPE_DENIED", {
            issue.code for issue in self.run_check("execution").issues})

    def test_t03_f2_policy_delta_beyond_activation_fails(self) -> None:
        project = self.project()
        project.completed_project()
        project.activate()
        policy = json.loads((self.root / "COLLABORATION_POLICY.json").read_text(encoding="utf-8"))
        policy["verification_owner"] = "implementation_agent"
        write_json(self.root, "COLLABORATION_POLICY.json", policy)
        self.assertIn("activation_policy", {
            issue.subtype for issue in self.run_check("execution").issues})

    def test_t03_f3_wrong_reconciliation_event_fails(self) -> None:
        project = self.project()
        project.completed_project()
        project.activate()
        rel = "artifacts/activation/P0-T03-activation-001/activation-reconciliation.json"
        doc = json.loads((self.root / rel).read_text(encoding="utf-8"))
        doc["activation_event_id"] = "wrong-event"
        write_json(self.root, rel, doc)
        project.events[-1]["artifact_hashes"][rel] = sha(self.root / rel)
        project.rewrite_log()
        self.assertIn("activation_reconciliation", {
            issue.subtype for issue in self.run_check("execution").issues})

    def test_unknown_mode_and_missing_fact_source(self) -> None:
        project = self.project()
        self.assertEqual(self.run_check("bogus").payload()["result"], "error")
        (self.root / "PROJECT_GOALS.json").unlink()
        self.assertEqual(self.run_check("planning").payload()["result"], "error")


if __name__ == "__main__":
    unittest.main()
