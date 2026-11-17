"""REQ-02 / REQ-09: exact scope, complete baseline and durable storage."""

from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from pathlib import Path

from fixtures import ScratchCase, fixture_root, sha, write_json, write_text
from governance import common, scope_check


class ScopeTests(ScratchCase):
    def dispatched(self):
        project = self.project()
        project.init_and_agree()
        project.approve_and_package()
        project.dispatch()
        return project

    def analyze(self, project):
        return scope_check.analyze(project.root, project.baseline_rel,
                                   project.task_manifest_rel)

    def test_exact_authorized_additions_pass(self) -> None:
        project = self.dispatched()
        write_text(self.root, "governance/new_tool.py", "print('ok')\n")
        write_text(self.root, project.report_rel, "task_id: P0-T01\nimplementation_status: submitted\n")
        result = self.analyze(project)
        self.assertEqual(result.issues, [])
        self.assertEqual(result.result, "pass")
        self.assertEqual(result.coverage["authorized_additions"], 2)

    def test_unauthorized_addition_deletion_and_modification_fail(self) -> None:
        project = self.dispatched()
        write_text(self.root, "notes.txt", "not authorized\n")
        self.assertIn("unauthorized_add", {issue.subtype for issue in self.analyze(project).issues})
        (self.root / "notes.txt").unlink()
        original = (self.root / "AGENTS.md").read_bytes()
        (self.root / "AGENTS.md").write_bytes(original + b"changed\n")
        self.assertIn("modified", {issue.subtype for issue in self.analyze(project).issues})
        (self.root / "AGENTS.md").write_bytes(original)
        (self.root / "AGENTS.md").unlink()
        self.assertIn("deleted", {issue.subtype for issue in self.analyze(project).issues})

    def test_rename_is_delete_plus_add(self) -> None:
        project = self.dispatched()
        original = (self.root / "AGENTS.md").read_bytes()
        (self.root / "AGENTS.md").unlink()
        write_text(self.root, "governance/renamed_agents.md", original.decode("utf-8"))
        result = self.analyze(project)
        subtypes = {issue.subtype for issue in result.issues}
        self.assertIn("deleted", subtypes)
        self.assertIn("rename", subtypes)

    def test_other_round_report_is_rejected(self) -> None:
        project = self.dispatched()
        other = "task_interactions/P0-T01/round-003/completion-report.yaml"
        write_text(self.root, other, "task_id: P0-T01\n")
        result = self.analyze(project)
        self.assertIn("report_round", {issue.subtype for issue in result.issues})

    def test_wildcard_and_unsafe_authorization_are_rejected(self) -> None:
        project = self.dispatched()
        manifest = json.loads((self.root / project.task_manifest_rel).read_text(encoding="utf-8"))
        manifest["allowed_write_paths"].append("governance/**")
        write_json(self.root, project.task_manifest_rel, manifest)
        result = self.analyze(project)
        self.assertIn("allowed", {issue.subtype for issue in result.issues})
        manifest["allowed_write_paths"] = ["../escape.py", project.report_rel]
        write_json(self.root, project.task_manifest_rel, manifest)
        result = self.analyze(project)
        self.assertIn("PATH_UNSAFE", {issue.code for issue in result.issues})

    def test_baseline_paths_must_be_unique_and_safe(self) -> None:
        project = self.dispatched()
        inventory = json.loads((self.root / project.baseline_rel).read_text(encoding="utf-8"))
        inventory["entries"].append(dict(inventory["entries"][0]))
        inventory["entries"].append({"path": "../outside", "type": "file", "bytes": 1,
                                     "sha256": "0" * 64})
        write_json(self.root, project.baseline_rel, inventory)
        result = self.analyze(project)
        self.assertIn("collision", {issue.subtype for issue in result.issues})
        self.assertIn("PATH_UNSAFE", {issue.code for issue in result.issues})

    def test_missing_baseline_is_unable_to_check(self) -> None:
        project = self.dispatched()
        (self.root / project.baseline_rel).unlink()
        result = self.analyze(project)
        self.assertEqual(result.result, "error")
        self.assertEqual(result.exit_code, 2)
        self.assertIn("BASELINE_MISSING", {issue.code for issue in result.issues})

    def test_case_unicode_collisions_are_detected(self) -> None:
        collisions = common.casefold_collisions(["Governance/A.py", "governance/a.py"])
        self.assertEqual(len(collisions), 1)
        self.assertTrue(common.matches_scope("A/B.TXT", "a/b.txt"))
        self.assertTrue(common.matches_scope("governance/x.py", "governance/**"))
        self.assertFalse(common.matches_scope("governance/x/y.py", "governance/*.py"))

    def test_symlink_or_junction_is_rejected_when_supported(self) -> None:
        project = self.dispatched()
        link = self.root / "linked"
        try:
            link.symlink_to(self.root / "governance", target_is_directory=True)
        except (OSError, NotImplementedError):
            self.skipTest("this Windows account cannot create symbolic links")
        result = self.analyze(project)
        self.assertIn("PATH_UNSAFE", {issue.code for issue in result.issues})
        self.assertIn("link", {issue.subtype for issue in result.issues})

    def test_windows_junction_is_rejected(self) -> None:
        import subprocess

        project = self.dispatched()
        target = self.root / "junction-target"
        target.mkdir()
        link = self.root / "junction-link"
        completed = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)],
                                   capture_output=True, text=True)
        if completed.returncode != 0 or not link.exists():
            self.skipTest("this Windows session cannot create a junction")
        try:
            result = self.analyze(project)
            self.assertIn("PATH_UNSAFE", {issue.code for issue in result.issues})
            self.assertIn("link", {issue.subtype for issue in result.issues})
        finally:
            link.rmdir()

    def test_content_addressed_object_tampering_is_detected(self) -> None:
        project = self.dispatched()
        victim = sorted(project.primary_store.iterdir())[0]
        victim.write_bytes(b"tampered object")
        result = self.analyze(project)
        self.assertIn("tampered_object", {issue.subtype for issue in result.issues})

    # -- F1: the two declared copies must be physically distinct ----------
    def test_f1_distinct_persistent_inventory_and_object_copies_pass(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        primary = Path(receipt["primary_object_root"])
        secondary = Path(receipt["secondary_object_root"])
        self.assertFalse(common.same_location(primary, secondary))
        self.assertFalse(common.same_location(
            self.root / project.baseline_rel, Path(receipt["secondary_inventory_path"])))
        self.assertFalse(common.is_candidate_cache(primary))
        self.assertFalse(common.is_system_temp(primary))
        _, issues, _ = common.validate_storage_receipt(self.root, project.receipt_rel)
        self.assertEqual(issues, [])

    def test_f1_same_inventory_location_is_rejected(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        receipt["secondary_inventory_path"] = str(
            self.root / project.baseline_rel).replace("\\", "/")
        write_json(self.root, project.receipt_rel, receipt)
        _, issues, _ = common.validate_storage_receipt(self.root, project.receipt_rel)
        self.assertIn("duplicate_location", {issue.subtype for issue in issues})

    def test_f1_same_object_store_is_rejected(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        receipt["secondary_object_root"] = receipt["primary_object_root"]
        write_json(self.root, project.receipt_rel, receipt)
        _, issues, _ = common.validate_storage_receipt(self.root, project.receipt_rel)
        self.assertIn("duplicate_location", {issue.subtype for issue in issues})

    def test_f1_junction_alias_of_the_object_store_is_rejected(self) -> None:
        import subprocess

        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        primary = Path(receipt["primary_object_root"])
        alias = project.fixture_case / "alias-objects"
        completed = subprocess.run(["cmd", "/c", "mklink", "/J", str(alias), str(primary)],
                                   capture_output=True, text=True)
        if completed.returncode != 0 or not alias.exists():
            self.skipTest("this Windows session cannot create a junction")
        try:
            receipt["secondary_object_root"] = str(alias).replace("\\", "/")
            write_json(self.root, project.receipt_rel, receipt)
            _, issues, _ = common.validate_storage_receipt(self.root, project.receipt_rel)
            self.assertIn("duplicate_location", {issue.subtype for issue in issues})
        finally:
            alias.rmdir()

    # -- F2: no disposable-root exemption ---------------------------------
    def test_f2_store_in_candidate_cache_is_rejected(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        cache_store = self.scratch / "cache-objects"
        shutil.copytree(Path(receipt["primary_object_root"]), cache_store)
        receipt["primary_object_root"] = str(cache_store).replace("\\", "/")
        write_json(self.root, project.receipt_rel, receipt)
        self.assertTrue(common.is_candidate_cache(cache_store))
        _, issues, _ = common.validate_storage_receipt(self.root, project.receipt_rel)
        self.assertIn("temp_only", {issue.subtype for issue in issues})

    def test_f2_fixture_stores_are_outside_cache_and_temp(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        for path in (receipt["primary_object_root"], receipt["secondary_object_root"],
                     receipt["secondary_inventory_path"]):
            resolved = Path(path)
            self.assertFalse(common.is_candidate_cache(resolved), path)
            self.assertFalse(common.is_system_temp(resolved), path)
            self.assertTrue(common.path_is_under(resolved, fixture_root()))

    def test_second_copy_missing_or_tampered_and_restore(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        secondary_inventory = Path(receipt["secondary_inventory_path"])
        self.assertTrue(secondary_inventory.is_file())
        original = (self.root / project.baseline_rel).read_bytes()
        secondary_inventory.write_bytes(original + b"tampered")
        _, issues, _ = common.validate_storage_receipt(self.root, project.receipt_rel)
        self.assertIn("tampered_second_copy", {issue.subtype for issue in issues})
        secondary_inventory.write_bytes(original)
        secondary_inventory.unlink()
        _, issues, _ = common.validate_storage_receipt(self.root, project.receipt_rel)
        self.assertIn("second_copy", {issue.subtype for issue in issues})
        secondary_inventory.write_bytes(original)

    def test_restore_baseline_from_verified_second_copy(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        baseline = self.root / project.baseline_rel
        original = baseline.read_bytes()
        secondary = Path(receipt["secondary_inventory_path"])
        baseline.unlink()
        self.assertEqual(common.validate_baseline_inventory(self.root, project.baseline_rel)[0], None)
        baseline.write_bytes(secondary.read_bytes())
        self.assertEqual(baseline.read_bytes(), original)
        restored, issues = common.validate_baseline_inventory(self.root, project.baseline_rel)
        self.assertIsNotNone(restored)
        self.assertEqual(issues, [])

    def test_current_file_inventory_cannot_prove_history(self) -> None:
        project = self.dispatched()
        write_text(self.root, project.report_rel, "task_id: P0-T01\nimplementation_status: submitted\n")
        baseline_rel, receipt_rel = project.build_baseline(
            baseline_rel="artifacts/events/baselines/rebuilt/inventory.json",
            receipt_rel="artifacts/storage/rebuild-receipt.json")
        _, issues, _ = common.validate_storage_receipt(
            self.root, receipt_rel, completion_report_rel=project.report_rel)
        self.assertIn("reconstructed_history", {issue.subtype for issue in issues})

    def test_both_copies_missing_is_unproven_not_reconstructed(self) -> None:
        project = self.dispatched()
        receipt = common.read_json_strict(self.root / project.receipt_rel)
        secondary = Path(receipt["secondary_inventory_path"])
        (self.root / project.baseline_rel).unlink()
        secondary.unlink()
        result = self.analyze(project)
        self.assertEqual(result.result, "error")
        self.assertIn("BASELINE_MISSING", {issue.code for issue in result.issues})
        self.assertFalse((self.root / project.baseline_rel).exists())

    def test_deleting_scratch_does_not_lose_formal_evidence(self) -> None:
        project = self.dispatched()
        write_text(self.scratch, "nested/fixture.txt", "rebuildable\n")
        shutil.rmtree(self.scratch)
        self.assertTrue((self.root / project.baseline_rel).is_file())
        self.assertTrue((self.root / project.receipt_rel).is_file())
        self.assertTrue((self.root / project.manifest_rel).is_file())
        result = self.analyze(project)
        self.assertEqual(result.issues, [])
        write_text(self.scratch, "again.txt", "rebuilt\n")

    def test_authorized_replacement_of_an_existing_file(self) -> None:
        project = self.project()
        write_text(self.root, "governance/new_tool.py", "v1\n")
        project.init_and_agree()
        project.approve_and_package()
        project.dispatch()
        write_text(self.root, "governance/new_tool.py", "v2\n")
        result = self.analyze(project)
        self.assertEqual(result.issues, [])
        self.assertEqual(result.coverage["authorized_modifications"], 1)

    # -- F5: attributable Steward changes by path and bytes --------------
    def test_f5_legitimate_bound_metadata_and_rendered_views_pass(self) -> None:
        project = self.dispatched()
        project.submit()
        result = self.analyze(project)
        self.assertEqual(result.issues, [])
        self.assertIn("DEVELOPMENT_STATUS.json", result.coverage["steward_ledger_changes"])

    def test_f5_arbitrary_view_text_is_rejected(self) -> None:
        project = self.dispatched()
        write_text(self.root, "TRACEABILITY_MATRIX.md", "# forged stronger claim\n")
        result = self.analyze(project)
        self.assertIn("view_content", {issue.subtype for issue in result.issues})

    def test_f5_unrelated_ledger_field_mutation_is_rejected(self) -> None:
        project = self.dispatched()
        ledger = json.loads((self.root / "DEVELOPMENT_STATUS.json").read_text(encoding="utf-8"))
        ledger["risks"].append("unattributed mutation")
        write_json(self.root, "DEVELOPMENT_STATUS.json", ledger)
        result = self.analyze(project)
        self.assertIn("ledger_unattributed", {issue.subtype for issue in result.issues})

    def test_f5_unattributed_evidence_addition_is_rejected(self) -> None:
        project = self.dispatched()
        write_json(self.root, "artifacts/verification/P0-T01-round-001/evil.json",
                   {"result": "pass"})
        result = self.analyze(project)
        self.assertIn("steward_unbound", {issue.subtype for issue in result.issues})

    def test_f5_hash_copied_to_another_path_is_insufficient(self) -> None:
        project = self.dispatched()
        copied = self.root / "artifacts" / "verification" / "P0-T01-round-001" / "copied.json"
        copied.parent.mkdir(parents=True, exist_ok=True)
        copied.write_bytes((self.root / project.manifest_rel).read_bytes())
        result = self.analyze(project)
        self.assertIn("steward_unbound", {issue.subtype for issue in result.issues})

    def test_f5_completed_verification_evidence_is_attributed(self) -> None:
        project = self.project()
        project.completed_project()
        result = self.analyze(project)
        self.assertEqual(result.issues, [])


if __name__ == "__main__":
    unittest.main()
