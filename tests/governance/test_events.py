"""REQ-05 / REQ-08: JCS, event chain, temporal witness, dispatch and evidence."""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

from fixtures import ScratchCase, TASK, ROUND, sha, status_document, write_json, write_text
from governance import common, event_check
from governance.common import canonicalize, loads_strict, number_to_jcs


class JcsTests(unittest.TestCase):
    def test_rfc8785_number_vectors(self) -> None:
        vectors = [
            (0.0, "0"), (-0.0, "0"), (1.0, "1"), (-1.0, "-1"), (1.5, "1.5"),
            (1e21, "1e+21"), (1e20, "100000000000000000000"), (1e-6, "0.000001"),
            (1e-7, "1e-7"), (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
            (123456789012345680000.0, "123456789012345680000"),
            (0.1, "0.1"), (100.0, "100"), (1e-5, "0.00001"), (2.5e-8, "2.5e-8"),
            (9007199254740992, "9007199254740992"),
            (9007199254740993, "9007199254740992"),
        ]
        for value, expected in vectors:
            self.assertEqual(number_to_jcs(value), expected, value)

    def test_rfc8785_string_and_object_vectors(self) -> None:
        self.assertEqual(
            canonicalize({"literals": [None, True, False],
                          "numbers": [333333333.3333333, 1e30, 4.5, 2e-3],
                          "string": "€$\u000f\nA'B\"\\\\\"/"}),
            '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002],'
            '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}')
        # UTF-16 code-unit ordering, not Python code-point ordering.
        self.assertEqual(canonicalize({"\uffff": 1, "\U00010000": 2}),
                         '{"\U00010000":2,"\uffff":1}')
        self.assertEqual(canonicalize({"\r": 2, "a": 3, "€": 1}),
                         '{"\\r":2,"a":3,"€":1}')

    def test_strict_json_rejects_duplicate_keys_and_non_json_numbers(self) -> None:
        with self.assertRaises(ValueError):
            loads_strict('{"a": 1, "a": 2}')
        with self.assertRaises(ValueError):
            loads_strict('{"a": NaN}')
        with self.assertRaises(ValueError):
            loads_strict('{"a": Infinity}')
        with self.assertRaises(ValueError):
            loads_strict('{"a": 1e999}')
        self.assertEqual(loads_strict('{"a": 1}'), {"a": 1})


class EventTests(ScratchCase):
    # -- helpers ---------------------------------------------------------
    def start(self, **kwargs):
        return self.project(**kwargs)

    def init_event(self, project, snapshot_consultation="awaiting_discussion", extra=None):
        artifacts: dict[str, str] = {}
        if snapshot_consultation is not None:
            rel = project.snapshot_status("planning-001", consultation=snapshot_consultation)
            artifacts.update(project.artifact(rel))
        if extra:
            artifacts.update(extra)
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None, artifacts=artifacts, occurred_at=None)
        project.write_status(consultation="agreed", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()

    def agree(self, project, previous, artifacts=None):
        base = project.artifact(project.user_decision_rel, project.consultation_rel)
        if artifacts:
            base.update(artifacts)
        return project.append("consultation_agreed", state_domain="consultation",
                              previous_state=previous, new_state="agreed",
                              task_id=TASK, artifacts=base)

    def metadata(self, project, *artifacts: str):
        return project.append("governance_metadata_updated", state_domain="project",
                              previous_state="initialized", new_state="initialized",
                              task_id=TASK, artifacts=project.artifact(*artifacts))

    def codes(self, project) -> set[str]:
        return {issue.code for issue in event_check.analyze(project.root).issues}

    def subtypes(self, project) -> set[str]:
        return {issue.subtype for issue in event_check.analyze(project.root).issues
                if issue.subtype}

    # -- chain -----------------------------------------------------------
    def test_valid_chain_passes_and_is_read_only(self) -> None:
        project = self.start()
        self.init_event(project)
        self.agree(project, "awaiting_discussion")
        before = self.fingerprint()
        result = event_check.analyze(project.root)
        self.assertEqual(result.issues, [])
        self.assertEqual(result.result, "pass")
        self.assertEqual(self.fingerprint(), before)
        self.assertEqual(result.coverage["events"], 2)

    def test_tampered_event_hash_broken_chain_duplicate_id_and_sequence(self) -> None:
        project = self.start()
        self.init_event(project)
        self.agree(project, "awaiting_discussion")
        project.events[0]["event_hash"] = "0" * 64
        project.rewrite_log()
        self.assertIn("EVENT_CHAIN", self.codes(project))
        project.events[0]["event_hash"] = common.compute_event_hash(project.events[0])
        project.events[1]["previous_event_hash"] = "0" * 64
        project.events[1]["event_hash"] = common.compute_event_hash(project.events[1])
        project.rewrite_log()
        self.assertIn("broken_chain", self.subtypes(project))
        project.events[1]["previous_event_hash"] = project.events[0]["event_hash"]
        project.events[1]["sequence"] = 1
        project.events[1]["event_hash"] = common.compute_event_hash(project.events[1])
        project.rewrite_log()
        self.assertIn("sequence", self.subtypes(project))
        project.events[1]["sequence"] = 2
        project.events[1]["event_id"] = project.events[0]["event_id"]
        project.events[1]["event_hash"] = common.compute_event_hash(project.events[1])
        project.rewrite_log()
        self.assertIn("duplicate_event_id", self.subtypes(project))

    def test_artifact_hashes_must_be_immutable_and_correct(self) -> None:
        project = self.start()
        self.init_event(project)
        self.agree(project, "awaiting_discussion")
        project.events[0]["artifact_hashes"] = {
            "DEVELOPMENT_STATUS.json": sha(project.root / "DEVELOPMENT_STATUS.json")}
        project.events[0]["event_hash"] = common.compute_event_hash(project.events[0])
        project.events[1]["previous_event_hash"] = project.events[0]["event_hash"]
        project.events[1]["event_hash"] = common.compute_event_hash(project.events[1])
        project.rewrite_log()
        self.assertIn("artifact_surface", self.subtypes(project))
        snapshot = project.events[0].get("artifact_hashes")
        self.assertIsInstance(snapshot, dict)

    def test_witness_free_awaiting_decision_default_passes(self) -> None:
        project = self.start()
        policy_rel = "artifacts/events/baselines/planning-001/policy.json"
        write_json(self.root, policy_rel, common.read_json_strict(self.root / "COLLABORATION_POLICY.json"))
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None,
                       artifacts=project.artifact(policy_rel))
        project.write_status(consultation="agreed", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()
        self.agree(project, "awaiting_decision")
        self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_witnessed_awaiting_discussion_and_direct_not_started(self) -> None:
        for witness in ("awaiting_discussion", "not_started"):
            with self.subTest(witness=witness):
                project = self.project()
                self.init_event(project, snapshot_consultation=witness)
                self.agree(project, witness)
                self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_temporal_evolution_uses_latest_earlier_position(self) -> None:
        project = self.start()
        self.init_event(project, snapshot_consultation="not_started")
        later = project.snapshot_status("decision", consultation="awaiting_decision")
        self.metadata(project, later)
        self.agree(project, "awaiting_decision")
        self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_multiple_agreeing_witnesses_and_unrelated_task(self) -> None:
        project = self.start()
        first = project.snapshot_status("witness-a", consultation="awaiting_discussion")
        second = project.snapshot_status("witness-b", consultation="awaiting_discussion")
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None,
                       artifacts=project.artifact(first, second))
        other = "artifacts/events/baselines/other/DEVELOPMENT_STATUS.json"
        write_json(self.root, other, status_document("OTHER", consultation="agreed"))
        self.metadata(project, other)
        project.write_status(consultation="agreed", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()
        self.agree(project, "awaiting_discussion")
        self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_same_position_conflict_fails_in_both_orderings(self) -> None:
        for ordering in (("a", "b"), ("b", "a")):
            with self.subTest(ordering=ordering):
                project = self.project()
                first = project.snapshot_status("conflict-a", consultation="awaiting_discussion")
                second = project.snapshot_status("conflict-b", consultation="awaiting_decision")
                paths = {"a": first, "b": second}
                project.append("project_initialized", state_domain="project", previous_state=None,
                               new_state="initialized", task_id=None,
                               artifacts=project.artifact(*(paths[key] for key in ordering)))
                project.write_status(consultation="agreed", execution="draft")
                project.write_route(execution="draft", round_id=ROUND)
                project.write_views()
                self.agree(project, "awaiting_discussion")
                result = event_check.analyze(project.root)
                self.assertIn("WITNESS_CONFLICT", {issue.code for issue in result.issues})
                self.assertIn("same_position_conflict", {issue.subtype for issue in result.issues})

    def test_stale_declaration_missing_wrong_task_and_same_event_evidence_fail(self) -> None:
        project = self.start()
        self.init_event(project, snapshot_consultation="not_started")
        later = project.snapshot_status("decision", consultation="awaiting_decision")
        self.metadata(project, later)
        self.agree(project, "awaiting_discussion")
        self.assertIn("stale_declaration", self.subtypes(project))

        missing = self.project()
        policy_rel = "artifacts/events/baselines/planning-001/policy.json"
        write_json(self.root, policy_rel,
                   common.read_json_strict(self.root / "COLLABORATION_POLICY.json"))
        missing.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None,
                       artifacts=missing.artifact(policy_rel))
        missing.write_status(consultation="agreed", execution="draft")
        missing.write_route(execution="draft", round_id=ROUND)
        missing.write_views()
        self.agree(missing, "awaiting_discussion")
        self.assertIn("missing_evidence", {issue.subtype for issue in event_check.analyze(
            missing.root).issues})

    def test_same_event_future_and_wrong_task_evidence_fail(self) -> None:
        project = self.start()
        same = project.snapshot_status("same-event", consultation="awaiting_discussion")
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None, artifacts={})
        project.write_status(consultation="agreed", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()
        base = project.artifact(project.user_decision_rel, project.consultation_rel)
        base.update(project.artifact(same))
        project.append("consultation_agreed", state_domain="consultation",
                       previous_state="awaiting_discussion", new_state="agreed",
                       task_id=TASK, artifacts=base)
        self.assertIn("missing_evidence", self.subtypes(project))

        wrong = self.project()
        other = "artifacts/events/baselines/other/DEVELOPMENT_STATUS.json"
        write_json(self.root, other, status_document("OTHER", consultation="awaiting_discussion"))
        wrong.append("project_initialized", state_domain="project", previous_state=None,
                     new_state="initialized", task_id=None, artifacts=wrong.artifact(other))
        wrong.write_status(consultation="agreed", execution="draft")
        wrong.write_route(execution="draft", round_id=ROUND)
        wrong.write_views()
        self.agree(wrong, "awaiting_discussion")
        self.assertIn("missing_evidence", {issue.subtype for issue in event_check.analyze(
            wrong.root).issues})

    def test_tampered_and_malformed_witness_remain_failures(self) -> None:
        project = self.start()
        self.init_event(project)
        self.agree(project, "awaiting_discussion")
        snapshot_rel = "artifacts/events/baselines/planning-001/DEVELOPMENT_STATUS.json"
        write_text(self.root, snapshot_rel, "tampered\n")
        result = event_check.analyze(self.root)
        self.assertIn("artifact_mismatch", {issue.subtype for issue in result.issues})

        malformed = self.project()
        path = "artifacts/events/baselines/malformed/DEVELOPMENT_STATUS.json"
        write_text(self.root, path, "{not json")
        malformed.append("project_initialized", state_domain="project", previous_state=None,
                         new_state="initialized", task_id=None,
                         artifacts={path: sha(self.root / path)})
        good = malformed.snapshot_status("good", consultation="awaiting_discussion")
        malformed.append("governance_metadata_updated", state_domain="project",
                         previous_state="initialized", new_state="initialized", task_id=TASK,
                         artifacts=malformed.artifact(good))
        malformed.write_status(consultation="agreed", execution="draft")
        malformed.write_route(execution="draft", round_id=ROUND)
        malformed.write_views()
        malformed.append("consultation_agreed", state_domain="consultation",
                         previous_state="awaiting_discussion", new_state="agreed",
                         task_id=TASK,
                         artifacts=malformed.artifact(malformed.user_decision_rel,
                                                      malformed.consultation_rel))
        types = {issue.subtype for issue in event_check.analyze(self.root).issues}
        self.assertIn("witness", types)

    def test_later_metadata_cannot_reset_tracked_agreement(self) -> None:
        project = self.start()
        self.init_event(project)
        self.agree(project, "awaiting_discussion")
        reset = project.snapshot_status("reset", consultation="not_started")
        self.metadata(project, reset)
        self.assertIn("reset_after_agreement", self.subtypes(project))

    def test_duplicate_agreement_and_illegal_transition(self) -> None:
        project = self.start()
        self.init_event(project)
        self.agree(project, "awaiting_discussion")
        self.agree(project, "awaiting_discussion")
        self.assertIn("duplicate_agreement", self.subtypes(project))

        illegal = self.project()
        rejected = illegal.snapshot_status("rejected", consultation="rejected")
        illegal.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None, artifacts=illegal.artifact(rejected))
        illegal.write_status(consultation="agreed", execution="draft")
        illegal.write_route(execution="draft", round_id=ROUND)
        illegal.write_views()
        self.agree(illegal, "rejected")
        self.assertIn("illegal_transition", {issue.subtype for issue in event_check.analyze(
            illegal.root).issues})

    def test_final_ledger_mismatch_and_ledger_agreement(self) -> None:
        project = self.start()
        self.init_event(project)
        self.agree(project, "awaiting_discussion")
        project.write_status(consultation="awaiting_discussion", execution="draft")
        self.assertIn("ledger_consultation", self.subtypes(project))
        project.write_status(consultation="agreed", execution="draft")
        project.write_views()
        self.assertEqual(event_check.analyze(project.root).issues, [])

    # -- dispatch and evidence ------------------------------------------
    def dispatched(self):
        project = self.project()
        project.init_and_agree()
        project.approve_and_package()
        project.dispatch()
        return project

    def test_current_round_dispatch_binding_and_stale_round(self) -> None:
        project = self.dispatched()
        self.assertEqual(event_check.analyze(project.root).issues, [])
        project.write_status(consultation="agreed", execution="approved", dispatch="dispatched",
                             round_id="round-002")
        project.write_views()
        result = event_check.analyze(project.root)
        self.assertIn("ROUND_IDENTITY", {issue.code for issue in result.issues})

    def test_dispatch_requires_release_and_manifest_binding(self) -> None:
        project = self.dispatched()
        project.events[-1]["artifact_hashes"] = {}
        project.events[-1]["event_hash"] = common.compute_event_hash(project.events[-1])
        project.rewrite_log()
        result = event_check.analyze(project.root)
        self.assertIn("DISPATCH_MISSING", {issue.code for issue in result.issues})

    def test_submission_and_verification_evidence(self) -> None:
        project = self.dispatched()
        project.append("implementation_submitted", state_domain="execution",
                       previous_state="approved", new_state="implementation_submitted",
                       task_id=TASK, round_id=ROUND,
                       artifacts=project.artifact(project.user_decision_rel))
        self.assertIn("submitted_report", self.subtypes(project))

        wrong = self.dispatched()
        wrong.submit(implementation_status="verified")
        self.assertIn("report_status", {issue.subtype for issue in event_check.analyze(
            wrong.root).issues})

        verified = self.dispatched()
        verified.submit()
        verified.append("task_verified", state_domain="execution",
                        previous_state="implementation_submitted", new_state="verified",
                        task_id=TASK, round_id=ROUND,
                        artifacts=verified.artifact(verified.report_rel))
        self.assertIn("verification_evidence", {issue.subtype for issue in event_check.analyze(
            verified.root).issues})

        failing = self.dispatched()
        failing.submit()
        write_json(self.root, failing.verification_rel,
                   failing.verification_document(exit_code=1))
        failing.append("task_verified", state_domain="execution",
                       previous_state="implementation_submitted", new_state="verified",
                       task_id=TASK, round_id=ROUND,
                       artifacts=failing.artifact(failing.verification_rel,
                                                  failing.runtime_rel,
                                                  failing.command_rel,
                                                  failing.manifest_rel))
        self.assertIn("command_coverage", {issue.subtype for issue in event_check.analyze(
            failing.root).issues})

    def test_valid_submission_and_verification_pass(self) -> None:
        project = self.dispatched()
        project.submit()
        project.verify()
        result = event_check.analyze(project.root)
        self.assertEqual(result.issues, [])
        self.assertIn("task_verified", {event["event_type"] for event in project.events})

    # -- Evidence binding v2 helpers and B01-B12 regressions --------------
    def verified_event(self, mutate=None, prepare=None) -> "object":
        project = self.dispatched()
        project.submit()
        if prepare is not None:
            prepare(project)
        document = project.verification_document()
        if mutate is not None:
            mutate(project, document)
        write_json(project.root, project.verification_rel, document)
        project.write_status(consultation="agreed", execution="verified",
                             dispatch="dispatched", round_id=ROUND,
                             evidence=[project.verification_rel])
        project.write_views()
        project.append("task_verified", state_domain="execution",
                       previous_state="implementation_submitted", new_state="verified",
                       task_id=TASK, round_id=ROUND,
                       artifacts=project.artifact(project.verification_rel, project.runtime_rel,
                                                  project.command_rel, project.manifest_rel))
        return project

    def subtypes(self, project) -> set[str]:
        return {issue.subtype for issue in event_check.analyze(project.root).issues
                if issue.subtype}

    def assert_verification_subtype(self, mutate, subtype: str) -> None:
        project = self.verified_event(mutate=mutate)
        self.assertIn(subtype, self.subtypes(project))

    def mutate_command(self, project, doc, mutate) -> None:
        path = project.root / Path(project.command_rel)
        receipt = json.loads(path.read_text(encoding="utf-8"))
        mutate(receipt)
        write_json(project.root, project.command_rel, receipt)
        doc["command_receipts"][0]["sha256"] = sha(path)

    def mutate_runtime(self, project, doc, mutate) -> None:
        path = project.root / Path(project.runtime_rel)
        receipt = json.loads(path.read_text(encoding="utf-8"))
        mutate(receipt)
        write_json(project.root, project.runtime_rel, receipt)
        doc["runtime_receipt"]["sha256"] = sha(path)

    def rewrite_event_chain(self, project) -> None:
        previous = None
        for event in project.events:
            event["previous_event_hash"] = previous
            event["event_hash"] = common.compute_event_hash(event)
            previous = event["event_hash"]
        project.rewrite_log()

    def resync_submission(self, project) -> None:
        capture_path = project.root / Path(project.capture_rel)
        capture = json.loads(capture_path.read_text(encoding="utf-8"))
        inventory_path = project.root / Path(project.inventory_v2_rel)
        index_path = project.root / Path(project.object_index_rel)
        capture["full_inventory_sha256"] = sha(inventory_path)
        capture["raw_object_index_sha256"] = sha(index_path)
        write_json(project.root, project.capture_rel, capture)
        for event in project.events:
            if event.get("event_type") == "implementation_submitted":
                event["artifact_hashes"][project.capture_rel] = sha(capture_path)
                event["artifact_hashes"][project.inventory_v2_rel] = sha(inventory_path)
                event["artifact_hashes"][project.object_index_rel] = sha(index_path)
        self.rewrite_event_chain(project)
        project.submission["capture_sha256"] = sha(capture_path)
        project.submission["inventory_sha256"] = sha(inventory_path)

    def mutate_submission_inventory(self, project, mutate, *, update_index=None,
                                    update_capture=None) -> None:
        inventory_path = project.root / Path(project.inventory_v2_rel)
        inventory = json.loads(inventory_path.read_text(encoding="utf-8"))
        mutate(inventory)
        write_json(project.root, project.inventory_v2_rel, inventory)
        if update_index is not None:
            index_path = project.root / Path(project.object_index_rel)
            index = json.loads(index_path.read_text(encoding="utf-8"))
            update_index(index)
            write_json(project.root, project.object_index_rel, index)
        if update_capture is not None:
            capture_path = project.root / Path(project.capture_rel)
            capture = json.loads(capture_path.read_text(encoding="utf-8"))
            update_capture(capture)
            write_json(project.root, project.capture_rel, capture)
        self.resync_submission(project)

    def test_f3_missing_identity_is_rejected(self) -> None:
        self.assert_verification_subtype(
            lambda project, doc: doc.update(task_id="P0-OTHER"), "verification_identity")

    def test_f3_missing_raw_output_is_rejected(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc,
                                lambda receipt: receipt.update(stdout_path="missing.stdout"))
        self.assert_verification_subtype(mutate, "command_output")

    def test_f3_tampered_raw_output_and_hash_are_rejected(self) -> None:
        def tamper_file(project, doc):
            path = project.root / Path(project.verification_dir) / "command-1.stdout"
            path.write_text("tampered output\n", encoding="utf-8")
        self.assert_verification_subtype(tamper_file, "command_output")

        def tamper_hash(project, doc):
            self.mutate_command(project, doc,
                                lambda receipt: receipt.update(stdout_sha256="0" * 64))
        self.assert_verification_subtype(tamper_hash, "command_output")

    def test_f3_unknown_acceptance_criterion_is_rejected(self) -> None:
        self.assert_verification_subtype(
            lambda project, doc: doc.update(acceptance_refs=["G99-AC01"]),
            "acceptance_unknown")

    def test_f3_missing_acceptance_coverage_is_rejected(self) -> None:
        self.assert_verification_subtype(
            lambda project, doc: doc.update(acceptance_refs=[]), "acceptance_coverage")

    def test_f3_missing_required_command_coverage_is_rejected(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc, lambda receipt: receipt.update(
                actual_argv=["python", "-B", "-m", "unittest"],
                command="python -B -m unittest"))
        self.assert_verification_subtype(mutate, "command_coverage")

    def test_f3_nonzero_exit_is_rejected(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc, lambda receipt: receipt.update(exit_code=1))
        self.assert_verification_subtype(mutate, "command_coverage")

    # -- B01/B02/B04/B10: the anchored complete submission universe ------
    def test_b01_missing_unchanged_file_is_rejected(self) -> None:
        def prepare(project):
            def drop(inventory):
                inventory["entries"] = [entry for entry in inventory["entries"]
                                        if entry["path"] != "AGENTS.md"]
            def drop_index(index):
                index["objects"] = [item for item in index["objects"]
                                    if item["path"] != "AGENTS.md"]
            self.mutate_submission_inventory(project, drop, update_index=drop_index)
        project = self.verified_event(prepare=prepare)
        self.assertIn("capture_missing", self.subtypes(project))

    def test_b02_unauthorized_addition_is_rejected(self) -> None:
        def prepare(project):
            def add(inventory):
                inventory["entries"].append({
                    "path": "unauthorized_addition.py", "type": "file",
                    "bytes": 1, "sha256": "0" * 64})
            self.mutate_submission_inventory(project, add)
        project = self.verified_event(prepare=prepare)
        self.assertIn("capture_addition", self.subtypes(project))

    def test_b03_snapshot_report_must_match_earlier_submitted_report(self) -> None:
        def prepare(project):
            def replace(inventory):
                for entry in inventory["entries"]:
                    if entry["path"] == project.report_rel:
                        entry["sha256"] = "0" * 64
            self.mutate_submission_inventory(project, replace)
        project = self.verified_event(prepare=prepare)
        self.assertIn("capture_report", self.subtypes(project))

    def test_b02_unauthorized_modification_of_baseline_file_is_rejected(self) -> None:
        def prepare(project):
            def change(inventory):
                for entry in inventory["entries"]:
                    if entry["path"] == "AGENTS.md":
                        entry["sha256"] = "0" * 64
            self.mutate_submission_inventory(project, change)
        project = self.verified_event(prepare=prepare)
        self.assertIn("capture_changed", self.subtypes(project))

    def test_b04_tampered_or_missing_raw_object_is_rejected(self) -> None:
        def prepare_tamper(project):
            index = json.loads((project.root / Path(project.object_index_rel)).read_text(encoding="utf-8"))
            object_rel = index["objects"][0]["object_path"]
            path = project.root / Path(project.verification_dir) / Path(*object_rel.split("/"))
            path.write_bytes(b"tampered object")
        project = self.verified_event(prepare=prepare_tamper)
        self.assertIn("objects_hash", self.subtypes(project))

        def prepare_missing(project):
            index = json.loads((project.root / Path(project.object_index_rel)).read_text(encoding="utf-8"))
            object_rel = index["objects"][0]["object_path"]
            (project.root / Path(project.verification_dir) / Path(*object_rel.split("/"))).unlink()
        project = self.verified_event(prepare=prepare_missing)
        self.assertIn("objects_missing", self.subtypes(project))

    def test_b04_duplicate_or_unsafe_object_path_is_rejected(self) -> None:
        def prepare_duplicate(project):
            def duplicate(index):
                index["objects"].append(dict(index["objects"][0]))
            index_path = project.root / Path(project.object_index_rel)
            index = json.loads(index_path.read_text(encoding="utf-8"))
            duplicate(index)
            write_json(project.root, project.object_index_rel, index)
            self.resync_submission(project)
        project = self.verified_event(prepare=prepare_duplicate)
        self.assertIn("objects_path", self.subtypes(project))

        def prepare_unsafe(project):
            index_path = project.root / Path(project.object_index_rel)
            index = json.loads(index_path.read_text(encoding="utf-8"))
            index["objects"][0]["object_path"] = "../escape.bin"
            write_json(project.root, project.object_index_rel, index)
            self.resync_submission(project)
        project = self.verified_event(prepare=prepare_unsafe)
        self.assertIn("objects_path", self.subtypes(project))

    def test_b05_python_path_with_spaces_is_positive(self) -> None:
        project = self.dispatched()
        project.submit()
        document = project.verification_document()
        runtime_path = project.root / Path(project.runtime_rel)
        command_path = project.root / Path(project.command_rel)
        runtime = json.loads(runtime_path.read_text(encoding="utf-8"))
        receipt = json.loads(command_path.read_text(encoding="utf-8"))
        spaced = r"C:\Program Files\Python\python.exe"
        runtime["resolved_executable_path_at_capture"] = spaced
        runtime["probe_argv"][0] = spaced
        argv = list(receipt["actual_argv"])
        argv[0] = spaced
        receipt["actual_argv"] = argv
        receipt["command"] = subprocess.list2cmdline(argv)
        write_json(project.root, project.runtime_rel, runtime)
        receipt["runtime_receipt_sha256"] = sha(runtime_path)
        write_json(project.root, project.command_rel, receipt)
        document["runtime_receipt"]["sha256"] = sha(runtime_path)
        document["command_receipts"][0]["sha256"] = sha(command_path)
        write_json(project.root, project.verification_rel, document)
        project.write_status(consultation="agreed", execution="verified",
                             dispatch="dispatched", round_id=ROUND,
                             evidence=[project.verification_rel])
        project.write_views()
        project.append("task_verified", state_domain="execution",
                       previous_state="implementation_submitted", new_state="verified",
                       task_id=TASK, round_id=ROUND,
                       artifacts=project.artifact(project.verification_rel, project.runtime_rel,
                                                  project.command_rel, project.manifest_rel))
        self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_b07_argument_case_and_boundaries_are_preserved(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc, lambda receipt: receipt.update(
                actual_argv=[receipt["actual_argv"][0], "-b"]
                + receipt["actual_argv"][2:],
                command=subprocess.list2cmdline([receipt["actual_argv"][0], "-b"]
                                                + receipt["actual_argv"][2:])))
        self.assert_verification_subtype(mutate, "command_coverage")

    def test_b06_wrong_runtime_identity_is_rejected(self) -> None:
        def mutate(project, doc):
            self.mutate_runtime(project, doc,
                                lambda runtime: runtime.update(runtime_id="evil-runtime"))
        self.assert_verification_subtype(mutate, "runtime_policy")

    def test_b08_command_must_reference_the_accepted_inventory(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc, lambda receipt: receipt.update(
                submitted_inventory_sha256="0" * 64))
        self.assert_verification_subtype(mutate, "command_inventory")

    def test_b09_wrong_historical_dispatch_is_rejected(self) -> None:
        self.assert_verification_subtype(
            lambda project, doc: doc.update(historical_manifest_sha256="0" * 64),
            "verification_manifest")

    def test_b10_expanding_exclusions_to_hide_source_is_rejected(self) -> None:
        def prepare(project):
            def expand(inventory):
                inventory["exclusions"].append({
                    "path": "AGENTS.md", "kind": "hidden_source",
                    "validation": "must not be excludable", "proof_path": project.baseline_rel,
                    "proof_sha256": sha(project.root / Path(project.baseline_rel)),
                })
            self.mutate_submission_inventory(project, expand)
        project = self.verified_event(prepare=prepare)
        self.assertIn("capture_exclusions", self.subtypes(project))

    def test_b11_verification_without_capture_anchor_is_rejected(self) -> None:
        project = self.dispatched()
        project.submit()
        for event in project.events:
            if event.get("event_type") == "implementation_submitted":
                for rel in list(event["artifact_hashes"]):
                    if "submission-capture" in rel or "submit-inventory-v2" in rel \
                            or "raw-object-index-v2" in rel:
                        event["artifact_hashes"].pop(rel, None)
        self.rewrite_event_chain(project)
        project.verify()
        self.assertIn("submission_anchor", self.subtypes(project))

    def test_b11_future_capture_time_is_rejected(self) -> None:
        def prepare(project):
            def future(inventory):
                inventory["capture_time"] = "2999-01-01T00:00:00.000000Z"
            def future_capture(capture):
                capture["capture_time"] = "2999-01-01T00:00:00.000000Z"
            self.mutate_submission_inventory(project, future, update_capture=future_capture)
        project = self.verified_event(prepare=prepare)
        self.assertIn("capture_time", self.subtypes(project))

    # -- B05/B06/B07/B08/B09: runtime and command receipts ---------------
    def test_b05_nonexistent_executable_without_matching_runtime_is_rejected(self) -> None:
        def mutate(project, doc):
            def change(receipt):
                argv = list(receipt["actual_argv"])
                argv[0] = r"C:\nonexistent-runtime\python.exe"
                receipt["actual_argv"] = argv
                receipt["command"] = subprocess.list2cmdline(argv)
            self.mutate_command(project, doc, change)
        self.assert_verification_subtype(mutate, "command_runtime")

    def test_b06_historical_runtime_path_may_no_longer_exist(self) -> None:
        project = self.dispatched()
        project.submit()
        document = project.verification_document()
        runtime_path = project.root / Path(project.runtime_rel)
        command_path = project.root / Path(project.command_rel)
        runtime = json.loads(runtime_path.read_text(encoding="utf-8"))
        receipt = json.loads(command_path.read_text(encoding="utf-8"))
        historical = r"C:\removed-after-capture\python.exe"
        runtime["resolved_executable_path_at_capture"] = historical
        runtime["probe_argv"][0] = historical
        argv = list(receipt["actual_argv"])
        argv[0] = historical
        receipt["actual_argv"] = argv
        receipt["command"] = subprocess.list2cmdline(argv)
        write_json(project.root, project.runtime_rel, runtime)
        receipt["runtime_receipt_sha256"] = sha(runtime_path)
        receipt["runtime_receipt_path"] = Path(project.runtime_rel).name
        write_json(project.root, project.command_rel, receipt)
        document["runtime_receipt"]["sha256"] = sha(runtime_path)
        document["command_receipts"][0]["sha256"] = sha(command_path)
        write_json(project.root, project.verification_rel, document)
        project.write_status(consultation="agreed", execution="verified",
                             dispatch="dispatched", round_id=ROUND,
                             evidence=[project.verification_rel])
        project.write_views()
        project.append("task_verified", state_domain="execution",
                       previous_state="implementation_submitted", new_state="verified",
                       task_id=TASK, round_id=ROUND,
                       artifacts=project.artifact(project.verification_rel, project.runtime_rel,
                                                  project.command_rel, project.manifest_rel))
        self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_b07_conflicting_display_and_argv_is_rejected(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc, lambda receipt: receipt.update(
                command="python -B -c pass"))
        self.assert_verification_subtype(mutate, "command_argv_conflict")

    def test_b08_source_fingerprint_change_is_rejected(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc, lambda receipt: receipt.update(
                source_fingerprint_after="sha256:" + "0" * 64))
        self.assert_verification_subtype(mutate, "command_fingerprint")

    def test_b09_command_before_runtime_capture_is_rejected(self) -> None:
        def mutate(project, doc):
            self.mutate_command(project, doc, lambda receipt: receipt.update(
                started_at="2000-01-01T00:00:00.000000Z"))
        self.assert_verification_subtype(mutate, "command_time")

    # -- F3-3: historical evidence uses its own frozen contract ----------
    def test_f3_3_live_contract_changes_do_not_rewrite_history(self) -> None:
        project = self.project()
        project.completed_project()
        live_task = json.loads((project.root / project.task_manifest_rel).read_text(encoding="utf-8"))
        live_task["required_commands"] = ["python -B -m future_round_only_command"]
        write_json(project.root, project.task_manifest_rel, live_task)
        live_goals = json.loads((project.root / "PROJECT_GOALS.json").read_text(encoding="utf-8"))
        live_goals["goals"][0]["acceptance_criteria"][0]["id"] = "FUTURE-AC"
        write_json(project.root, "PROJECT_GOALS.json", live_goals)
        self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_f3_3_future_command_evidence_is_rejected_for_historical_round(self) -> None:
        def mutate(project, doc):
            future = "python -B -m future_round_only_command"
            self.mutate_command(project, doc, lambda receipt: receipt.update(
                actual_argv=["python", "-B", "-m", "future_round_only_command"],
                command=future))
        project = self.verified_event(mutate=mutate)
        self.assertIn("command_coverage", self.subtypes(project))

    def test_f3_3_tampered_frozen_package_input_is_rejected(self) -> None:
        project = self.project()
        project.completed_project()
        frozen = project.root / "task_interactions" / TASK / ROUND / "package" / "inputs" / "PROJECT_GOALS.json"
        frozen.write_text("{}\n", encoding="utf-8")
        self.assertIn("frozen_contract", self.subtypes(project))

    def test_r5_f1_probe_executable_must_match_captured_runtime(self) -> None:
        def mutate(project, doc):
            self.mutate_runtime(project, doc, lambda runtime: runtime["probe_argv"].__setitem__(
                0, r"C:\Windows\System32\notepad.exe"))
        self.assert_verification_subtype(mutate, "runtime_probe_identity")

    def test_r5_f2_every_frozen_required_command_must_be_parseable(self) -> None:
        valid = 'python -B -m unittest discover -s tests/governance -p "test_*.py" -v'
        invalid_variants = [
            "python -B -m unittest \"unclosed",
            "",
            "   ",
            42,
        ]
        for invalid in invalid_variants:
            with self.subTest(invalid=invalid):
                project = self.project()
                project.init_and_agree()
                manifest = json.loads(
                    (project.root / project.task_manifest_rel).read_text(encoding="utf-8"))
                manifest["required_commands"] = [valid, invalid]
                write_json(project.root, project.task_manifest_rel, manifest)
                project.approve_and_package()
                project.dispatch()
                project.submit()
                project.verify()
                self.assertIn("required_command_contract", self.subtypes(project))

    def test_r5_f2_historical_branch_also_rejects_invalid_required_commands(self) -> None:
        valid = 'python -B -m unittest discover -s tests/governance -p "test_*.py" -v'
        project = self.project()
        project.init_and_agree()
        manifest = json.loads(
            (project.root / project.task_manifest_rel).read_text(encoding="utf-8"))
        manifest["required_commands"] = [valid, "python -B -m unittest \"unclosed"]
        write_json(project.root, project.task_manifest_rel, manifest)
        project.approve_and_package()
        project.dispatch()
        project.submit()
        project.verify(result="fail", exit_code=1)
        self.assertIn("required_command_contract", self.subtypes(project))

    # -- ACT-F2: chronological pre-agreement consultation states ----------
    def test_act_f2_staged_consultation_metadata_without_fabricated_agreement(self) -> None:
        project = self.project()
        initial = project.snapshot_status("planning-001", consultation="not_started")
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None,
                       artifacts=project.artifact(initial))
        project.write_status(consultation="not_started", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()
        self.assertEqual(event_check.analyze(project.root).issues, [])
        stages = ["awaiting_discussion", "awaiting_decision", "ready_for_review"]
        for index, state in enumerate(stages, start=1):
            snapshot = project.snapshot_status(f"metadata-{index}", consultation=state)
            project.write_status(consultation=state, execution="draft")
            project.write_views()
            project.append("governance_metadata_updated", state_domain="project",
                           previous_state="initialized", new_state="initialized",
                           task_id=TASK, artifacts=project.artifact(snapshot))
            self.assertEqual(event_check.analyze(project.root).issues, [])
        project.write_status(consultation="agreed", execution="draft")
        project.write_views()
        project.append("consultation_agreed", state_domain="consultation",
                       previous_state="ready_for_review", new_state="agreed",
                       task_id=TASK,
                       artifacts=project.artifact(project.user_decision_rel,
                                                  project.consultation_rel))
        self.assertEqual(event_check.analyze(project.root).issues, [])

    def test_act_f2_pre_agreement_state_requires_a_witness(self) -> None:
        project = self.project()
        policy_snapshot = "artifacts/events/baselines/planning-001/COLLABORATION_POLICY.json"
        write_json(project.root, policy_snapshot,
                   json.loads((project.root / "COLLABORATION_POLICY.json").read_text(encoding="utf-8")))
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None,
                       artifacts=project.artifact(policy_snapshot))
        project.write_status(consultation="awaiting_decision", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()
        self.assertIn("ledger_consultation", self.subtypes(project))

    def test_act_f2_conflicting_or_tampered_metadata_witness_is_rejected(self) -> None:
        project = self.project()
        first = project.snapshot_status("conflict-a", consultation="awaiting_discussion")
        second = project.snapshot_status("conflict-b", consultation="awaiting_decision")
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None,
                       artifacts=project.artifact(first, second))
        project.write_status(consultation="awaiting_discussion", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()
        self.assertIn("WITNESS_CONFLICT", {issue.code for issue in event_check.analyze(
            project.root).issues})

        tampered = self.project()
        snapshot = tampered.snapshot_status("tampered", consultation="awaiting_discussion")
        tampered.append("project_initialized", state_domain="project", previous_state=None,
                        new_state="initialized", task_id=None,
                        artifacts=tampered.artifact(snapshot))
        tampered.write_status(consultation="awaiting_discussion", execution="draft")
        tampered.write_route(execution="draft", round_id=ROUND)
        tampered.write_views()
        write_text(tampered.root, snapshot, "tampered metadata\n")
        self.assertIn("artifact_mismatch", {issue.subtype for issue in event_check.analyze(
            tampered.root).issues})

    def test_act_f2_approval_before_agreement_is_rejected(self) -> None:
        project = self.project()
        snapshot = project.snapshot_status("planning-001", consultation="not_started")
        project.append("project_initialized", state_domain="project", previous_state=None,
                       new_state="initialized", task_id=None,
                       artifacts=project.artifact(snapshot))
        project.write_status(consultation="not_started", execution="draft")
        project.write_route(execution="draft", round_id=ROUND)
        project.write_views()
        project.append("task_approved", state_domain="execution", previous_state="draft",
                       new_state="approved", task_id=TASK, round_id=ROUND,
                       artifacts=project.artifact(project.manifest_rel)
                       if (project.root / Path(project.manifest_rel)).is_file() else {})
        self.assertIn("approval_without_consultation", {
            issue.subtype for issue in event_check.analyze(project.root).issues})

    # -- F4: the report must bind its own historical dispatched package ---
    def test_f4_report_manifest_hash_must_match_its_round_package(self) -> None:
        project = self.dispatched()
        project.submit(manifest_sha="0" * 64)
        subtypes = {issue.subtype for issue in event_check.analyze(project.root).issues}
        self.assertIn("report_manifest_hash", subtypes)

    def test_f4_report_manifest_path_must_match_its_round(self) -> None:
        project = self.dispatched()
        manifest_hash = sha(project.root / project.manifest_rel)
        report = "\n".join([
            "task_id: P0-T01", "round_id: round-001",
            "round_manifest_path: task_interactions/P0-T01/round-002/package/round-manifest.json",
            f"round_manifest_sha256: {manifest_hash}",
            "implementation_status: submitted", "",
        ])
        write_text(project.root, project.report_rel, report)
        project.write_status(consultation="agreed", execution="implementation_submitted",
                             dispatch="dispatched", round_id=ROUND)
        snapshot = project.bind_status_snapshot("submitted-P0-T01-round-001")
        project.write_views()
        project.append("implementation_submitted", state_domain="execution",
                       previous_state="approved", new_state="implementation_submitted",
                       task_id=TASK, round_id=ROUND,
                       artifacts=project.artifact(project.report_rel, snapshot,
                                                  project.manifest_rel))
        subtypes = {issue.subtype for issue in event_check.analyze(project.root).issues}
        self.assertIn("report_manifest_path", subtypes)

    def test_f4_report_without_its_round_dispatch_is_rejected(self) -> None:
        project = self.dispatched()
        project.submit()
        for event in project.events:
            if event.get("event_type") == "task_dispatched" and event.get("round_id") == ROUND:
                event["artifact_hashes"].pop(project.manifest_rel)
                event["event_hash"] = common.compute_event_hash(event)
        project.rewrite_log()
        subtypes = {issue.subtype for issue in event_check.analyze(project.root).issues}
        self.assertIn("report_dispatch_hash", subtypes)


class NodeAndPlanCompatibilityTests(unittest.TestCase):
    def test_node_runtime_and_executable_identity(self) -> None:
        self.assertTrue(event_check._runtime_id_allowed("node"))
        self.assertFalse(event_check._runtime_id_allowed("ruby"))
        self.assertTrue(event_check._is_node_executable("D:/NodeJS/node.exe"))
        self.assertTrue(event_check._executable_matches(
            "D:/NodeJS/node-v24.21.0-win-x64/node.exe",
            "D:/NodeJS/node-v24.21.0-win-x64/node.exe"))
        self.assertFalse(event_check._executable_matches(
            "D:/Other/node.exe", "D:/NodeJS/node-v24.21.0-win-x64/node.exe"))

    def test_runtime_identity_rejects_forged_implementation_and_version(self) -> None:
        node = "D:/NodeJS/node.exe"
        for label, args in {
            "wrong implementation": ("node", node, "CPython", "v24.21.0", "win32", b"v24.21.0"),
            "wrong version": ("node", node, "Node.js", "v999.0.0", "win32", b"v24.21.0"),
            "python executable": ("node", "C:/Python/python.exe", "Node.js", "v24.21.0", "win32", b"v24.21.0"),
            "wrong runtime": ("python-cpython", node, "Node.js", "v24.21.0", "win32", b"v24.21.0"),
            "truncated": ("node", node, "Node.js", "v24", "win32", b"v24.21.0"),
            "wrapped": ("node", node, "Node.js", "v24.21.0", "win32", b"unrecognized output [v24.21.0]"),
            "python prefix": ("node", node, "Node.js", "v24.21.0", "win32", b"CPython v24.21.0"),
        }.items():
            with self.subTest(label=label):
                issues: list[common.Issue] = []
                event_check._runtime_identity_matches(*args, issues, "test")
                self.assertIn("runtime_identity", {issue.subtype for issue in issues})
        accepted: list[common.Issue] = []
        event_check._runtime_identity_matches(
            "node", node, "Node.js", "v24.21.0", "win32", b"v24.21.0\n", accepted, "test")
        self.assertEqual(accepted, [])
        python = '{"executable": "C:/Python/python.exe", "implementation": "CPython", "version": "3.14.4 (tags)", "platform": "win32"}'
        py_ok: list[common.Issue] = []
        event_check._runtime_identity_matches(
            "python-cpython", "C:/Python/python.exe", "CPython", "3.14.4 (tags)", "win32",
            python.encode("utf-8"), py_ok, "test")
        self.assertEqual(py_ok, [])
        synthetic: list[common.Issue] = []
        event_check._runtime_identity_matches(
            "python-cpython", "C:/Python/python.exe", "CPython", "synthetic",
            "win32-synthetic", b"CPython synthetic probe", synthetic, "test")
        self.assertEqual(synthetic, [])
        iron: list[common.Issue] = []
        event_check._runtime_identity_matches(
            "python-cpython", "C:/Python/python.exe", "IronPython", "synthetic",
            "win32-synthetic", b"CPython synthetic probe", iron, "test")
        self.assertIn("runtime_identity", {issue.subtype for issue in iron})
        duplicate = ('{"executable": "C:/Python/python.exe", "implementation": "Node.js", '
                     '"implementation": "CPython", "version": "3.14.4", "platform": "win32"}')
        dup_issues: list[common.Issue] = []
        event_check._runtime_identity_matches(
            "python-cpython", "C:/Python/python.exe", "CPython", "3.14.4", "win32",
            duplicate.encode("utf-8"), dup_issues, "test")
        self.assertIn("runtime_identity", {issue.subtype for issue in dup_issues})
        same_duplicate = ('{"executable": "C:/Python/python.exe", "implementation": "CPython", '
                          '"implementation": "CPython", "version": "3.14.4", "platform": "win32"}')
        same_issues: list[common.Issue] = []
        event_check._runtime_identity_matches(
            "python-cpython", "C:/Python/python.exe", "CPython", "3.14.4", "win32",
            same_duplicate.encode("utf-8"), same_issues, "test")
        self.assertIn("runtime_identity", {issue.subtype for issue in same_issues})

    def test_structured_plan_cwd_must_equal_frozen_execution_root(self) -> None:
        argv = ["D:/NodeJS/node.exe", "-B", "-m", "x"]
        plan = {"task_id": TASK, "round_id": ROUND, "required_commands": [
            {"stage_id": "unit", "argv": argv, "cwd": "D:/wrong",
             "modes": ["acceptance"]},
        ]}
        issues: list[common.Issue] = []
        event_check._validate_required_command_contract(
            {"required_commands": [" ".join(argv)], "execution_root": "D:/candidate"},
            issues, "test", plan)
        self.assertIn("required_command_contract", {issue.subtype for issue in issues})
        relative = {**plan, "required_commands": [
            {**plan["required_commands"][0], "cwd": "relative/dir"}]}
        bad: list[common.Issue] = []
        event_check._validate_required_command_contract(
            {"required_commands": [" ".join(argv)], "execution_root": "D:/candidate"},
            bad, "test", relative)
        self.assertIn("required_command_contract", {issue.subtype for issue in bad})

    def test_structured_plan_commands_and_text_equivalence(self) -> None:
        argv = ["D:/NodeJS/node.exe", "-B", "-m", "x", "--p", "a b"]
        issues: list[common.Issue] = []
        plan = {"task_id": TASK, "round_id": ROUND, "required_commands": [
            {"stage_id": "unit", "argv": argv, "cwd": "D:/candidate",
             "modes": ["acceptance"]},
        ]}
        structured = event_check._validate_required_command_contract(
            {"required_commands": [" ".join(argv)]}, issues, "test", plan)
        self.assertEqual(structured, [argv])
        self.assertEqual(issues, [])
        bad: list[common.Issue] = []
        event_check._validate_required_command_contract(
            {"required_commands": [" ".join(argv)]}, bad, "test",
            {**plan, "required_commands": [{**plan["required_commands"][0],
                                            "argv": argv[:-1]}]})
        self.assertIn("required_command_contract", {issue.subtype for issue in bad})


if __name__ == "__main__":
    unittest.main()
