"""Exact scope, baseline-coverage and durable-storage preflight.

Reads a complete pre-implementation baseline inventory plus the exact task
manifest and compares the candidate tree against it:

* every baseline file must still exist with identical bytes (no deletion);
* every addition or modification must be an exact authorized path;
* renames are detected as deletion plus addition and fail;
* traversal, absolute paths, wildcard authorization, case/Unicode collisions,
  symlinks/reparse points/junctions and report paths from other rounds are
  rejected;
* declared exclusions are specific and independently validated (content-
  addressed objects, runtime containers, publication outputs);
* the current round package bytes are re-verified before authorization.

The checker is read-only.  Exit codes: 0 pass, 1 contract violation, 2 unable.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any, Mapping

from . import common
from . import event_check
from . import v2_review  # noqa: F401  (kept importable for project integration)
from .v2_package import PackageError, verify_package

_matches_scope = common.matches_scope

# Mutable surfaces owned by the Task Steward rather than the implementation.
STEWARD_LEDGER_SURFACES = {
    common.LIVE_LEDGER_PATH,
    "tasks/CURRENT_TASK.md",
    *common.VIEW_OUTPUTS,
}
STEWARD_ADDITION_PREFIXES = (
    "artifacts/verification/",
    "artifacts/dispatch/",
    "artifacts/storage/",
    "artifacts/events/baselines/",
)


def _check_current_round_bytes(root: Path, manifest_path: str, manifest_rel: str,
                               task_id: str) -> list[common.Issue]:
    """Verify the current round package manifest and its frozen member bytes."""
    issues: list[common.Issue] = []
    root = Path(root)
    try:
        path = common.safe_join(root, manifest_path, must_exist=True, must_be_file=True)
        doc = common.read_json_strict(path)
    except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
        return [common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_path,
                             f"task manifest is unreadable: {exc}", "task_manifest")]
    if not isinstance(doc, Mapping):
        return [common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_path,
                             "task manifest must be an object", "task_manifest")]
    if doc.get("task_id") != task_id:
        issues.append(common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_path,
                                   "task manifest task_id disagrees", "task_identity"))
    if doc.get("round_manifest_path") != manifest_rel:
        issues.append(common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_path,
                                   "task manifest does not point at the current round manifest",
                                   "round_identity"))
    round_id = doc.get("round_id")
    if not common.valid_round_id(round_id):
        issues.append(common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_path,
                                   "task manifest has an invalid round_id", "round_identity"))
    report_rel = f"task_interactions/{task_id}/{round_id}/completion-report.yaml" \
        if common.valid_round_id(round_id) else None
    allowed = doc.get("allowed_write_paths")
    if report_rel is None or not isinstance(allowed, list) or report_rel not in allowed:
        issues.append(common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_path,
                                   "task manifest does not exactly authorize the round report",
                                   "report_authorization"))
    for rel in allowed if isinstance(allowed, list) else []:
        if isinstance(rel, str) and rel.startswith("task_interactions/") and "/package/" in rel:
            issues.append(common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_path,
                                       "package path is authorized for writing", "package_write"))
    try:
        verify_package(root, manifest_rel)
    except (PackageError, OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(common.Issue("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_rel,
                                   f"round package bytes failed verification: {exc}", "package"))
    return issues


def _validate_manifest(root: Path, manifest_rel: str, baseline_rel: str,
                       issues: list[common.Issue]) -> dict[str, Any] | None:
    try:
        path = common.safe_join(root, manifest_rel, must_exist=True, must_be_file=True)
        doc = common.read_json_strict(path)
    except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(common.Issue("SCOPE_DENIED", manifest_rel,
                                   f"task manifest is unreadable: {exc}", "manifest"))
        return None
    if not isinstance(doc, dict):
        issues.append(common.Issue("SCOPE_DENIED", manifest_rel,
                                   "task manifest must be an object", "manifest"))
        return None
    task_id = doc.get("task_id")
    round_id = doc.get("round_id")
    if not common.valid_task_id(task_id):
        issues.append(common.Issue("ROUND_IDENTITY", manifest_rel, "invalid task_id", "manifest"))
    if not common.valid_round_id(round_id):
        issues.append(common.Issue("ROUND_IDENTITY", manifest_rel, "invalid round_id", "manifest"))
    if isinstance(task_id, str) and common.valid_task_id(task_id) and manifest_rel != f"tasks/active/{task_id}.task.json":
        issues.append(common.Issue("ROUND_IDENTITY", manifest_rel,
                                   "task manifest path disagrees with its task ID", "manifest"))
    declared_baseline = doc.get("baseline_inventory")
    if isinstance(declared_baseline, str) and declared_baseline != baseline_rel:
        issues.append(common.Issue("BASELINE_MISSING", manifest_rel,
                                   "the supplied baseline is not the declared round baseline",
                                   "baseline_mismatch"))
    elif not isinstance(declared_baseline, str):
        issues.append(common.Issue("BASELINE_MISSING", manifest_rel,
                                   "task manifest does not declare its baseline", "baseline"))
    allowed = doc.get("allowed_write_paths")
    if not isinstance(allowed, list) or not allowed:
        issues.append(common.Issue("SCOPE_DENIED", manifest_rel,
                                   "task manifest has no allowed_write_paths", "allowed"))
        allowed = []
    expected_report = f"task_interactions/{task_id}/{round_id}/completion-report.yaml" \
        if isinstance(task_id, str) and isinstance(round_id, str) else None
    if doc.get("completion_report_path") != expected_report:
        issues.append(common.Issue("ROUND_IDENTITY", manifest_rel,
                                   "completion report path disagrees with task/round", "report"))
    for rel in allowed:
        try:
            common.validate_relpath(rel)
        except common.PathSafetyError as exc:
            issues.append(common.Issue("PATH_UNSAFE", manifest_rel,
                                       f"authorized path is unsafe: {exc}", "allowed"))
            continue
        if common.contains_glob(rel):
            issues.append(common.Issue("SCOPE_DENIED", manifest_rel,
                                       f"wildcard authorization is forbidden: {rel}", "allowed"))
        if rel.startswith("task_interactions/") and "/package/" in rel:
            issues.append(common.Issue("SCOPE_DENIED", manifest_rel,
                                       f"package path is authorized for writing: {rel}", "package_write"))
    if expected_report and expected_report not in allowed:
        issues.append(common.Issue("SCOPE_DENIED", manifest_rel,
                                   "completion report is not exactly authorized", "report"))
    doc["_allowed"] = [rel for rel in allowed if isinstance(rel, str)]
    return doc


def _validate_exclusions(root: Path, exclusions: list[Any], baseline_rel: str,
                         issues: list[common.Issue], coverage: dict[str, Any]) -> None:
    for exclusion in exclusions:
        if not isinstance(exclusion, Mapping):
            issues.append(common.Issue("SCOPE_DENIED", baseline_rel,
                                       "invalid exclusion declaration", "exclusion"))
            continue
        rel = exclusion.get("path")
        kind = exclusion.get("kind")
        if not isinstance(rel, str) or not isinstance(kind, str) or not isinstance(
                exclusion.get("validation"), str):
            issues.append(common.Issue("SCOPE_DENIED", baseline_rel,
                                       "exclusion lacks a path, kind and validation", "exclusion"))
            continue
        target = rel.rstrip("/")
        try:
            common.validate_relpath(target)
        except common.PathSafetyError as exc:
            issues.append(common.Issue("PATH_UNSAFE", baseline_rel,
                                       f"exclusion path is unsafe: {exc}", "exclusion"))
            continue
        path = root / Path(*target.split("/"))
        if kind in ("runtime_container", "content_addressed_directory"):
            if path.exists() and (common.is_reparse(path) or not path.is_dir()):
                issues.append(common.Issue("PATH_UNSAFE", baseline_rel,
                                           f"excluded directory is a link or not a directory: {target}",
                                           "exclusion"))
            if kind == "content_addressed_directory" and path.is_dir():
                verified = 0
                for item in sorted(path.iterdir()):
                    if not item.is_file():
                        issues.append(common.Issue("STORAGE_INCOMPLETE", baseline_rel,
                                                   f"object store contains a non-file entry: {item.name}",
                                                   "object_store"))
                        continue
                    if not common.valid_sha256(item.name):
                        issues.append(common.Issue("BASELINE_MISSING", baseline_rel,
                                                   f"object filename is not a SHA-256: {item.name}",
                                                   "object_name"))
                        continue
                    if common.sha256_file(item) != item.name:
                        issues.append(common.Issue("BASELINE_MISSING", baseline_rel,
                                                   f"content-addressed object is tampered: {item.name}",
                                                   "tampered_object"))
                        continue
                    verified += 1
                coverage["objects_verified"] = verified
        elif kind == "publication_output":
            if target == baseline_rel:
                continue
            if path.exists():
                if common.is_reparse(path) or not path.is_file():
                    issues.append(common.Issue("PATH_UNSAFE", baseline_rel,
                                               f"publication output is a link or not a file: {target}",
                                               "exclusion"))
                elif path.stat().st_size == 0:
                    issues.append(common.Issue("STORAGE_INCOMPLETE", baseline_rel,
                                               f"publication output is empty: {target}", "exclusion"))
        else:
            issues.append(common.Issue("SCOPE_DENIED", baseline_rel,
                                       f"unknown exclusion kind {kind!r}", "exclusion"))
    coverage["exclusions"] = len(exclusions)


def _report_paths(paths: list[str]) -> list[str]:
    result = []
    for rel in paths:
        parts = rel.split("/")
        if (len(parts) == 4 and parts[0] == "task_interactions"
                and parts[3] == "completion-report.yaml"):
            result.append(rel)
    return result


def analyze(root: Path, baseline_rel: str, manifest_rel: str) -> common.Result:
    root = Path(root)
    result = common.Result("scope_check", "execution")
    try:
        common.validate_relpath(baseline_rel)
        common.validate_relpath(manifest_rel)
    except common.PathSafetyError as exc:
        result.add("PATH_UNSAFE", None, str(exc), "input_path")
        result.unable = True
        return result
    baseline, baseline_issues = common.validate_baseline_inventory(root, baseline_rel)
    result.extend(baseline_issues)
    if baseline is None:
        result.unable = True
        return result
    manifest = _validate_manifest(root, manifest_rel, baseline_rel, result.issues)
    if manifest is None:
        result.unable = True
        return result
    round_rel = manifest.get("round_manifest_path")
    if isinstance(round_rel, str):
        result.extend(_check_current_round_bytes(
            root, manifest_rel, round_rel, str(manifest.get("task_id"))))
    else:
        result.add("SCOPE_ROUND_PACKAGE_MISMATCH", manifest_rel,
                   "task manifest does not declare a round manifest", "round_identity")
    receipt_rel = manifest.get("storage_receipt")
    if isinstance(receipt_rel, str):
        _, storage_issues, storage_coverage = common.validate_storage_receipt(
            root, receipt_rel, expected_task=str(manifest.get("task_id")),
            expected_round=str(manifest.get("round_id")),
            completion_report_rel=manifest.get("completion_report_path"))
        result.extend(storage_issues)
        result.coverage["storage"] = storage_coverage
    allowed = manifest["_allowed"]
    exclusions = [entry.get("path") if isinstance(entry, dict) else None
                  for entry in baseline.get("exclusions", [])]
    exclusion_paths = [path for path in exclusions if isinstance(path, str)]
    _validate_exclusions(root, baseline.get("exclusions", []), baseline_rel,
                         result.issues, result.coverage)
    actual, walk_issues = common.walk_project(root, exclusion_paths)
    result.extend(walk_issues)
    collisions = common.casefold_collisions(actual)
    for first, second in collisions:
        result.add("PATH_UNSAFE", second, f"case/Unicode collision with {first}", "collision")
    baseline_entries: dict[str, Mapping[str, Any]] = {}
    for entry in baseline["entries"]:
        if isinstance(entry, dict) and isinstance(entry.get("path"), str):
            baseline_entries[entry["path"]] = entry
    actual_rel = {rel.casefold(): rel for rel in actual}
    added: list[str] = []
    missing: list[str] = []
    modified: list[str] = []
    authorized_additions: list[str] = []
    authorized_modifications: list[str] = []
    steward_added: list[str] = []
    steward_modified: list[str] = []
    for rel, entry in baseline_entries.items():
        path = actual.get(rel)
        if path is None:
            missing.append(rel)
            result.add("SCOPE_DENIED", rel,
                       "baseline file was deleted or renamed (rename is delete+add)", "deleted")
            continue
        try:
            raw = path.read_bytes()
        except OSError as exc:
            result.add("SCOPE_DENIED", rel, f"file became unreadable: {exc}", "unreadable")
            continue
        if len(raw) != entry.get("bytes") or common.sha256_bytes(raw) != entry.get("sha256"):
            modified.append(rel)
            if common.in_scope(rel, allowed):
                authorized_modifications.append(rel)
            elif rel in STEWARD_LEDGER_SURFACES:
                steward_modified.append(rel)
            else:
                result.add("SCOPE_DENIED", rel,
                           "file content differs from the complete baseline without exact authorization",
                           "modified")
    for rel in sorted(actual):
        if rel in baseline_entries:
            continue
        added.append(rel)
        try:
            common.validate_relpath(rel)
        except common.PathSafetyError as exc:
            result.add("PATH_UNSAFE", rel, str(exc), "added_path")
            continue
        if rel.casefold() in {key for key in (path.casefold() for path in baseline_entries)}:
            result.add("SCOPE_DENIED", rel,
                       "addition collides with a baseline path by case/Unicode folding", "collision")
            continue
        if common.in_scope(rel, allowed):
            authorized_additions.append(rel)
        elif rel.startswith(STEWARD_ADDITION_PREFIXES):
            steward_added.append(rel)
        else:
            result.add("SCOPE_DENIED", rel,
                       "addition is not an exact authorized path", "unauthorized_add")
    report_allowed = manifest.get("completion_report_path")
    for rel in _report_paths(actual):
        if rel != report_allowed and rel not in baseline_entries:
            result.add("SCOPE_DENIED", rel,
                       "completion report belongs to another task/round", "report_round")
    renamed: list[tuple[str, str]] = []
    hashes_missing = {rel: baseline_entries[rel].get("sha256") for rel in missing}
    for rel in added:
        try:
            digest = common.sha256_file(actual[rel])
        except OSError:
            continue
        for old, old_digest in hashes_missing.items():
            if digest == old_digest:
                renamed.append((old, rel))
    for old, new in renamed:
        result.add("SCOPE_DENIED", new,
                   f"rename detected as delete+add from {old}", "rename")
    if steward_modified or steward_added:
        view_changes = [rel for rel in steward_modified if rel in common.VIEW_OUTPUTS]
        ledger_changes = [rel for rel in steward_modified if rel == common.LIVE_LEDGER_PATH]
        route_changes = [rel for rel in steward_modified if rel == "tasks/CURRENT_TASK.md"]
        other_modified = [rel for rel in steward_modified
                          if rel not in view_changes and rel not in ledger_changes
                          and rel not in route_changes]
        for rel in other_modified:
            result.add("SCOPE_DENIED", rel,
                       "unattributed Steward-owned modification", "steward_unattributed")
        if view_changes:
            try:
                rendered = v2_review.render_views(root)
            except (OSError, v2_review.ViewError) as exc:
                for rel in view_changes:
                    result.add("SCOPE_DENIED", rel,
                               f"generated view cannot be reproduced: {exc}", "view_content")
            else:
                for rel in view_changes:
                    expected = rendered.get(rel)
                    if expected is None or actual[rel].read_bytes() != expected:
                        result.add("SCOPE_DENIED", rel,
                                   "view bytes are not the deterministic renderer output",
                                   "view_content")
        if ledger_changes or route_changes or steward_added:
            event_result = event_check.analyze(root)
            events, _, _ = event_check.load_events(root)
            bound_paths: dict[str, str] = {}
            ledger_hashes: set[str] = set()
            route_hashes: set[str] = set()
            evidence_files: dict[str, str] = {}
            for event in events:
                hashes = event.get("artifact_hashes")
                if isinstance(hashes, Mapping):
                    for artifact_rel, artifact_hash in hashes.items():
                        if isinstance(artifact_rel, str) and isinstance(artifact_hash, str):
                            bound_paths[artifact_rel] = artifact_hash
                            if artifact_rel.endswith("/DEVELOPMENT_STATUS.json"):
                                ledger_hashes.add(artifact_hash)
                    route_hash = hashes.get("tasks/CURRENT_TASK.md")
                    if isinstance(route_hash, str):
                        route_hashes.add(route_hash)
                    for artifact_rel, artifact_hash in hashes.items():
                        if not isinstance(artifact_rel, str) or not isinstance(artifact_hash, str):
                            continue
                        if (artifact_rel.startswith("artifacts/events/baselines/")
                                and artifact_rel.endswith("evidence-index.json")):
                            try:
                                index_doc = common.read_json_strict(
                                    root / Path(*artifact_rel.split("/")))
                            except (OSError, UnicodeDecodeError, ValueError):
                                continue
                            files_map = index_doc.get("files") if isinstance(
                                index_doc, Mapping) else None
                            if isinstance(files_map, Mapping):
                                for indexed_path, indexed_digest in files_map.items():
                                    if (isinstance(indexed_path, str)
                                            and isinstance(indexed_digest, str)
                                            and indexed_path.startswith("artifacts/verification/")):
                                        evidence_files[indexed_path] = indexed_digest
                            continue
                        if not (artifact_rel.startswith("artifacts/verification/")
                                and artifact_rel.endswith(".json")):
                            continue
                        try:
                            evidence_doc = common.read_json_strict(
                                root / Path(*artifact_rel.split("/")))
                        except (OSError, UnicodeDecodeError, ValueError):
                            continue
                        if not isinstance(evidence_doc, Mapping):
                            continue
                        base = Path(*artifact_rel.split("/")).parent
                        inventory_name = (evidence_doc.get("candidate_inventory")
                                          or evidence_doc.get("candidate_inventory_path"))
                        inventory_hash = (evidence_doc.get("candidate_inventory_file_sha256")
                                          or evidence_doc.get("candidate_inventory_sha256"))
                        if isinstance(inventory_name, str) and isinstance(inventory_hash, str):
                            inventory_path = base / Path(*inventory_name.split("/"))
                            evidence_files[inventory_path.as_posix()] = inventory_hash
                            try:
                                candidate_inventory = common.read_json_strict(
                                    root / inventory_path)
                            except (OSError, UnicodeDecodeError, ValueError):
                                candidate_inventory = None
                            if isinstance(candidate_inventory, Mapping):
                                snapshot_root = candidate_inventory.get("snapshot_root")
                                entries = candidate_inventory.get("entries")
                                if isinstance(snapshot_root, str) and isinstance(entries, list):
                                    snapshot_dir = inventory_path.parent / Path(
                                        *snapshot_root.split("/"))
                                    for entry in entries:
                                        if isinstance(entry, Mapping) and isinstance(
                                                entry.get("path"), str) and isinstance(
                                                entry.get("sha256"), str):
                                            evidence_files[(snapshot_dir / Path(
                                                *entry["path"].split("/"))).as_posix()] = \
                                                entry["sha256"]
                        for command in evidence_doc.get("commands", []) if isinstance(
                                evidence_doc.get("commands"), list) else []:
                            if not isinstance(command, Mapping):
                                continue
                            for field in ("stdout", "stderr"):
                                value, digest = event_check._evidence_output(command, field)
                                if isinstance(value, str) and isinstance(digest, str):
                                    evidence_files[(base / Path(*value.split("/"))).as_posix()] = digest
            for event in events:
                hashes = event.get("artifact_hashes")
                if not isinstance(hashes, Mapping):
                    continue
                for artifact_rel, artifact_hash in hashes.items():
                    if not (isinstance(artifact_rel, str) and isinstance(artifact_hash, str)
                            and artifact_rel.endswith(".json")):
                        continue
                    try:
                        evidence_doc = common.read_json_strict(
                            root / Path(*artifact_rel.split("/")))
                    except (OSError, UnicodeDecodeError, ValueError):
                        continue
                    if not isinstance(evidence_doc, Mapping):
                        continue
                    base = Path(*artifact_rel.split("/")).parent
                    document_type = evidence_doc.get("document_type")
                    if document_type == "raw_object_index_v2":
                        for item in evidence_doc.get("objects", []) if isinstance(
                                evidence_doc.get("objects"), list) else []:
                            if isinstance(item, Mapping) and isinstance(
                                    item.get("object_path"), str) and isinstance(
                                    item.get("sha256"), str):
                                evidence_files[(base / Path(
                                    *item["object_path"].split("/"))).as_posix()] = item["sha256"]
                    elif document_type == "runtime_receipt_v2":
                        value = evidence_doc.get("raw_probe_output_path")
                        digest = evidence_doc.get("raw_probe_output_sha256")
                        if isinstance(value, str) and isinstance(digest, str):
                            evidence_files[(base / Path(*value.split("/"))).as_posix()] = digest
                    elif document_type == "command_receipt_v2":
                        for field in ("stdout", "stderr"):
                            value = evidence_doc.get(field + "_path")
                            digest = evidence_doc.get(field + "_sha256")
                            if isinstance(value, str) and isinstance(digest, str):
                                evidence_files[(base / Path(*value.split("/"))).as_posix()] = digest
            for receipt_path in (root / "artifacts" / "dispatch").glob("*.json"):
                try:
                    receipt = common.read_json_strict(receipt_path)
                except (OSError, UnicodeDecodeError, ValueError):
                    continue
                if not isinstance(receipt, Mapping):
                    continue
                if receipt.get("task_id") == manifest.get("task_id") and \
                        receipt.get("round_id") == manifest.get("round_id") and \
                        isinstance(receipt.get("route_sha256"), str):
                    route_hashes.add(receipt["route_sha256"])
            current_round = str(manifest.get("round_id"))
            current_task = str(manifest.get("task_id"))
            current_snapshot = root / "task_interactions" / current_task / current_round \
                / "package" / "inputs" / "tasks" / "CURRENT_TASK.md"
            if current_snapshot.is_file():
                try:
                    route_hashes.add(common.sha256_file(current_snapshot))
                except OSError:
                    pass
            if event_result.issues or event_result.unable:
                for rel in ledger_changes + route_changes + steward_added:
                    result.add("SCOPE_DENIED", rel,
                               "mutable Steward surface changed but the event chain does not validate it",
                               "steward_unvalidated")
            else:
                for rel in ledger_changes:
                    try:
                        digest = common.sha256_file(actual[rel])
                    except OSError:
                        digest = None
                    if digest not in ledger_hashes:
                        result.add("SCOPE_DENIED", rel,
                                   "ledger bytes are not bound by an immutable ledger snapshot in "
                                   "the accepted event chain; an unrelated field mutation is not "
                                   "attributable", "ledger_unattributed")
                for rel in route_changes:
                    try:
                        digest = common.sha256_file(actual[rel])
                    except OSError:
                        digest = None
                    if digest not in route_hashes:
                        result.add("SCOPE_DENIED", rel,
                                   "route bytes are not bound by a release receipt or frozen package "
                                   "snapshot", "route_unattributed")
                for rel in steward_added:
                    try:
                        digest = common.sha256_file(actual[rel])
                    except OSError:
                        digest = None
                    if bound_paths.get(rel) != digest and evidence_files.get(rel) != digest:
                        result.add("SCOPE_DENIED", rel,
                                   "Steward-owned addition is not bound at this exact path by an "
                                   "accepted event or referenced evidence document",
                                   "steward_unbound")
    result.coverage.update({
        "steward_ledger_changes": sorted(steward_modified),
        "steward_bound_additions": sorted(steward_added),
    })
    result.coverage.update({
        "baseline_entries": len(baseline_entries),
        "actual_files": len(actual),
        "added": len(added),
        "authorized_additions": len(authorized_additions),
        "modified": len(modified),
        "authorized_modifications": len(authorized_modifications),
        "deleted": len(missing),
        "renamed": len(renamed),
        "report_path_allowed": report_allowed,
        "allowed_paths": len(allowed),
    })
    result.limit("Scope checking detects changes after capture; it is not an OS write barrier "
                 "and cannot prove who made a change.")
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--baseline", required=True, metavar="INVENTORY")
    parser.add_argument("--manifest", required=True, metavar="TASK_MANIFEST")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    result = analyze(args.root, args.baseline, args.manifest)
    print(json.dumps(result.payload(), ensure_ascii=False))
    return result.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
