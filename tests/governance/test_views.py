"""REQ-04: deterministic derived views and read-only stale detection."""

from __future__ import annotations

import json
import unittest

from fixtures import ScratchCase, write_json, write_text
from governance import v2_review
from governance.v2_review import ViewError, check_views, main as review_main, render_views, write_views


class ViewTests(ScratchCase):
    def project(self):
        return super().project()

    def test_render_is_deterministic_and_check_is_read_only(self) -> None:
        project = self.project()
        project.write_views()
        before = self.fingerprint()
        first = render_views(self.root)
        self.assertEqual(first, render_views(self.root))
        self.assertIn(b"sha256=", first["TASK_CATALOG.md"])
        self.assertEqual(check_views(self.root), [])
        self.assertEqual(self.fingerprint(), before)
        self.assertEqual(write_views(self.root), [])
        self.assertEqual(self.fingerprint(), before)

    def test_cli_check_does_not_write_and_write_repairs(self) -> None:
        project = self.project()
        write_text(self.root, "TASK_CATALOG.md", "# stale\n")
        before = self.fingerprint()
        self.assertEqual(review_main(["--root", str(self.root), "--check", "--json"]), 1)
        self.assertEqual(self.fingerprint(), before)
        self.assertEqual(review_main(["--root", str(self.root), "--write", "--json"]), 0)
        after = self.fingerprint()
        self.assertEqual(review_main(["--root", str(self.root), "--check", "--json"]), 0)
        self.assertEqual(self.fingerprint(), after)

    def test_stale_manual_edit_missing_and_source_change(self) -> None:
        project = self.project()
        write_views(self.root)
        write_text(self.root, "TASK_CATALOG.md", "# forged stronger claim\n")
        self.assertEqual(check_views(self.root), ["TASK_CATALOG.md"])
        write_views(self.root)
        (self.root / "TRACEABILITY_MATRIX.md").unlink()
        self.assertIn("TRACEABILITY_MATRIX.md", check_views(self.root))
        project.write_status(consultation="agreed", execution="approved", round_id="round-001",
                             allowed=project.allowed, task_manifest=project.task_manifest_rel,
                             task_doc=project.task_doc_rel,
                             consultation_ref=project.consultation_rel)
        self.assertEqual(set(check_views(self.root)), set(v2_review.VIEW_NAMES))

    def test_output_escape_wrong_mapping_and_malformed_sources_fail(self) -> None:
        project = self.project()
        original = (self.root / "review-views.json").read_text(encoding="utf-8")
        config = json.loads(original)
        config["views"][0]["output"] = "../escape.md"
        write_json(self.root, "review-views.json", config)
        with self.assertRaises(ViewError):
            render_views(self.root)
        write_text(self.root, "review-views.json", original)
        write_json(self.root, "PROJECT_GOALS.json", {"goals": "not-an-array"})
        with self.assertRaisesRegex(ViewError, "goals must be an array"):
            render_views(self.root)
        write_json(self.root, "PROJECT_GOALS.json", {"goals": []})
        write_text(self.root, "review-views.json", "{}")
        with self.assertRaises(ViewError):
            render_views(self.root)

    def test_symlink_output_is_rejected_when_supported(self) -> None:
        project = self.project()
        try:
            (self.root / "TASK_CATALOG.md").symlink_to(self.root / "PROJECT_GOALS.json")
        except (OSError, NotImplementedError):
            self.skipTest("this Windows account cannot create symbolic links")
        with self.assertRaisesRegex(ViewError, "symlink"):
            check_views(self.root)


if __name__ == "__main__":
    unittest.main()
