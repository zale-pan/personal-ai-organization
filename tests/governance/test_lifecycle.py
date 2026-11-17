"""REQ-06 / REQ-09: full lifecycle, failed-round correction and replacement."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from fixtures import SECOND_ROUND, TASK, ScratchCase, read_json, sha, write_json, write_text
from governance import event_check, project_check, scope_check, v2_review


class LifecycleTests(ScratchCase):
    def start(self):
        return self.project()

    def init_metadata_agree(self, project):
        first = project.snapshot_status("planning-001", consultation="not_started")
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None, artifacts=project.artifact(first))
        project.write_status(consultation="awaiting_discussion", execution="draft")
        project.write_route(execution="draft", round_id="round-001")
        project.write_views()
        second = project.snapshot_status("metadata-001", consultation="awaiting_discussion")
        project.append("governance_metadata_updated", state_domain="project",
                       previous_state="initialized", new_state="initialized", task_id=TASK,
                       artifacts=project.artifact(second))
        project.write_status(consultation="agreed", execution="draft")
        project.write_views()
        project.append("consultation_agreed", state_domain="consultation",
                       previous_state="awaiting_discussion", new_state="agreed", task_id=TASK,
                       artifacts=project.artifact(project.user_decision_rel,
                                                  project.consultation_rel))

    def switch_round(self, project, round_id: str) -> None:
        old_instruction = project.instruction_rel
        project.round_id = round_id
        base = f"task_interactions/{project.task_id}/{round_id}"
        project.report_rel = f"{base}/completion-report.yaml"
        project.manifest_rel = f"{base}/package/round-manifest.json"
        project.instruction_rel = f"{base}/instruction.md"
        project.baseline_rel = f"artifacts/events/baselines/{project.task_id}-{round_id}/inventory.json"
        project.receipt_rel = f"artifacts/storage/{project.task_id}-{round_id}-receipt.json"
        project.release_rel = f"artifacts/dispatch/{project.task_id}-{round_id}.json"
        project.verification_rel = f"artifacts/verification/{project.task_id}-{round_id}/verification.json"
        project.verification_dir = Path(*project.verification_rel.split("/")).parent.as_posix()
        project.capture_rel = f"{project.verification_dir}/submission-capture.json"
        project.inventory_v2_rel = f"{project.verification_dir}/submit-inventory-v2.json"
        project.object_index_rel = f"{project.verification_dir}/raw-object-index-v2.json"
        project.runtime_rel = f"{project.verification_dir}/runtime-receipt.json"
        project.command_rel = f"{project.verification_dir}/command-1.json"
        project.submission = {}
        project.allowed = ["governance/new_tool.py", project.report_rel, project.verification_rel]
        project.inputs = [project.instruction_rel if rel == old_instruction else rel
                          for rel in project.inputs]
        write_text(self.root, project.instruction_rel, "# instruction\n")
        manifest = read_json(self.root, project.task_manifest_rel)
        manifest.update({
            "round_id": round_id,
            "round_manifest_path": project.manifest_rel,
            "completion_report_path": project.report_rel,
            "allowed_write_paths": project.allowed,
            "governed_input_paths": project.inputs,
            "baseline_inventory": project.baseline_rel,
            "storage_receipt": project.receipt_rel,
            "release_receipt": project.release_rel,
        })
        write_json(self.root, project.task_manifest_rel, manifest)

    def approve_new_round(self, project, previous: str) -> None:
        project.write_status(consultation="agreed", execution="approved",
                             dispatch="not_dispatched", round_id=project.round_id)
        project.write_route(execution="approved", round_id=project.round_id)
        project.write_views()
        project.build_package()
        snapshot = project.snapshot_status("approved-" + project.round_id,
                                           consultation="agreed", execution="approved",
                                           round_id=project.round_id)
        project.append("task_approved", state_domain="execution",
                       previous_state=previous, new_state="approved",
                       task_id=TASK, round_id=project.round_id,
                       artifacts=project.artifact(project.manifest_rel, snapshot))

    def test_full_lifecycle_init_metadata_agreement_approval_dispatch_submit_verify(self) -> None:
        project = self.start()
        self.init_metadata_agree(project)
        self.assertEqual(event_check.analyze(self.root).issues, [])
        project.approve_and_package()
        project.dispatch()
        self.assertEqual(event_check.analyze(self.root).issues, [])
        self.assertIsNone(read_json(self.root, project.release_rel)["recipient_session_id"])
        self.assertFalse(read_json(self.root, project.release_rel)["provider_received"])
        project.submit()
        project.verify()
        project.activate()
        self.assertEqual(event_check.analyze(self.root).issues, [])
        result = project_check.run(self.root, "execution")
        self.assertEqual(result.issues, [])
        ledger = read_json(self.root, "DEVELOPMENT_STATUS.json")
        task = ledger["phases"][0]["pending_items"][0]
        self.assertEqual(task["execution_status"], "verified")
        self.assertEqual(task["dispatch_status"], "dispatched")
        self.assertEqual(task["round_id"], "round-001")
        self.assertIn("task_verified", {event["event_type"] for event in project.events})
        self.assertEqual(result.coverage["events"]["events"], len(project.events))

    def test_failed_round_correction_preserves_history(self) -> None:
        project = self.start()
        self.init_metadata_agree(project)
        project.approve_and_package()
        project.dispatch()
        project.submit()
        project.verify(result="fail", exit_code=1)
        self.assertEqual(event_check.analyze(self.root).issues, [])
        old_report = (self.root / project.report_rel).read_bytes()
        old_manifest = (self.root / project.manifest_rel).read_bytes()
        old_events = project.log_bytes()
        self.assertEqual(read_json(self.root, "DEVELOPMENT_STATUS.json")[
            "phases"][0]["pending_items"][0]["execution_status"], "verification_failed")

        self.switch_round(project, SECOND_ROUND)
        self.approve_new_round(project, "verification_failed")
        project.dispatch()
        self.assertEqual(event_check.analyze(self.root).issues, [])
        result = project_check.run(self.root, "bootstrap")
        self.assertEqual(result.issues, [])
        self.assertEqual((self.root / f"task_interactions/{TASK}/round-001/completion-report.yaml"
                          ).read_bytes(), old_report)
        self.assertEqual((self.root / f"task_interactions/{TASK}/round-001/package/round-manifest.json"
                          ).read_bytes(), old_manifest)
        self.assertTrue(project.log_bytes().startswith(old_events))
        ledger = read_json(self.root, "DEVELOPMENT_STATUS.json")
        self.assertEqual(ledger["phases"][0]["pending_items"][0]["round_id"], SECOND_ROUND)
        self.assertEqual(ledger["phases"][0]["pending_items"][0]["execution_status"], "approved")

    def test_undispatched_package_replacement(self) -> None:
        project = self.start()
        self.init_metadata_agree(project)
        project.approve_and_package()
        old_manifest = (self.root / project.manifest_rel).read_bytes()
        layout = project.snapshot_status("layout-001", consultation="agreed",
                                         execution="approved", round_id="round-001")
        off = f"artifacts/dispatch/{TASK}-round-001-preparation-superseded.json"
        write_json(self.root, off, {
            "task_id": TASK, "round_id": "round-001", "status": "superseded",
            "replacement_round_id": SECOND_ROUND, "reason": "undispatched replacement",
            "no_report_observed": True, "provider_start_observed": False,
        })
        project.append("governance_metadata_updated", state_domain="project",
                       previous_state="initialized", new_state="initialized", task_id=TASK,
                       artifacts=project.artifact(project.manifest_rel, off, layout))
        self.switch_round(project, SECOND_ROUND)
        project.write_status(consultation="agreed", execution="approved",
                             dispatch="not_dispatched", round_id=SECOND_ROUND)
        project.write_route(execution="approved", round_id=SECOND_ROUND)
        project.write_views()
        project.build_package()
        project.dispatch()
        self.assertEqual(event_check.analyze(self.root).issues, [])
        result = project_check.run(self.root, "bootstrap")
        self.assertEqual(result.issues, [])
        self.assertEqual((self.root / f"task_interactions/{TASK}/round-001/package/round-manifest.json"
                          ).read_bytes(), old_manifest)
        self.assertFalse((self.root / f"task_interactions/{TASK}/round-001/completion-report.yaml").exists())
        ledger = read_json(self.root, "DEVELOPMENT_STATUS.json")
        self.assertEqual(ledger["phases"][0]["pending_items"][0]["round_id"], SECOND_ROUND)

    def test_checks_do_not_modify_the_candidate(self) -> None:
        project = self.start()
        project.completed_project()
        before = self.fingerprint()
        event_check.analyze(self.root)
        project_check.run(self.root, "bootstrap")
        scope_check.analyze(self.root, project.baseline_rel, project.task_manifest_rel)
        v2_review.check_views(self.root)
        self.assertEqual(self.fingerprint(), before)

    def test_failed_round_evidence_survives_scratch_cleanup(self) -> None:
        project = self.start()
        project.completed_project()
        write_text(self.scratch, "rebuildable.txt", "scratch\n")
        import shutil
        shutil.rmtree(self.scratch)
        self.assertTrue((self.root / project.baseline_rel).is_file())
        self.assertTrue((self.root / project.report_rel).is_file())
        self.assertTrue((self.root / project.verification_rel).is_file())
        self.assertEqual(event_check.analyze(self.root).issues, [])

    def test_f3_3_multi_round_history_keeps_each_frozen_contract(self) -> None:
        project = self.start()
        self.init_metadata_agree(project)
        project.approve_and_package()
        project.dispatch()
        project.submit()
        project.verify(result="fail", exit_code=1)
        self.switch_round(project, SECOND_ROUND)
        manifest = read_json(self.root, project.task_manifest_rel)
        manifest["required_commands"] = [
            "python -B -m unittest discover -s tests/governance -v"]
        write_json(self.root, project.task_manifest_rel, manifest)
        self.approve_new_round(project, "verification_failed")
        project.dispatch()
        project.submit()
        project.verify()
        self.assertEqual(event_check.analyze(self.root).issues, [])
        live = read_json(self.root, project.task_manifest_rel)
        live["required_commands"] = ["python -B -m later_live_only_command"]
        write_json(self.root, project.task_manifest_rel, live)
        self.assertEqual(event_check.analyze(self.root).issues, [])

    def test_f4_cross_round_report_binds_its_own_dispatch(self) -> None:
        project = self.start()
        self.init_metadata_agree(project)
        project.approve_and_package()
        project.dispatch()
        project.submit()
        project.verify(result="fail", exit_code=1)
        old_manifest_hash = sha(self.root / project.manifest_rel)
        self.switch_round(project, SECOND_ROUND)
        self.approve_new_round(project, "verification_failed")
        project.dispatch()
        self.assertEqual(event_check.analyze(self.root).issues, [])
        project.submit(manifest_sha=old_manifest_hash)
        subtypes = {issue.subtype for issue in event_check.analyze(self.root).issues}
        self.assertIn("report_manifest_hash", subtypes)

    def test_old_dispatch_cannot_authorize_new_round(self) -> None:
        project = self.start()
        project.completed_project()
        write_text(self.root, "task_interactions/P0-T01/round-002/instruction.md", "# r2\n")
        self.switch_round(project, SECOND_ROUND)
        manifest = read_json(self.root, project.task_manifest_rel)
        project.write_status(consultation="agreed", execution="approved",
                             dispatch="dispatched", round_id=SECOND_ROUND)
        project.write_route(execution="approved", round_id=SECOND_ROUND)
        project.write_views()
        # The package for round-002 does not exist and no dispatch event binds it.
        result = event_check.analyze(self.root)
        self.assertIn("DISPATCH_MISSING", {issue.code for issue in result.issues})


if __name__ == "__main__":
    unittest.main()
