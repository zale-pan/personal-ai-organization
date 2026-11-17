"""REQ-03: immutable round package identity, bytes, paths and dispatch binding."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

from fixtures import ScratchCase, sha, write_json, write_text
from governance import common
from governance.project_check import Context, _check_round_manifests
from governance.scope_check import _check_current_round_bytes, _matches_scope as scope_matches
from governance.project_check import _matches_scope as project_matches
from governance.v2_package import PackageError, build_package, main as package_main, verify_package

TASK = "P0-T01"
ROUND = "round-001"
PACKAGE = f"task_interactions/{TASK}/{ROUND}/package"


class PackageTests(ScratchCase):
    def approved_project(self):
        project = self.project()
        project.init_and_agree()
        project.approve_and_package()
        return project

    def test_build_and_verify_path_preserving_package(self) -> None:
        project = self.approved_project()
        info = verify_package(self.root, project.manifest_rel, check_route=True, check_sources=True)
        self.assertEqual(info["task_id"], TASK)
        self.assertEqual(info["round_id"], ROUND)
        self.assertEqual(info["inputs"], len(project.inputs))
        self.assertEqual(info["manifest_sha256"], sha(self.root / project.manifest_rel))
        self.assertEqual((self.root / PACKAGE / "inputs" / "AGENTS.md").read_bytes(),
                         b"synthetic agents\n")

    def test_historical_bytes_ignore_later_live_changes(self) -> None:
        project = self.approved_project()
        write_text(self.root, "PROJECT_GOALS.json", '{"goals": []}\n')
        self.assertEqual(verify_package(self.root, project.manifest_rel)["inputs"],
                         len(project.inputs))
        with self.assertRaisesRegex(PackageError, "source differs"):
            verify_package(self.root, project.manifest_rel, check_sources=True)

    def test_tamper_missing_extra_and_route_drift_fail(self) -> None:
        project = self.approved_project()
        snapshot = self.root / PACKAGE / "inputs" / "AGENTS.md"
        original = snapshot.read_bytes()
        snapshot.write_bytes(b"tampered")
        with self.assertRaisesRegex(PackageError, "hash/length"):
            verify_package(self.root, project.manifest_rel)
        snapshot.write_bytes(original)
        snapshot.unlink()
        with self.assertRaisesRegex(PackageError, "missing regular file"):
            verify_package(self.root, project.manifest_rel)
        snapshot.write_bytes(original)
        write_text(self.root, PACKAGE + "/inputs/unexpected.txt", "extra")
        with self.assertRaisesRegex(PackageError, "unexpected package member"):
            verify_package(self.root, project.manifest_rel)
        (self.root / PACKAGE / "inputs" / "unexpected.txt").unlink()
        write_text(self.root, "tasks/CURRENT_TASK.md", "---\ntask_id: OTHER\n---\n")
        with self.assertRaisesRegex(PackageError, "route disagrees"):
            verify_package(self.root, project.manifest_rel, check_route=True)

    def test_path_escape_protected_input_and_package_write_authorization(self) -> None:
        project = self.project()
        project.write_route(execution="approved")
        read_set = [project.task_doc_rel, project.task_manifest_rel, project.instruction_rel]
        with self.assertRaisesRegex(PackageError, "invalid relative"):
            build_package(self.root, project.task_id, ROUND, project.inputs + ["../outside"],
                          read_set, prepared_at="2026-01-01T00:00:00Z")
        with self.assertRaisesRegex(PackageError, "protected input"):
            build_package(self.root, project.task_id, ROUND, project.inputs + ["secrets/model.key"],
                          read_set, prepared_at="2026-01-01T00:00:00Z")
        document = json.loads((self.root / project.task_manifest_rel).read_text(encoding="utf-8"))
        document["allowed_write_paths"].append(PACKAGE + "/inputs/AGENTS.md")
        write_json(self.root, project.task_manifest_rel, document)
        with self.assertRaisesRegex(PackageError, "package path"):
            build_package(self.root, project.task_id, ROUND, project.inputs,
                          read_set, prepared_at="2026-01-01T00:00:00Z")

    def test_unagreed_consultation_and_undeclared_input_are_rejected(self) -> None:
        project = self.project(consultation_agreed=False)
        project.write_route(execution="approved")
        with self.assertRaisesRegex(PackageError, "not agreed"):
            project.build_package()
        agreed = self.project()
        agreed.write_route(execution="approved")
        write_text(self.root, "docs/extra.md", "extra")
        read_set = [agreed.task_doc_rel, agreed.task_manifest_rel, agreed.instruction_rel]
        with self.assertRaisesRegex(PackageError, "inventory differs"):
            build_package(agreed.root, agreed.task_id, ROUND, agreed.inputs + ["docs/extra.md"],
                          read_set, prepared_at="2026-01-01T00:00:00Z")

    def test_input_inventory_order_is_bound(self) -> None:
        project = self.project()
        project.write_route(execution="approved")
        read_set = [project.task_doc_rel, project.task_manifest_rel, project.instruction_rel]
        with self.assertRaisesRegex(PackageError, "inventory differs"):
            build_package(project.root, project.task_id, ROUND, list(reversed(project.inputs)),
                          read_set, prepared_at="2026-01-01T00:00:00Z")

    def test_dispatch_must_bind_exact_manifest_hash(self) -> None:
        project = self.project()
        project.write_route(execution="approved")
        project.build_package()
        write_text(self.root, common.EVENT_LOG_PATH, "")
        with self.assertRaisesRegex(PackageError, "dispatch event"):
            verify_package(project.root, project.manifest_rel, require_dispatch=True)
        digest = verify_package(project.root, project.manifest_rel)["manifest_sha256"]
        event = {"event_type": "task_dispatched", "task_id": TASK, "round_id": ROUND,
                 "artifact_hashes": {project.manifest_rel: digest}}
        write_text(self.root, common.EVENT_LOG_PATH, json.dumps(event) + "\n")
        self.assertEqual(verify_package(project.root, project.manifest_rel,
                                        require_dispatch=True)["inputs"], len(project.inputs))
        write_text(self.root, common.EVENT_LOG_PATH,
                   json.dumps({**event, "artifact_hashes": {project.manifest_rel: "0" * 64}}) + "\n")
        with self.assertRaisesRegex(PackageError, "dispatch event"):
            verify_package(project.root, project.manifest_rel, require_dispatch=True)

    def test_cli_verification_is_read_only(self) -> None:
        project = self.approved_project()
        before = self.fingerprint()
        self.assertEqual(package_main(["--root", str(self.root), "--verify",
                                       project.manifest_rel, "--check-route"]), 0)
        self.assertEqual(self.fingerprint(), before)

    def test_project_and_scope_helpers_accept_and_reject_the_same_round(self) -> None:
        project = self.approved_project()
        context = Context(self.root)
        rounds = _check_round_manifests(context, {}, {"round_manifest": project.manifest_rel})
        self.assertEqual(context.issues, [])
        self.assertEqual(len(rounds), 1)
        self.assertIs(rounds[0]["v2"], True)
        self.assertEqual(_check_current_round_bytes(
            self.root, project.task_manifest_rel, project.manifest_rel, TASK), [])
        write_text(self.root, PACKAGE + "/inputs/AGENTS.md", "changed")
        context = Context(self.root)
        _check_round_manifests(context, {}, {"round_manifest": project.manifest_rel})
        self.assertIn("PROJECT_ROUND_PACKAGE_INVALID", {issue.code for issue in context.issues})
        self.assertIn("SCOPE_ROUND_PACKAGE_MISMATCH", {
            issue.code for issue in _check_current_round_bytes(
                self.root, project.task_manifest_rel, project.manifest_rel, TASK)})

    def test_package_cannot_include_itself_as_an_input(self) -> None:
        project = self.project()
        project.write_route(execution="approved")
        read_set = [project.task_doc_rel, project.task_manifest_rel, project.instruction_rel]
        with self.assertRaisesRegex(PackageError, "cannot include itself"):
            build_package(self.root, project.task_id, ROUND,
                          project.inputs + [PACKAGE + "/round-manifest.json"],
                          read_set, prepared_at="2026-01-01T00:00:00Z")

    def test_protected_package_glob_handles_middle_and_trailing_double_star(self) -> None:
        pattern = "task_interactions/**/package/**"
        for matcher in (project_matches, scope_matches):
            self.assertTrue(matcher("task_interactions/T-01/round-001/package/inputs/AGENTS.md",
                                    pattern))
            self.assertTrue(matcher("task_interactions/T-01/round-001/package/round-manifest.json",
                                    pattern))
            self.assertFalse(matcher("task_interactions/T-01/round-001/completion-report.yaml",
                                     pattern))

    def test_package_report_path_is_exact_current_round(self) -> None:
        project = self.approved_project()
        document = json.loads((self.root / PACKAGE / "round-manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(document["completion_report_path"], project.report_rel)
        self.assertNotIn("package/", document["completion_report_path"])


if __name__ == "__main__":
    unittest.main()
