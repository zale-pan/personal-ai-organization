"""Append-only event, hash-chain, temporal witness and dispatch validation.

Implements EVENT_LOG_PROTOCOL.md and CONSULTATION_WITNESS_RULES.md offline:

* strict JSON lines, unique event IDs, monotonic sequences, RFC 3339 UTC times;
* RFC 8785 JCS event hashes and the complete ``previous_event_hash`` chain;
* artifact references to immutable snapshots only (never the live ledger or
  generated views, never the event log itself);
* the exact-predecessor consultation witness algorithm (latest eligible earlier
  position, same-position conflict fails in both orderings, no future or
  live-ledger evidence);
* approval != dispatch, current-round manifest-hash dispatch binding, release
  and storage receipt verification, and final ledger reconciliation;
* independent evidence for submission and verification.

The checker is read-only and never appends, edits or deletes an event.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path
from typing import Any, Mapping

from . import common
from .v2_package import PackageError, verify_package

_PYTHON_EXECUTABLE = re.compile(r"^(python(?:\d+(?:\.\d+)*)?|py)(?:\.exe)?$")
_NODE_EXECUTABLE = re.compile(r"^node(?:\.exe)?$")
_CANDIDATE_INVENTORY_VERSION = "1.0.0"
_EVIDENCE_BINDING_VERSION = "2.0.0"
_CAPTURE_SCOPE_VERSION = "P0-CANDIDATE-V2"
_ALLOWED_RUNTIME_IDS = {"python-cpython", "python", "cpython", "node", "nodejs"}


def _runtime_id_allowed(value: Any) -> bool:
    return isinstance(value, str) and (
        value in _ALLOWED_RUNTIME_IDS or value.startswith("python-cpython-")
        or value.startswith("node-"))


def _normalized_path(value: str) -> str:
    return os.path.normcase(os.path.normpath(os.path.abspath(value.replace("\\", "/"))))


ALLOWED_ARTIFACT_NAMES = ("DEVELOPMENT_STATUS.json",)


def load_events(root: Path) -> tuple[list[dict[str, Any]], bytes, list[common.Issue]]:
    """Read and strictly parse the append-only log without modifying it."""
    root = Path(root)
    path = root / common.EVENT_LOG_PATH
    issues: list[common.Issue] = []
    if not path.is_file():
        return [], b"", [common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                      "governance event log is missing", "event_log_missing")]
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        return [], raw, [common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                      f"event log is not UTF-8: {exc}", "encoding")]
    events: list[dict[str, Any]] = []
    for number, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"blank line at record {number}", "blank_line"))
            continue
        try:
            event = common.loads_strict(line)
        except ValueError as exc:
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"invalid JSON at record {number}: {exc}", "malformed_json"))
            continue
        if not isinstance(event, dict):
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"record {number} is not an object", "malformed_event"))
            continue
        events.append(event)
    return events, raw, issues


class _State:
    def __init__(self) -> None:
        self.exec_state: dict[str, str] = {}
        self.consult_agreed: dict[str, int] = {}
        self.last_consult: dict[str, tuple[int, str]] = {}
        self.last_exec: dict[str, tuple[int, str]] = {}
        self.last_dispatch: dict[str, tuple[int, str]] = {}
        self.dispatch_events: dict[tuple[str, str], dict[str, Any]] = {}
        self.superseded: dict[str, set[str]] = {}
        self.submitted: set[tuple[str, str]] = set()
        self.verified: set[tuple[str, str]] = set()
        self.submissions: dict[tuple[str, str], dict[str, Any]] = {}


def _artifact_allowed(rel: str) -> bool:
    if rel == common.EVENT_LOG_PATH:
        return False
    if rel == common.LIVE_LEDGER_PATH:
        return False
    if rel in common.VIEW_OUTPUTS:
        return False
    if rel.startswith(".agent-local/"):
        return False
    return True


def _validate_artifacts(root: Path, event: Mapping[str, Any], issues: list[common.Issue],
                        cache: dict[str, str | None]) -> dict[str, str]:
    hashes = event.get("artifact_hashes")
    if not isinstance(hashes, Mapping):
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"event {event.get('event_id')} has no artifact_hashes",
                                   "artifacts"))
        return {}
    result: dict[str, str] = {}
    for rel, digest in hashes.items():
        try:
            common.validate_relpath(rel)
        except common.PathSafetyError as exc:
            issues.append(common.Issue("PATH_UNSAFE", str(rel), str(exc), "artifact_path"))
            continue
        if not isinstance(digest, str) or not common.valid_sha256(digest):
            issues.append(common.Issue("EVENT_CHAIN", rel, "artifact hash is not a lowercase SHA-256",
                                       "artifact_hash"))
            continue
        if not _artifact_allowed(rel):
            issues.append(common.Issue("EVENT_CHAIN", rel,
                                       "artifact reference points at a mutable or circular surface",
                                       "artifact_surface"))
            continue
        if rel not in cache:
            path = root / Path(*rel.split("/"))
            try:
                if not path.is_file():
                    cache[rel] = None
                else:
                    cache[rel] = common.sha256_file(path)
            except OSError:
                cache[rel] = None
        actual = cache[rel]
        if actual is None:
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "referenced immutable artifact is missing or unreadable",
                                       "artifact_missing"))
            continue
        if actual != digest:
            issues.append(common.Issue("EVENT_CHAIN", rel,
                                       "referenced artifact does not match its recorded hash",
                                       "artifact_mismatch"))
            continue
        result[rel] = digest
    return result


def _validate_event_fields(event: Mapping[str, Any], index: int, issues: list[common.Issue],
                           digest_cache: dict[str, str | None], root: Path,
                           event_ids: set[str]) -> None:
    event_id = event.get("event_id")
    if not common.valid_event_id(event_id):
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} has an invalid event_id", "event_id"))
    elif event_id in event_ids:
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"duplicate event_id: {event_id}", "duplicate_event_id"))
    else:
        event_ids.add(str(event_id))
    if event.get("schema_version") != "0.1.0":
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} has an unsupported schema_version", "schema"))
    if event.get("canonicalization") not in (None, "rfc8785-jcs"):
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} declares a non-JCS canonicalization", "schema"))
    if event.get("hash_algorithm") not in (None, "sha256"):
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} declares a non-SHA-256 hash", "schema"))
    sequence = event.get("sequence")
    if isinstance(sequence, bool) or not isinstance(sequence, int) or sequence != index:
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} has a non-monotonic sequence", "sequence"))
    if event.get("event_type") not in common.EVENT_TYPES:
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} has an unknown event_type", "event_type"))
    if not common.valid_timestamp(event.get("occurred_at")):
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} has a non-RFC3339/UTC timestamp", "timestamp"))
    actor = event.get("actor_role")
    if actor not in common.ACTOR_ROLES:
        issues.append(common.Issue("ROLE_DENIED", common.EVENT_LOG_PATH,
                                   f"record {index} has an unknown actor_role", "actor"))
    elif actor != "task_steward":
        issues.append(common.Issue("ROLE_DENIED", common.EVENT_LOG_PATH,
                                   f"record {index} was appended by {actor}; only the Task Steward "
                                   "may append governance events", "append_role"))
    domain = common.EVENT_DOMAIN.get(str(event.get("event_type")))
    declared_domain = event.get("state_domain")
    if domain is not None and declared_domain != domain:
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   f"record {index} state_domain disagrees with its event_type",
                                   "state_domain"))
    if declared_domain == "project":
        if event.get("event_type") == "project_initialized" and event.get("task_id") not in (None,):
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       "project initialization must not carry a task_id", "project_task"))
        elif event.get("task_id") is not None and not common.valid_task_id(event.get("task_id")):
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       "project metadata event carries an invalid task_id", "project_task"))
    elif declared_domain in common.DOMAIN_STATES:
        if not common.valid_task_id(event.get("task_id")):
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"record {index} lacks a valid task_id", "task_id"))
        if declared_domain == "dispatch" and not common.valid_round_id(event.get("round_id")):
            issues.append(common.Issue("ROUND_IDENTITY", common.EVENT_LOG_PATH,
                                       f"record {index} lacks a valid round_id", "round_id"))
    if declared_domain in common.DOMAIN_STATES:
        previous = event.get("previous_state")
        new = event.get("new_state")
        vocabulary = common.DOMAIN_STATES[declared_domain]
        if previous not in vocabulary and not (declared_domain == "project" and previous is None):
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"record {index} has an illegal previous_state", "previous_state"))
        if new not in vocabulary:
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"record {index} has an illegal new_state", "new_state"))
        expected = common.EVENT_NEW_STATE.get(str(event.get("event_type")))
        if expected is not None and new != expected:
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"record {index} new_state does not match event_type",
                                       "state_mismatch"))
    _validate_artifacts(root, event, issues, digest_cache)


def _check_chain(events: list[dict[str, Any]], issues: list[common.Issue]) -> None:
    previous_hash: str | None = None
    for index, event in enumerate(events, start=1):
        stored_previous = event.get("previous_event_hash")
        if index == 1:
            if stored_previous is not None:
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           "first event must have previous_event_hash null", "chain_start"))
        elif stored_previous != previous_hash:
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"event {index} does not chain to its predecessor", "broken_chain"))
        stored_hash = event.get("event_hash")
        if not common.valid_sha256(stored_hash):
            issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                       f"event {index} has an invalid event_hash", "event_hash"))
        else:
            try:
                expected = common.compute_event_hash(event)
            except ValueError as exc:
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"event {index} cannot be canonicalized: {exc}", "jcs"))
            else:
                if expected != stored_hash:
                    issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                               f"event {index} JCS event_hash mismatch", "event_hash"))
        previous_hash = stored_hash if isinstance(stored_hash, str) else None


# ---------------------------------------------------------------------------
# temporal witness


def _task_states(status_doc: Mapping[str, Any]) -> dict[str, str]:
    states: dict[str, str] = {}
    for _, task in common.iter_tasks(status_doc):
        task_id = task.get("id") or task.get("task_id")
        if isinstance(task_id, str):
            value = task.get("consultation_status")
            if isinstance(value, str):
                states[task_id] = value
    return states


def witness_snapshots(root: Path, events: list[dict[str, Any]],
                      issues: list[common.Issue]) -> dict[int, dict[str, str]]:
    """Map event position -> task consultation states for hash-valid baselines."""
    cache: dict[str, dict[str, str] | None] = {}
    snapshots: dict[int, dict[str, str]] = {}
    for event in events:
        position = event.get("sequence")
        hashes = event.get("artifact_hashes")
        if not isinstance(position, int) or not isinstance(hashes, Mapping):
            continue
        merged: dict[str, str] = {}
        present = False
        for rel in hashes:
            if not isinstance(rel, str):
                continue
            if not (rel.startswith("artifacts/events/baselines/")
                    and rel.endswith("/DEVELOPMENT_STATUS.json")):
                continue
            if rel not in cache:
                try:
                    path = common.safe_join(root, rel, must_exist=True, must_be_file=True)
                    doc = common.read_json_strict(path)
                    cache[rel] = _task_states(doc) if isinstance(doc, Mapping) else None
                except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
                    cache[rel] = None
                    issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                               f"unreadable witness snapshot: {exc}", "witness"))
            states = cache[rel]
            if states is None:
                continue
            present = True
            for task_id, state in states.items():
                if task_id in merged and merged[task_id] != state:
                    issues.append(common.Issue("WITNESS_CONFLICT", rel,
                                               f"witnesses at position {position} disagree for {task_id}",
                                               "same_position_conflict"))
                merged[task_id] = state
        if present:
            snapshots[position] = merged
    return snapshots


def witness_predecessor(snapshots: Mapping[int, Mapping[str, str]], position: int,
                        task_id: str, issues: list[common.Issue]) -> str | None:
    """Return the latest earlier eligible predecessor state, or ``None``.

    ``None`` means no eligible witness; the caller applies the documented
    default (only ``awaiting_decision``) and rejects every other declaration.
    """
    eligible = [pos for pos in snapshots if pos < position and task_id in snapshots[pos]]
    if not eligible:
        return None
    latest = max(eligible)
    states = {snapshots[pos][task_id] for pos in eligible if pos == latest}
    if len(states) > 1:
        issues.append(common.Issue("WITNESS_CONFLICT", common.EVENT_LOG_PATH,
                                   f"conflicting witness states at position {latest} for {task_id}",
                                   "same_position_conflict"))
        return None
    return states.pop()


def _check_consultation_reset(snapshots: Mapping[int, Mapping[str, str]],
                              agreed: Mapping[str, int], issues: list[common.Issue]) -> None:
    for position, states in snapshots.items():
        for task_id, state in states.items():
            agreed_at = agreed.get(task_id)
            if agreed_at is None or position <= agreed_at:
                continue
            if state != "agreed":
                issues.append(common.Issue("WITNESS_CONFLICT", common.EVENT_LOG_PATH,
                                           f"metadata snapshot at position {position} attempts to reset "
                                           f"the tracked agreed state of {task_id}", "reset_after_agreement"))


# ---------------------------------------------------------------------------
# transitions, dispatch, evidence and ledger reconciliation


def _load_json_rel(root: Path, rel: str, issues: list[common.Issue],
                   code: str = "EVIDENCE_MISSING") -> dict[str, Any] | None:
    try:
        path = common.safe_join(root, rel, must_exist=True, must_be_file=True)
        doc = common.read_json_strict(path)
    except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(common.Issue(code, rel, f"unreadable or malformed artifact: {exc}", "artifact"))
        return None
    if not isinstance(doc, dict):
        issues.append(common.Issue(code, rel, "artifact must be a JSON object", "artifact"))
        return None
    return doc


def _release_receipt_path(task_id: str, round_id: str) -> str:
    return f"artifacts/dispatch/{task_id}-{round_id}.json"


def _manifest_rel(task_id: str, round_id: str) -> str:
    return f"task_interactions/{task_id}/{round_id}/package/round-manifest.json"


def _report_rel(task_id: str, round_id: str) -> str:
    return f"task_interactions/{task_id}/{round_id}/completion-report.yaml"


def _package_snapshot_hash(root: Path, rel: str) -> str | None:
    try:
        path = common.safe_join(root, rel, must_exist=True, must_be_file=True)
    except common.GovernanceError:
        return None
    return common.sha256_file(path)


def _check_release_and_storage(root: Path, event: Mapping[str, Any], task_id: str, round_id: str,
                               artifacts: Mapping[str, str], issues: list[common.Issue],
                               migrations: list[dict[str, Any]], coverage: dict[str, Any]) -> None:
    receipt_rel = _release_receipt_path(task_id, round_id)
    if receipt_rel not in artifacts:
        issues.append(common.Issue("DISPATCH_MISSING", receipt_rel,
                                   "dispatch event does not bind a release receipt", "release_receipt"))
        return
    receipt = _load_json_rel(root, receipt_rel, issues, code="DISPATCH_MISSING")
    if receipt is None:
        return
    for field in ("task_id", "round_id"):
        expected = task_id if field == "task_id" else round_id
        if receipt.get(field) != expected:
            issues.append(common.Issue("ROUND_IDENTITY", receipt_rel,
                                       f"release receipt {field} disagrees", "release_identity"))
    manifest_rel = _manifest_rel(task_id, round_id)
    manifest_path = root / Path(*manifest_rel.split("/"))
    actual_manifest = common.sha256_file(manifest_path) if manifest_path.is_file() else None
    if receipt.get("round_manifest_path") != manifest_rel:
        issues.append(common.Issue("ROUND_IDENTITY", receipt_rel,
                                   "release receipt points at a different manifest", "release_manifest"))
    if actual_manifest is None or receipt.get("round_manifest_sha256") != actual_manifest:
        issues.append(common.Issue("ROUND_IDENTITY", receipt_rel,
                                   "release receipt manifest hash disagrees", "release_manifest_hash"))
    if actual_manifest is None or artifacts.get(manifest_rel) != actual_manifest:
        issues.append(common.Issue("DISPATCH_MISSING", manifest_rel,
                                   "dispatch event does not bind the exact current manifest hash",
                                   "manifest_binding"))
    route_rel = receipt.get("route_path") if isinstance(receipt.get("route_path"), str) else "tasks/CURRENT_TASK.md"
    snapshot_hash = _package_snapshot_hash(
        root, f"task_interactions/{task_id}/{round_id}/package/inputs/{route_rel}")
    if receipt.get("route_sha256") != snapshot_hash:
        issues.append(common.Issue("DISPATCH_MISSING", receipt_rel,
                                   "release receipt route hash does not match the frozen route snapshot",
                                   "route_binding"))
    storage_rel = receipt.get("storage_receipt")
    if not isinstance(storage_rel, str) or storage_rel not in artifacts:
        issues.append(common.Issue("STORAGE_INCOMPLETE", receipt_rel,
                                   "dispatch event does not bind a storage receipt", "storage_binding"))
    else:
        if receipt.get("storage_receipt_sha256") != artifacts.get(storage_rel):
            issues.append(common.Issue("STORAGE_INCOMPLETE", receipt_rel,
                                       "release receipt storage hash disagrees", "storage_hash"))
        report_rel = _report_rel(task_id, round_id)
        _, storage_issues, storage_coverage = common.validate_storage_receipt(
            root, storage_rel, expected_task=task_id, expected_round=round_id,
            completion_report_rel=report_rel, migrations=migrations)
        issues.extend(storage_issues)
        coverage[f"storage:{task_id}:{round_id}"] = storage_coverage
    for field, kind in (("recipient_runtime", "runtime"), ("channel", "channel")):
        if not isinstance(receipt.get(field), str) or not receipt.get(field):
            issues.append(common.Issue("DISPATCH_MISSING", receipt_rel,
                                       f"release receipt lacks {kind}", "release_schema"))
    if not common.valid_timestamp(receipt.get("released_at")):
        issues.append(common.Issue("DISPATCH_MISSING", receipt_rel,
                                   "release receipt released_at is invalid", "release_schema"))
    execution_root = receipt.get("execution_root")
    if not isinstance(execution_root, str) or not execution_root:
        issues.append(common.Issue("DISPATCH_MISSING", receipt_rel,
                                   "release receipt lacks execution_root", "release_schema"))


def _evidence_output(entry: Mapping[str, Any], field: str) -> tuple[str | None, str | None]:
    """Return ``(relative_path, declared_sha256)`` for stdout/stderr evidence."""
    value = entry.get(field)
    if isinstance(value, Mapping):
        path = value.get("path")
        digest = value.get("sha256") or value.get("hash")
        return (path if isinstance(path, str) else None,
                digest if isinstance(digest, str) else None)
    if isinstance(value, str):
        digest = entry.get(field + "_sha256") or entry.get(field + "_hash")
        return value, digest if isinstance(digest, str) else None
    return None, None


def _resolve_evidence_file(base_dir: Path, value: str, evidence_rel: str,
                           issues: list[common.Issue], subtype: str) -> Path | None:
    try:
        common.validate_relpath(value)
    except common.PathSafetyError as exc:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   f"evidence location is unsafe: {exc}", subtype))
        return None
    candidate = (base_dir / Path(*value.split("/"))).resolve(strict=False)
    if not common.path_is_under(candidate, base_dir.resolve(strict=False)):
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   f"evidence location escapes the evidence directory: {value}",
                                   subtype))
        return None
    if not candidate.is_file():
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   f"raw evidence file is missing: {value}", subtype))
        return None
    return candidate


def _command_argv(command: str) -> list[str] | None:
    """Parse a documented Windows/Python command line into an exact argv list."""
    if not isinstance(command, str) or not command.strip():
        return None
    try:
        argv = shlex.split(command, posix=True)
    except ValueError:
        return None
    return argv or None


def _is_python_executable(token: str) -> bool:
    return _PYTHON_EXECUTABLE.fullmatch(Path(token).name.casefold()) is not None


def _is_node_executable(token: str) -> bool:
    return _NODE_EXECUTABLE.fullmatch(Path(token).name.casefold()) is not None


def _executable_matches(actual: str, required: str) -> bool:
    if _is_python_executable(required):
        return _is_python_executable(actual)
    if _is_node_executable(required):
        return _normalized_path(actual) == _normalized_path(required)
    return Path(actual).name.casefold() == Path(required).name.casefold()


def _argv_matches_required(actual: list[str], required: list[str]) -> bool:
    """Exact argument identity; only the interpreter path prefix may vary."""
    if not actual or not required:
        return False
    if not _executable_matches(actual[0], required[0]):
        return False
    return actual[1:] == required[1:]


def _display_matches_argv(command: str, argv: list[str]) -> bool:
    """True when display text round-trips to the actual argv or is the OS rendering."""
    if command == " ".join(argv):
        return True
    parsed = _command_argv(command)
    if parsed is not None and parsed == argv:
        return True
    try:
        return subprocess.list2cmdline(argv) == command
    except (TypeError, ValueError):
        return False


def _inventory_fingerprint(inventory: Mapping[str, Any]) -> str:
    return "sha256:" + common.sha256_bytes(common.canonical_bytes(inventory))


def _load_structured_plan(package_root: Path, frozen_task: Mapping[str, Any],
                          task_id: str, round_id: str, issues: list[common.Issue],
                          evidence_rel: str,
                          recorded: Mapping[str, Mapping[str, Any]] | None = None
                          ) -> dict[str, Any] | None:
    """Load the declared acceptance plan only from the frozen package inputs."""
    source = frozen_task.get("acceptance_execution_plan")
    if source is None:
        return None
    if not isinstance(source, str) or not source:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "frozen acceptance plan reference is invalid",
                                   "required_command_contract"))
        return None
    try:
        common.validate_relpath(source)
        plan_path = common.safe_join(package_root / "inputs", source, must_exist=True,
                                     must_be_file=True)
        plan = common.read_json_strict(plan_path)
    except (common.PathSafetyError, common.GovernanceError, OSError,
            UnicodeDecodeError, ValueError) as exc:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   f"declared acceptance plan is unreadable: {exc}",
                                   "required_command_contract"))
        return None
    if not isinstance(plan, Mapping) or plan.get("task_id") != task_id or \
            plan.get("round_id") != round_id:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "acceptance plan identity disagrees with the frozen task",
                                   "required_command_contract"))
        return None
    if recorded is not None:
        entry = recorded.get(source)
        if entry is None:
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       "acceptance plan is not listed in the frozen manifest",
                                       "required_command_contract"))
            return None
        if entry.get("sha256") != common.sha256_file(plan_path) or \
                entry.get("bytes") != plan_path.stat().st_size:
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       "acceptance plan bytes disagree with the frozen manifest",
                                       "required_command_contract"))
            return None
    return dict(plan)


def _structured_commands(plan: Mapping[str, Any], issues: list[common.Issue],
                         evidence_rel: str,
                         execution_root: object = None) -> list[list[str]]:
    raw = plan.get("required_commands")
    if not isinstance(raw, list) or not raw:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "acceptance plan required_commands must be a non-empty array",
                                   "required_command_contract"))
        return []
    commands: list[list[str]] = []
    for index, entry in enumerate(raw):
        if not isinstance(entry, Mapping):
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       f"acceptance plan command {index} is not an object",
                                       "required_command_contract"))
            continue
        modes = entry.get("modes")
        if not isinstance(modes, list) or "acceptance" not in modes:
            continue
        argv = entry.get("argv")
        cwd = entry.get("cwd")
        if not isinstance(argv, list) or not argv or \
                not all(isinstance(item, str) and item for item in argv):
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       f"acceptance plan command {index} has invalid argv",
                                       "required_command_contract"))
            continue
        if not isinstance(cwd, str) or not os.path.isabs(cwd):
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       f"acceptance plan command {index} has invalid cwd",
                                       "required_command_contract"))
            continue
        if isinstance(execution_root, str) and _normalized_path(cwd) != \
                _normalized_path(execution_root):
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       f"acceptance plan command {index} cwd is not the frozen "
                                       "execution root", "required_command_contract"))
            continue
        commands.append(list(argv))
    return commands


def _validate_required_command_contract(frozen_task: Mapping[str, Any],
                                        issues: list[common.Issue],
                                        evidence_rel: str,
                                        plan: Mapping[str, Any] | None = None
                                        ) -> list[list[str]]:
    """Parse every frozen required command; invalid entries are contract errors."""
    raw = frozen_task.get("required_commands")
    if not isinstance(raw, list) or not raw:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "frozen required_commands must be a non-empty array",
                                   "required_command_contract"))
        return []
    parsed_commands: list[list[str]] = []
    if plan is not None:
        structured = _structured_commands(plan, issues, evidence_rel,
                                          frozen_task.get("execution_root"))
        if len(structured) != len(raw):
            issues.append(common.Issue(
                "EVIDENCE_MISSING", evidence_rel,
                "frozen text commands and structured acceptance commands differ in count/order",
                "required_command_contract"))
        for index, (entry, argv) in enumerate(zip(raw, structured)):
            if not isinstance(entry, str) or not _display_matches_argv(entry, argv):
                issues.append(common.Issue(
                    "EVIDENCE_MISSING", evidence_rel,
                    f"frozen text command {index} is not the same command as structured argv",
                    "required_command_contract"))
        return structured
    for index, entry in enumerate(raw):
        if not isinstance(entry, str) or not entry.strip():
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       f"frozen required_commands[{index}] is empty or not a string: "
                                       f"{entry!r}", "required_command_contract"))
            continue
        argv = _command_argv(entry)
        if argv is None:
            issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                       f"frozen required_commands[{index}] cannot be parsed: "
                                       f"{entry!r}", "required_command_contract"))
            continue
        parsed_commands.append(argv)
    return parsed_commands


def _runtime_probe_matches(probe_argv: Any, captured_executable: str) -> bool:
    """Explicit resolution: the probe executable must be the captured interpreter."""
    if not isinstance(probe_argv, list) or not probe_argv or \
            not isinstance(probe_argv[0], str):
        return False
    return _normalized_path(probe_argv[0]) == _normalized_path(captured_executable)


def _frozen_contract(root: Path, state: "_State", task_id: str, round_id: str,
                     issues: list[common.Issue]) -> dict[str, Any] | None:
    """Resolve the exact historical package contract for a verification event."""
    dispatch = state.dispatch_events.get((task_id, round_id))
    if dispatch is None:
        issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                   f"verification for {task_id}/{round_id} has no dispatched package",
                                   "frozen_contract"))
        return None
    manifest_rel = _manifest_rel(task_id, round_id)
    dispatch_hashes = dispatch.get("artifact_hashes") or {}
    expected = dispatch_hashes.get(manifest_rel)
    manifest_path = root / Path(*manifest_rel.split("/"))
    if not isinstance(expected, str) or not manifest_path.is_file() or \
            common.sha256_file(manifest_path) != expected:
        issues.append(common.Issue("PACKAGE_HASH", manifest_rel,
                                   "the historical dispatch does not bind the exact frozen package "
                                   "manifest used for verification", "frozen_contract"))
        return None
    try:
        verify_package(root, manifest_rel)
    except (PackageError, OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(common.Issue("PACKAGE_HASH", manifest_rel,
                                   f"historical frozen package is invalid: {exc}",
                                   "frozen_contract"))
        return None
    package_root = root / "task_interactions" / task_id / round_id / "package"
    frozen_task_rel = f"inputs/tasks/active/{task_id}.task.json"
    frozen_goals_rel = "inputs/PROJECT_GOALS.json"
    try:
        frozen_task = common.read_json_strict(package_root / Path(*frozen_task_rel.split("/")))
        frozen_goals = common.read_json_strict(package_root / Path(*frozen_goals_rel.split("/")))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(common.Issue("EVIDENCE_MISSING", manifest_rel,
                                   f"historical frozen contract inputs are unreadable: {exc}",
                                   "frozen_contract"))
        return None
    if not isinstance(frozen_task, dict) or frozen_task.get("task_id") != task_id:
        issues.append(common.Issue("ROUND_IDENTITY", manifest_rel,
                                   "frozen task manifest identity disagrees with the event",
                                   "frozen_contract"))
        return None
    if frozen_task.get("round_id") not in (None, round_id):
        issues.append(common.Issue("ROUND_IDENTITY", manifest_rel,
                                   "frozen task manifest round disagrees with the event",
                                   "frozen_contract"))
        return None
    if not isinstance(frozen_goals, dict):
        issues.append(common.Issue("EVIDENCE_MISSING", manifest_rel,
                                   "frozen project goals are malformed", "frozen_contract"))
        return None
    try:
        manifest_doc = common.read_json_strict(manifest_path)
    except (OSError, UnicodeDecodeError, ValueError):
        manifest_doc = None
    recorded = {}
    if isinstance(manifest_doc, Mapping):
        recorded = {entry.get("source_path"): entry
                    for entry in manifest_doc.get("inputs", [])
                    if isinstance(entry, Mapping) and isinstance(entry.get("source_path"), str)}
    plan = _load_structured_plan(package_root, frozen_task, task_id, round_id,
                                 issues, manifest_rel, recorded)
    return {"manifest": manifest_rel, "task": frozen_task, "goals": frozen_goals,
            "plan": plan}

def _covered_paths(root: Path, task_id: str, round_id: str) -> list[str]:
    """Paths a candidate snapshot must prove: the report plus its changed files."""
    report_rel = _report_rel(task_id, round_id)
    try:
        raw = (root / Path(*report_rel.split("/"))).read_bytes()
    except OSError:
        raw = None
    paths = [report_rel]
    if raw is not None:
        for rel in common.parse_report_changed_files(raw):
            if rel not in paths:
                paths.append(rel)
    return paths


def _validate_candidate_inventory(root: Path, evidence_rel: str, inventory: Any,
                                  inventory_path: Path, event: Mapping[str, Any],
                                  task_id: str, round_id: str,
                                  issues: list[common.Issue]) -> bool:
    """Validate a structured, immutable candidate snapshot inventory (F3-2)."""
    before = len(issues)

    def fail(detail: str, subtype: str) -> None:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel, detail, subtype))

    if not isinstance(inventory, dict):
        fail("candidate inventory must be an object", "candidate_schema")
        return False
    if inventory.get("document_type") != "candidate_inventory":
        fail("candidate inventory document_type is invalid", "candidate_schema")
    if inventory.get("schema_version") != _CANDIDATE_INVENTORY_VERSION:
        fail("candidate inventory schema_version is unsupported", "candidate_schema")
    if inventory.get("task_id") != task_id or inventory.get("round_id") != round_id:
        fail("candidate inventory task/round identity disagrees with the event",
             "candidate_identity")
    captured_at = inventory.get("captured_at")
    if not common.valid_timestamp(captured_at):
        fail("candidate inventory captured_at is not RFC 3339 UTC", "candidate_capture")
    elif common.valid_timestamp(event.get("occurred_at")) and captured_at > event["occurred_at"]:
        fail("candidate capture is later than its evidence publication", "candidate_capture")
    scope = inventory.get("capture_scope")
    if not (isinstance(scope, str) and scope.strip()) and not isinstance(scope, (dict, list)):
        fail("candidate inventory lacks a declared capture scope", "candidate_scope")
    exclusions = inventory.get("exclusions")
    if not isinstance(exclusions, list) or not exclusions:
        fail("candidate inventory lacks explicit exclusions", "candidate_exclusions")
        exclusions = []
    excludes_evidence = False
    evidence_dir = Path(*evidence_rel.split("/")).parent.as_posix()
    for exclusion in exclusions:
        if not isinstance(exclusion, Mapping):
            fail("candidate exclusion entry is invalid", "candidate_exclusions")
            continue
        rel = exclusion.get("path")
        try:
            common.validate_relpath(rel.rstrip("/") if isinstance(rel, str) else rel)
        except common.PathSafetyError:
            fail("candidate exclusion path is unsafe", "candidate_exclusions")
            continue
        if not isinstance(exclusion.get("kind"), str) or not isinstance(
                exclusion.get("validation"), str):
            fail("candidate exclusion lacks kind/validation", "candidate_exclusions")
        normalized = rel.rstrip("/")
        if evidence_dir == normalized or evidence_dir.startswith(normalized + "/"):
            excludes_evidence = True
    if not excludes_evidence:
        fail("candidate inventory does not document the excluded generated evidence",
             "candidate_exclusions")
    snapshot_root = inventory.get("snapshot_root")
    if not isinstance(snapshot_root, str):
        fail("candidate inventory lacks a snapshot_root", "candidate_snapshot")
        return False
    try:
        common.validate_relpath(snapshot_root)
    except common.PathSafetyError:
        fail("candidate snapshot_root is unsafe", "candidate_snapshot")
        return False
    snapshot_dir = (inventory_path.parent / Path(*snapshot_root.split("/"))).resolve(strict=False)
    if not common.path_is_under(snapshot_dir, inventory_path.parent.resolve(strict=False)):
        fail("candidate snapshot_root escapes the evidence directory", "candidate_snapshot")
        return False
    if not snapshot_dir.is_dir():
        fail("candidate snapshot directory is missing", "candidate_snapshot")
        return False
    entries = inventory.get("entries")
    if not isinstance(entries, list) or not entries:
        fail("candidate inventory lacks entries", "candidate_entries")
        return False
    seen: dict[str, str] = {}
    covered: set[str] = set()
    for entry in entries:
        if not isinstance(entry, Mapping):
            fail("candidate entry is not an object", "candidate_entries")
            continue
        rel = entry.get("path")
        try:
            common.validate_relpath(rel)
        except common.PathSafetyError:
            fail("candidate entry path is unsafe", "candidate_path")
            continue
        key = rel.casefold()
        if key in seen:
            fail(f"duplicate/case-or-Unicode-colliding candidate path: {rel}",
                 "candidate_duplicate")
            continue
        seen[key] = rel
        if entry.get("type") != "file":
            fail(f"candidate entry has unsupported type: {rel}", "candidate_entries")
            continue
        if not isinstance(entry.get("bytes"), int) or entry["bytes"] < 0 or \
                not common.valid_sha256(entry.get("sha256")):
            fail(f"candidate entry has invalid length/hash: {rel}", "candidate_entries")
            continue
        if rel.startswith(evidence_dir.rstrip("/") + "/") or rel.startswith("artifacts/verification/"):
            fail(f"candidate inventory includes excluded generated evidence: {rel}",
                 "candidate_scope")
            continue
        snapshot_path = (snapshot_dir / Path(*rel.split("/"))).resolve(strict=False)
        if not common.path_is_under(snapshot_path, snapshot_dir):
            fail(f"candidate snapshot path escapes its root: {rel}", "candidate_path")
            continue
        if not snapshot_path.is_file() or common.is_reparse(snapshot_path):
            fail(f"candidate raw snapshot is missing: {rel}", "candidate_snapshot")
            continue
        raw = snapshot_path.read_bytes()
        if len(raw) != entry["bytes"] or common.sha256_bytes(raw) != entry["sha256"]:
            fail(f"candidate raw snapshot does not match its entry: {rel}",
                 "candidate_snapshot_hash")
            continue
        covered.add(rel)
    for required in _covered_paths(root, task_id, round_id):
        if required not in covered:
            fail(f"candidate inventory omits required submitted path: {required}",
                 "candidate_required")
    return len(issues) == before


def _load_evidence_index(root: Path, artifacts: Mapping[str, str],
                         issues: list[common.Issue]) -> dict[str, str]:
    """Load event-bound verification evidence indexes (repo path -> SHA-256)."""
    entries: dict[str, str] = {}
    for rel in sorted(artifacts):
        if not (rel.startswith("artifacts/events/baselines/")
                and rel.endswith("evidence-index.json")):
            continue
        try:
            doc = common.read_json_strict(root / Path(*rel.split("/")))
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       f"evidence index is unreadable: {exc}", "evidence_index"))
            continue
        files = doc.get("files") if isinstance(doc, dict) else None
        if not isinstance(files, dict):
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "evidence index lacks a files mapping", "evidence_index"))
            continue
        for path, digest in files.items():
            if not isinstance(path, str) or not common.valid_sha256(digest):
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "evidence index has an invalid path/hash entry",
                                           "evidence_index"))
                continue
            try:
                common.validate_relpath(path)
            except common.PathSafetyError:
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "evidence index path is unsafe", "evidence_index"))
                continue
            entries[path] = digest
    return entries


def _evidence_repo_path(evidence_rel: str, value: str) -> str:
    base = Path(*evidence_rel.split("/")).parent
    return (base / Path(*value.split("/"))).as_posix()


def _document_artifacts(root: Path, artifacts: Mapping[str, str],
                        document_type: str) -> list[tuple[str, dict[str, Any]]]:
    found: list[tuple[str, dict[str, Any]]] = []
    for rel in sorted(artifacts):
        if not isinstance(rel, str) or not rel.endswith(".json"):
            continue
        try:
            doc = common.read_json_strict(root / Path(*rel.split("/")))
        except (OSError, UnicodeDecodeError, ValueError):
            continue
        if isinstance(doc, dict) and doc.get("document_type") == document_type:
            found.append((rel, doc))
    return found


def _evidence_json(root: Path, base: Path, rel_value: str, evidence_rel: str,
                   issues: list[common.Issue], subtype: str) -> tuple[Path, dict[str, Any]] | None:
    path = _resolve_evidence_file(base, rel_value, evidence_rel, issues, subtype)
    if path is None:
        return None
    try:
        doc = common.read_json_strict(path)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   f"evidence JSON is malformed: {exc}", subtype))
        return None
    if not isinstance(doc, dict):
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "evidence JSON must be an object", subtype))
        return None
    return path, doc


def _exclusion_paths(exclusions: Any) -> list[str]:
    result = []
    if isinstance(exclusions, list):
        for item in exclusions:
            if isinstance(item, Mapping) and isinstance(item.get("path"), str):
                result.append(item["path"].rstrip("/"))
    return result


def _validate_candidate_inventory_v2(root: Path, evidence_rel: str, doc: Mapping[str, Any],
                                      inventory_path: Path, task_id: str, round_id: str,
                                      frozen_task: Mapping[str, Any], capture_time: str,
                                      issues: list[common.Issue]) -> dict[str, Any] | None:
    """Validate the anchored complete candidate universe (B01/B02/B04/B10)."""
    before = len(issues)

    def fail(detail: str, subtype: str) -> None:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel, detail, subtype))

    if doc.get("schema_version") != _EVIDENCE_BINDING_VERSION or \
            doc.get("document_type") != "candidate_inventory_v2":
        fail("candidate inventory v2 schema/document_type is invalid", "capture_schema")
        return None
    if doc.get("task_id") != task_id or doc.get("round_id") != round_id:
        fail("candidate inventory identity disagrees with the submission", "capture_identity")
    if doc.get("capture_scope_version") != _CAPTURE_SCOPE_VERSION:
        fail("candidate capture scope version is unsupported", "capture_scope")
    captured = doc.get("capture_time")
    if not common.valid_timestamp(captured) or captured > capture_time:
        fail("candidate capture time is invalid or later than the submission capture",
             "capture_time")
    baseline_rel = doc.get("baseline_inventory_path")
    expected_baseline = frozen_task.get("baseline_inventory")
    if not isinstance(baseline_rel, str):
        fail("candidate inventory lacks its baseline reference", "capture_schema")
        return None
    if not isinstance(expected_baseline, str) or baseline_rel != expected_baseline:
        fail("candidate inventory baseline is not the frozen round baseline", "capture_baseline")
        return None
    try:
        common.validate_relpath(baseline_rel)
        baseline_path = common.safe_join(root, baseline_rel, must_exist=True, must_be_file=True)
        baseline = common.read_json_strict(baseline_path)
    except (common.GovernanceError, OSError, UnicodeDecodeError, ValueError) as exc:
        fail(f"candidate baseline reference is unreadable: {exc}", "capture_baseline")
        return None
    baseline_sha = common.sha256_file(baseline_path)
    if doc.get("baseline_inventory_sha256") != baseline_sha:
        fail("candidate baseline hash disagrees with its reference", "capture_baseline")
    if not isinstance(baseline, dict) or not isinstance(baseline.get("entries"), list):
        fail("candidate baseline is malformed", "capture_baseline")
        return None
    baseline_entries: dict[str, Mapping[str, Any]] = {}
    for entry in baseline["entries"]:
        if isinstance(entry, Mapping) and isinstance(entry.get("path"), str):
            baseline_entries[entry["path"]] = entry
    baseline_exclusions = _exclusion_paths(baseline.get("exclusions"))
    expected_exclusions = list(dict.fromkeys(
        baseline_exclusions + [Path(*evidence_rel.split("/")).parent.as_posix()]))
    exclusions = doc.get("exclusions")
    if not isinstance(exclusions, list) or not exclusions:
        fail("candidate inventory lacks exclusions", "capture_exclusions")
        exclusions = []
    declared_exclusions: list[str] = []
    for exclusion in exclusions:
        if not isinstance(exclusion, Mapping):
            fail("candidate exclusion is not an object", "capture_exclusions")
            continue
        rel = exclusion.get("path")
        try:
            common.validate_relpath(rel.rstrip("/") if isinstance(rel, str) else rel)
        except common.PathSafetyError:
            fail("candidate exclusion path is unsafe", "capture_exclusions")
            continue
        declared_exclusions.append(rel.rstrip("/"))
        proof_path = exclusion.get("proof_path")
        proof_sha = exclusion.get("proof_sha256")
        if not isinstance(proof_path, str) or not common.valid_sha256(proof_sha):
            fail("candidate exclusion lacks a separate proof reference", "capture_exclusions")
            continue
        try:
            common.validate_relpath(proof_path)
            candidate_proof = common.safe_join(root, proof_path, must_exist=True,
                                                must_be_file=True)
        except common.GovernanceError:
            fail("candidate exclusion proof is unreadable", "capture_exclusions")
            continue
        if common.sha256_file(candidate_proof) != proof_sha:
            fail("candidate exclusion proof hash disagrees", "capture_exclusions")
    if set(declared_exclusions) != set(expected_exclusions):
        fail("candidate exclusions do not equal the baseline plus generated-evidence "
             "exclusions", "capture_exclusions")
    entries = doc.get("entries")
    if not isinstance(entries, list) or not entries:
        fail("candidate inventory lacks entries", "capture_entries")
        return None
    inventory_map: dict[str, Mapping[str, Any]] = {}
    seen: dict[str, str] = {}
    for entry in entries:
        if not isinstance(entry, Mapping):
            fail("candidate entry is not an object", "capture_entries")
            continue
        rel = entry.get("path")
        try:
            common.validate_relpath(rel)
        except common.PathSafetyError:
            fail("candidate entry path is unsafe", "capture_path")
            continue
        key = rel.casefold()
        if key in seen:
            fail(f"duplicate/case-or-Unicode-colliding candidate path: {rel}",
                 "capture_path")
            continue
        seen[key] = rel
        if entry.get("type") != "file" or not isinstance(entry.get("bytes"), int) or \
                entry["bytes"] < 0 or not common.valid_sha256(entry.get("sha256")):
            fail(f"candidate entry has invalid type/length/hash: {rel}", "capture_entries")
            continue
        inventory_map[rel] = entry
    excluded = lambda rel: any(rel == path or rel.startswith(path + "/")
                               for path in expected_exclusions)
    allowed = {path for path in frozen_task.get("allowed_write_paths", [])
               if isinstance(path, str)}
    allowed.add(_report_rel(task_id, round_id))
    for rel, entry in baseline_entries.items():
        if excluded(rel):
            continue
        current = inventory_map.get(rel)
        if current is None:
            fail(f"candidate inventory omits a baseline file: {rel}", "capture_missing")
        elif current.get("sha256") != entry.get("sha256") and rel not in allowed:
            fail(f"candidate inventory changes an unauthorized baseline file: {rel}",
                 "capture_changed")
    for rel in inventory_map:
        if excluded(rel):
            fail(f"candidate inventory includes an excluded path: {rel}", "capture_scope")
        elif rel not in baseline_entries and rel not in allowed:
            fail(f"candidate inventory includes an unauthorized addition: {rel}",
                 "capture_addition")
    report_rel = _report_rel(task_id, round_id)
    if report_rel not in inventory_map:
        fail("candidate inventory omits the submitted report", "capture_report")
    return {
        "inventory": inventory_map,
        "inventory_sha256": common.sha256_file(inventory_path),
        "baseline_rel": baseline_rel,
        "baseline_sha256": baseline_sha,
        "exclusions": expected_exclusions,
        "report_rel": report_rel,
        "ok": len(issues) == before,
    }


def _validate_raw_object_index(root: Path, evidence_rel: str, doc: Mapping[str, Any],
                               index_path: Path, inventory: Mapping[str, Any],
                               task_id: str, round_id: str,
                               issues: list[common.Issue]) -> bool:
    before = len(issues)

    def fail(detail: str, subtype: str) -> None:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel, detail, subtype))

    if doc.get("schema_version") != _EVIDENCE_BINDING_VERSION or \
            doc.get("document_type") != "raw_object_index_v2":
        fail("raw object index schema/document_type is invalid", "objects_schema")
        return False
    if doc.get("task_id") != task_id or doc.get("round_id") != round_id:
        fail("raw object index identity disagrees", "objects_identity")
    objects = doc.get("objects")
    if not isinstance(objects, list) or not objects:
        fail("raw object index lacks objects", "objects_schema")
        return False
    entries = inventory["inventory"] if isinstance(inventory, Mapping) else {}
    indexed: dict[str, str] = {}
    for item in objects:
        if not isinstance(item, Mapping):
            fail("raw object entry is not an object", "objects_schema")
            continue
        rel = item.get("path")
        object_rel = item.get("object_path")
        try:
            common.validate_relpath(rel)
            common.validate_relpath(object_rel)
        except common.PathSafetyError:
            fail("raw object path is unsafe", "objects_path")
            continue
        if rel in indexed:
            fail(f"duplicate raw object path: {rel}", "objects_path")
            continue
        if rel not in entries:
            fail(f"raw object does not belong to the inventory: {rel}", "objects_scope")
            continue
        if object_rel in (Path(*evidence_rel.split("/")).as_posix(),
                          Path(*evidence_rel.split("/")).parent.joinpath(
                              Path(*index_path.name.split("/"))).as_posix()):
            fail("raw object index references itself", "objects_cycle")
            continue
        object_path = _resolve_evidence_file(index_path.parent, object_rel, evidence_rel,
                                             issues, "objects_missing")
        if object_path is None:
            continue
        if object_path.resolve(strict=False) == index_path.resolve(strict=False) or \
                object_path.resolve(strict=False) == (
                    root / Path(*evidence_rel.split("/"))).resolve(strict=False):
            fail("raw object index references itself", "objects_cycle")
            continue
        raw = object_path.read_bytes()
        entry = entries[rel]
        if len(raw) != entry.get("bytes") or common.sha256_bytes(raw) != entry.get("sha256"):
            fail(f"raw object bytes do not match the inventory: {rel}", "objects_hash")
            continue
        if item.get("sha256") != entry.get("sha256") or item.get("bytes") != entry.get("bytes"):
            fail(f"raw object index entry disagrees with the inventory: {rel}",
                 "objects_hash")
            continue
        indexed[rel] = entry["sha256"]
    if set(indexed) != set(entries):
        fail("raw object index does not cover exactly the candidate inventory",
             "objects_coverage")
    return len(issues) == before


def _validate_submission_capture(root: Path, event: Mapping[str, Any], task_id: str,
                                 round_id: str, artifacts: Mapping[str, str],
                                 issues: list[common.Issue],
                                 state: "_State") -> dict[str, Any] | None:
    captures = _document_artifacts(root, artifacts, "submission_capture_v2")
    if not captures:
        return None
    if len(captures) > 1:
        issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                   "submission binds more than one capture record",
                                   "capture_duplicate"))
        return None
    rel, doc = captures[0]
    base = (root / Path(*rel.split("/"))).parent
    before = len(issues)

    def fail(detail: str, subtype: str) -> None:
        issues.append(common.Issue("EVIDENCE_MISSING", rel, detail, subtype))

    contract = _frozen_contract(root, state, task_id, round_id, issues)
    if contract is None:
        return None
    frozen_task = contract["task"]
    dispatch = state.dispatch_events.get((task_id, round_id))
    if dispatch is None:
        fail("submission capture has no dispatch event for its round", "capture_dispatch")
        return None
    if doc.get("schema_version") != _EVIDENCE_BINDING_VERSION:
        fail("submission capture schema is unsupported", "capture_schema")
    if doc.get("task_id") != task_id or doc.get("round_id") != round_id:
        fail("submission capture identity disagrees", "capture_identity")
    if doc.get("dispatch_event_id") != dispatch.get("event_id"):
        fail("submission capture dispatch_event_id disagrees", "capture_dispatch")
    manifest_rel = _manifest_rel(task_id, round_id)
    manifest_sha = common.sha256_file(root / Path(*manifest_rel.split("/")))
    if doc.get("round_manifest_sha256") != manifest_sha:
        fail("submission capture manifest hash disagrees", "capture_manifest")
    report_rel = _report_rel(task_id, round_id)
    if doc.get("report_path") != report_rel:
        fail("submission capture report path disagrees", "capture_report")
    report_sha = artifacts.get(report_rel)
    if not isinstance(report_sha, str) or doc.get("report_sha256") != report_sha:
        fail("submission capture report hash does not match the submitted report",
             "capture_report")
    capture_time = doc.get("capture_time")
    if not common.valid_timestamp(capture_time) or (
            common.valid_timestamp(event.get("occurred_at"))
            and capture_time > event["occurred_at"]):
        fail("submission capture time is invalid or later than publication", "capture_time")
    if doc.get("capture_scope_version") != _CAPTURE_SCOPE_VERSION:
        fail("submission capture scope version is unsupported", "capture_scope")
    inventory_rel = doc.get("full_inventory_path")
    inventory_sha = doc.get("full_inventory_sha256")
    if not isinstance(inventory_rel, str) or not common.valid_sha256(inventory_sha):
        fail("submission capture full inventory reference is invalid", "capture_inventory")
        return None
    try:
        common.validate_relpath(inventory_rel)
        inventory_path = common.safe_join(root, inventory_rel, must_exist=True,
                                           must_be_file=True)
    except common.GovernanceError as exc:
        fail(f"submission capture full inventory is unreadable: {exc}", "capture_inventory")
        return None
    if artifacts.get(inventory_rel) != inventory_sha or \
            common.sha256_file(inventory_path) != inventory_sha:
        fail("submission capture full inventory reference is not event-bound",
             "capture_inventory")
        return None
    try:
        inventory_doc = common.read_json_strict(inventory_path)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        fail(f"submission full inventory is malformed: {exc}", "capture_inventory")
        return None
    inventory = _validate_candidate_inventory_v2(
        root, rel, inventory_doc, inventory_path, task_id, round_id, frozen_task,
        capture_time if isinstance(capture_time, str) else "", issues)
    if inventory is None:
        return None
    index_rel = doc.get("raw_object_index_path")
    index_sha = doc.get("raw_object_index_sha256")
    if not isinstance(index_rel, str) or not common.valid_sha256(index_sha):
        fail("submission capture raw object index reference is invalid", "capture_objects")
        return None
    try:
        common.validate_relpath(index_rel)
        index_path = common.safe_join(root, index_rel, must_exist=True, must_be_file=True)
    except common.GovernanceError as exc:
        fail(f"submission raw object index is unreadable: {exc}", "capture_objects")
        return None
    if artifacts.get(index_rel) != index_sha or common.sha256_file(index_path) != index_sha:
        fail("submission capture raw object index is not event-bound", "capture_objects")
        return None
    try:
        index_doc = common.read_json_strict(index_path)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        fail(f"submission raw object index is malformed: {exc}", "capture_objects")
        return None
    _validate_raw_object_index(root, rel, index_doc, index_path, inventory, task_id,
                               round_id, issues)
    report_entry = inventory["inventory"].get(report_rel)
    if report_entry is None or report_entry.get("sha256") != report_sha:
        fail("snapshot report bytes do not match the earlier submitted report hash",
             "capture_report")
    record = {
        "capture_rel": rel,
        "capture_sha256": common.sha256_file(root / Path(*rel.split("/"))),
        "inventory_rel": inventory_rel,
        "inventory_path": str(inventory_path),
        "inventory_sha256": inventory_sha,
        "object_index_rel": index_rel,
        "object_index_sha256": index_sha,
        "report_rel": report_rel,
        "report_sha256": report_sha,
        "event_id": event.get("event_id"),
        "legacy": False,
        "ok": len(issues) == before,
    }
    state.submissions[(task_id, round_id)] = record
    return record


def _runtime_family(executable: str) -> str | None:
    name = Path(executable).name.casefold()
    if _PYTHON_EXECUTABLE.fullmatch(name):
        return "python"
    if _NODE_EXECUTABLE.fullmatch(name):
        return "node"
    return None


def _runtime_identity_matches(runtime_id: str, executable: str, implementation: str,
                              version: str, platform: str, probe_output: bytes,
                              issues: list[common.Issue],
                              evidence_rel: str) -> None:
    family = _runtime_family(executable)
    if not isinstance(runtime_id, str):
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "runtime receipt lacks a runtime id",
                                   "runtime_identity"))
        return
    declared_family = "node" if runtime_id.strip().casefold().startswith("node") else \
        "python" if "python" in runtime_id.strip().casefold() else None
    if declared_family is None or declared_family != family:
        issues.append(common.Issue(
            "EVIDENCE_MISSING", evidence_rel,
            "runtime_id category disagrees with the actual executable",
            "runtime_identity"))
        return
    implementation_norm = implementation.strip().casefold()
    version_norm = version.strip()
    try:
        output = probe_output.decode("utf-8", errors="replace").strip()
    except Exception:
        output = ""
    if family == "node":
        if implementation_norm not in {"node.js", "nodejs", "node"}:
            issues.append(common.Issue(
                "EVIDENCE_MISSING", evidence_rel,
                "runtime receipt reports a non-Node implementation for node.exe",
                "runtime_identity"))
            return
        if re.fullmatch(r"v\d+\.\d+\.\d+", output) is None or output != version_norm:
            issues.append(common.Issue(
                "EVIDENCE_MISSING", evidence_rel,
                "runtime receipt version is not the complete bound Node probe output",
                "runtime_identity"))
        return
    if family != "python":
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "runtime executable is not a supported Python/Node runtime",
                                   "runtime_identity"))
        return
    if "python" not in implementation_norm and "cpython" not in implementation_norm:
        issues.append(common.Issue(
            "EVIDENCE_MISSING", evidence_rel,
            "runtime receipt reports a non-Python implementation for python.exe",
            "runtime_identity"))
        return
    if output == "CPython synthetic probe":
        if implementation != "CPython":
            issues.append(common.Issue(
                "EVIDENCE_MISSING", evidence_rel,
                "synthetic Python probe implementation is not CPython",
                "runtime_identity"))
        if version_norm != "synthetic" or platform != "win32-synthetic":
            issues.append(common.Issue(
                "EVIDENCE_MISSING", evidence_rel,
                "synthetic Python probe lacks its declared synthetic identity",
                "runtime_identity"))
        return
    try:
        payload = common.loads_strict(output)
    except (TypeError, ValueError):
        payload = None
    if not isinstance(payload, Mapping):
        issues.append(common.Issue(
            "EVIDENCE_MISSING", evidence_rel,
            "Python probe output is not a recognized JSON identity document",
            "runtime_identity"))
        return
    observed_executable = payload.get("executable")
    observed_implementation = payload.get("implementation")
    observed_version = payload.get("version")
    observed_platform = payload.get("platform")
    if not isinstance(observed_executable, str) or \
            _normalized_path(observed_executable) != _normalized_path(executable):
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "Python probe executable disagrees with the receipt",
                                   "runtime_identity"))
    if not isinstance(observed_implementation, str) or \
            observed_implementation != implementation:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "Python probe implementation disagrees with the receipt",
                                   "runtime_identity"))
    if not isinstance(observed_version, str) or observed_version != version:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "Python probe version disagrees with the receipt",
                                   "runtime_identity"))
    if not isinstance(observed_platform, str) or observed_platform != platform:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel,
                                   "Python probe platform disagrees with the receipt",
                                   "runtime_identity"))


def _validate_runtime_receipt(root: Path, base: Path, rel_value: str, evidence_rel: str,
                              artifacts: Mapping[str, str], event: Mapping[str, Any],
                              issues: list[common.Issue]) -> dict[str, Any] | None:
    loaded = _evidence_json(root, base, rel_value, evidence_rel, issues, "runtime_missing")
    if loaded is None:
        return None
    path, doc = loaded
    before = len(issues)

    def fail(detail: str, subtype: str) -> None:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel, detail, subtype))

    artifact_rel = (Path(*evidence_rel.split("/")).parent / Path(*rel_value.split("/"))).as_posix()
    if artifacts.get(artifact_rel) != common.sha256_file(path):
        fail("runtime receipt is not bound by the verification event", "runtime_binding")
    if doc.get("schema_version") != _EVIDENCE_BINDING_VERSION or \
            doc.get("document_type") != "runtime_receipt_v2":
        fail("runtime receipt schema/document_type is invalid", "runtime_schema")
    if not _runtime_id_allowed(doc.get("runtime_id")):
        fail("runtime_id is not in the allowed runtime policy", "runtime_policy")
    executable = doc.get("resolved_executable_path_at_capture")
    if not isinstance(executable, str) or not os.path.isabs(executable):
        fail("runtime receipt lacks an absolute resolved executable path", "runtime_identity")
    if not common.valid_sha256(doc.get("executable_sha256_at_capture")):
        fail("runtime receipt lacks the captured executable hash", "runtime_identity")
    if not isinstance(doc.get("reported_implementation"), str) or \
            not doc["reported_implementation"] or not isinstance(doc.get("reported_version"), str):
        fail("runtime receipt lacks implementation/version identity", "runtime_identity")
    if not isinstance(doc.get("platform"), str) or not doc["platform"]:
        fail("runtime receipt lacks platform identity", "runtime_identity")
    if not common.valid_timestamp(doc.get("capture_time")):
        fail("runtime receipt capture_time is invalid", "runtime_time")
    probe_argv = doc.get("probe_argv")
    if not isinstance(probe_argv, list) or not probe_argv or \
            not all(isinstance(item, str) for item in probe_argv):
        fail("runtime receipt lacks actual probe argv", "runtime_probe")
    elif not _runtime_probe_matches(probe_argv, executable):
        fail("runtime probe executable does not resolve to the captured executable",
             "runtime_probe_identity")
    if doc.get("probe_exit_code") != 0:
        fail("runtime probe did not exit 0", "runtime_probe")
    output_rel = doc.get("raw_probe_output_path")
    output_sha = doc.get("raw_probe_output_sha256")
    probe_raw = b""
    if not isinstance(output_rel, str) or not common.valid_sha256(output_sha):
        fail("runtime receipt lacks raw probe output/hash", "runtime_probe")
    else:
        output_path = _resolve_evidence_file(base, output_rel, evidence_rel, issues,
                                             "runtime_probe")
        if output_path is not None:
            probe_raw = output_path.read_bytes()
            if common.sha256_file(output_path) != output_sha:
                fail("runtime probe output hash is tampered", "runtime_probe")
    if isinstance(executable, str) and isinstance(doc.get("reported_implementation"), str) \
            and isinstance(doc.get("reported_version"), str):
        _runtime_identity_matches(doc.get("runtime_id"), executable,
                                  doc["reported_implementation"],
                                  doc["reported_version"], str(doc.get("platform", "")),
                                  probe_raw, issues, evidence_rel)
    return {"document": doc, "path": path, "rel": rel_value,
            "executable": executable, "capture_time": doc.get("capture_time"),
            "ok": len(issues) == before}


def _validate_command_receipt(root: Path, base: Path, rel_value: str, evidence_rel: str,
                              artifacts: Mapping[str, str], runtime: Mapping[str, Any],
                              inventory_sha: str, task_id: str, round_id: str,
                              frozen_task: Mapping[str, Any],
                              issues: list[common.Issue]) -> tuple[dict[str, Any] | None, int]:
    loaded = _evidence_json(root, base, rel_value, evidence_rel, issues, "command_receipt")
    if loaded is None:
        return None, 0
    path, doc = loaded
    before = len(issues)

    def fail(detail: str, subtype: str) -> None:
        issues.append(common.Issue("EVIDENCE_MISSING", evidence_rel, detail, subtype))

    artifact_rel = (Path(*evidence_rel.split("/")).parent / Path(*rel_value.split("/"))).as_posix()
    if artifacts.get(artifact_rel) != common.sha256_file(path):
        fail("command receipt is not bound by the verification event", "command_binding")
    if doc.get("schema_version") != _EVIDENCE_BINDING_VERSION or \
            doc.get("document_type") != "command_receipt_v2":
        fail("command receipt schema/document_type is invalid", "command_schema")
    if doc.get("task_id") != task_id or doc.get("round_id") != round_id:
        fail("command receipt identity disagrees", "command_identity")
    if not isinstance(doc.get("run_id"), str) or not doc["run_id"]:
        fail("command receipt lacks run_id", "command_schema")
    if doc.get("runtime_receipt_path") != runtime.get("rel") or \
            doc.get("runtime_receipt_sha256") != common.sha256_file(runtime["path"]):
        fail("command receipt does not reference the verification runtime receipt",
             "command_runtime")
    if doc.get("submitted_inventory_sha256") != inventory_sha:
        fail("command receipt does not reference the accepted submitted inventory",
             "command_inventory")
    argv = doc.get("actual_argv")
    if not isinstance(argv, list) or not argv or not all(isinstance(item, str) for item in argv):
        fail("command receipt lacks actual argv", "command_argv")
        return None, 0
    display = doc.get("command")
    if display is not None and (not isinstance(display, str)
                                or not _display_matches_argv(display, argv)):
        fail("command receipt display text conflicts with actual argv",
             "command_argv_conflict")
    executable = runtime.get("executable")
    if not isinstance(executable, str) or _normalized_path(argv[0]) != _normalized_path(executable):
        fail("command argv[0] does not resolve to the captured runtime executable",
             "command_runtime")
    cwd = doc.get("cwd_at_run")
    frozen_cwd = frozen_task.get("execution_root")
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        fail("command receipt lacks an absolute cwd", "command_cwd")
    elif isinstance(frozen_cwd, str) and _normalized_path(cwd) != _normalized_path(frozen_cwd):
        fail("command cwd is not the frozen round execution root", "command_cwd")
    started, ended = doc.get("started_at"), doc.get("ended_at")
    if not common.valid_timestamp(started) or not common.valid_timestamp(ended) or started > ended:
        fail("command receipt start/end times are invalid", "command_time")
    elif isinstance(runtime.get("capture_time"), str) and started < runtime["capture_time"]:
        fail("command started before the runtime receipt was captured", "command_time")
    if isinstance(doc.get("exit_code"), bool) or not isinstance(doc.get("exit_code"), int):
        fail("command receipt lacks an integer exit code", "command_exit")
    for field in ("stdout", "stderr"):
        output_rel = doc.get(field + "_path")
        output_sha = doc.get(field + "_sha256")
        if not isinstance(output_rel, str) or not common.valid_sha256(output_sha):
            fail(f"command receipt lacks raw {field} path/hash", "command_output")
            continue
        output_path = _resolve_evidence_file(base, output_rel, evidence_rel, issues,
                                             "command_output")
        if output_path is not None and common.sha256_file(output_path) != output_sha:
            fail(f"command raw {field} hash is tampered", "command_output")
    before_fp = doc.get("source_fingerprint_before")
    after_fp = doc.get("source_fingerprint_after")
    expected_fp = {inventory_sha, "sha256:" + inventory_sha}
    if before_fp != after_fp or before_fp not in expected_fp:
        fail("command source fingerprint changed or does not bind the submitted inventory",
             "command_fingerprint")
    return {"document": doc, "argv": argv, "exit_code": doc.get("exit_code"),
            "ok": len(issues) == before}, len(issues) - before


def _validate_verification_v2(root: Path, rel: str, doc: Mapping[str, Any], base: Path,
                              event: Mapping[str, Any], task_id: str, round_id: str,
                              artifacts: Mapping[str, str], contract: Mapping[str, Any],
                              submission: Mapping[str, Any] | None,
                              issues: list[common.Issue]) -> bool:
    before = len(issues)

    def fail(detail: str, subtype: str) -> None:
        issues.append(common.Issue("EVIDENCE_MISSING", rel, detail, subtype))

    if doc.get("schema_version") != _EVIDENCE_BINDING_VERSION or \
            doc.get("document_type") != "verification_v2":
        fail("successful verification requires the v2 evidence schema", "verification_schema")
        return False
    if doc.get("task_id") != task_id or doc.get("round_id") != round_id:
        fail("verification identity disagrees with the event", "verification_identity")
    if doc.get("result") not in ("pass", "passed", "verified"):
        fail("verification result is not a pass", "verification_result")
    if submission is None or submission.get("legacy"):
        fail("successful verification has no accepted v2 submission capture", "submission_anchor")
        return False
    if doc.get("submission_event_id") != submission.get("event_id"):
        fail("verification does not reference the implementation_submitted event",
             "submission_anchor")
    if doc.get("submission_capture_sha256") != submission.get("capture_sha256"):
        fail("verification submission capture hash disagrees", "submission_anchor")
    if doc.get("submitted_inventory_sha256") != submission.get("inventory_sha256"):
        fail("verification submitted inventory hash disagrees", "submission_anchor")
    manifest_rel = contract["manifest"]
    manifest_sha = common.sha256_file(root / Path(*manifest_rel.split("/")))
    if doc.get("historical_manifest_sha256") != manifest_sha:
        fail("verification historical manifest hash disagrees with the dispatch", "verification_manifest")
    runtime_ref = doc.get("runtime_receipt")
    runtime = None
    if not isinstance(runtime_ref, Mapping) or not isinstance(runtime_ref.get("path"), str) or \
            not common.valid_sha256(runtime_ref.get("sha256")):
        fail("verification lacks a runtime receipt reference", "runtime_missing")
    else:
        runtime = _validate_runtime_receipt(
            root, base, runtime_ref["path"], rel, artifacts, event, issues)
        if runtime is not None and runtime_ref["sha256"] != common.sha256_file(runtime["path"]):
            fail("verification runtime receipt hash disagrees", "runtime_binding")
    command_refs = doc.get("command_receipts")
    if not isinstance(command_refs, list) or not command_refs:
        fail("verification lacks command receipt references", "command_receipt")
        command_refs = []
    receipts: list[dict[str, Any]] = []
    for ref in command_refs:
        if not isinstance(ref, Mapping) or not isinstance(ref.get("path"), str) or \
                not common.valid_sha256(ref.get("sha256")):
            fail("command receipt reference is invalid", "command_receipt")
            continue
        if runtime is None:
            continue
        receipt, _ = _validate_command_receipt(
            root, base, ref["path"], rel, artifacts, runtime,
            submission.get("inventory_sha256"), task_id, round_id, contract["task"], issues)
        if receipt is None:
            continue
        path = (base / Path(*ref["path"].split("/"))).resolve(strict=False)
        if path.is_file() and ref["sha256"] != common.sha256_file(path):
            fail("verification command receipt reference hash disagrees", "command_receipt")
        receipts.append(receipt)
    event_time = event.get("occurred_at")
    if common.valid_timestamp(event_time):
        if isinstance(runtime, Mapping) and common.valid_timestamp(runtime.get("capture_time")) \
                and runtime["capture_time"] > event_time:
            fail("runtime receipt was captured after verification publication",
                 "runtime_time")
        for receipt in receipts:
            ended = receipt["document"].get("ended_at")
            if common.valid_timestamp(ended) and ended > event_time:
                fail("command ended after verification publication", "command_time")
    required_commands = _validate_required_command_contract(
        contract["task"], issues, rel, contract.get("plan"))
    for required in required_commands:
        if not any(receipt["exit_code"] == 0 and _argv_matches_required(receipt["argv"], required)
                   for receipt in receipts):
            fail("verification does not cover required command argv: " + " ".join(required),
                 "command_coverage")
    declared = doc.get("acceptance_refs")
    known_acs = {ac.get("id") for goal in contract["goals"].get("goals", [])
                 if isinstance(goal, dict)
                 for ac in goal.get("acceptance_criteria", [])
                 if isinstance(ac, dict) and isinstance(ac.get("id"), str)}
    required_refs = {ref for ref in contract["task"].get("acceptance_refs", [])
                     if isinstance(ref, str)}
    if not isinstance(declared, list) or not declared or not all(isinstance(item, str) for item in declared):
        fail("verification lacks acceptance coverage", "acceptance_coverage")
    else:
        unknown = sorted(set(declared) - known_acs)
        if unknown:
            fail("verification references unknown ACs: " + ", ".join(unknown), "acceptance_unknown")
        if required_refs and not required_refs <= set(declared):
            fail("verification does not cover the frozen task acceptance criteria",
                 "acceptance_coverage")
    inventory = None
    inventory_path_value = submission.get("inventory_path")
    if isinstance(inventory_path_value, str):
        try:
            inventory_path = Path(inventory_path_value)
            if inventory_path.is_file() and \
                    common.sha256_file(inventory_path) == submission.get("inventory_sha256"):
                inventory = common.read_json_strict(inventory_path)
            else:
                fail("accepted inventory bytes changed after submission", "submission_anchor")
        except (OSError, UnicodeDecodeError, ValueError):
            fail("accepted inventory is unreadable", "submission_anchor")
    if isinstance(inventory, Mapping):
        report_entry = None
        for entry in inventory.get("entries", []) if isinstance(inventory.get("entries"), list) else []:
            if isinstance(entry, Mapping) and entry.get("path") == submission.get("report_rel"):
                report_entry = entry
        if report_entry is None or report_entry.get("sha256") != submission.get("report_sha256"):
            fail("snapshot report bytes do not match the earlier submitted report hash",
                 "submission_report")
    return len(issues) == before


def _check_verification_evidence(root: Path, event: Mapping[str, Any], task_id: str, round_id: str,
                                 artifacts: Mapping[str, str], issues: list[common.Issue],
                                 state: "_State") -> bool:
    candidates = [rel for rel in artifacts if rel.startswith("artifacts/verification/")]
    if not candidates:
        issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                   f"{event.get('event_type')} for {task_id} lacks an independent "
                                   "verification artifact", "verification_evidence"))
        return False
    strict = event.get("event_type") == "task_verified"
    contract = _frozen_contract(root, state, task_id, round_id, issues)
    if contract is None:
        return False
    frozen_task = contract["task"]
    frozen_goals = contract["goals"]
    known_acs = {ac.get("id") for goal in frozen_goals.get("goals", [])
                 if isinstance(goal, dict)
                 for ac in goal.get("acceptance_criteria", [])
                 if isinstance(ac, dict) and isinstance(ac.get("id"), str)}
    required_refs = {ref for ref in frozen_task.get("acceptance_refs", [])
                     if isinstance(ref, str)}
    required_commands = _validate_required_command_contract(
        frozen_task, issues, candidates[0] if candidates else common.EVENT_LOG_PATH,
        contract.get("plan"))
    evidence_index = _load_evidence_index(root, artifacts, issues) if strict else {}
    if strict:
        ok = False
        submission = state.submissions.get((task_id, round_id))
        for rel in sorted(candidates):
            doc_path = common.safe_join(root, rel, must_exist=True, must_be_file=True)
            doc = _load_json_rel(root, rel, issues)
            if doc is None:
                continue
            if doc.get("document_type") != "verification_v2":
                continue
            if _validate_verification_v2(root, rel, doc, doc_path.parent, event, task_id,
                                         round_id, artifacts, contract, submission, issues):
                ok = True
        if not any((_load_json_rel(root, rel, []) or {}).get("document_type") == "verification_v2"
                   for rel in sorted(candidates)):
            issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                       "successful verification lacks a verification_v2 document",
                                       "verification_schema"))
        return ok
    ok = False
    for rel in sorted(candidates):
        doc_path = common.safe_join(root, rel, must_exist=True, must_be_file=True)
        doc = _load_json_rel(root, rel, issues)
        if doc is None:
            continue
        if doc.get("document_type") in ("runtime_receipt_v2", "command_receipt_v2",
                                        "submission_capture_v2", "candidate_inventory_v2",
                                        "raw_object_index_v2"):
            continue
        before = len(issues)
        base_dir = doc_path.parent
        if doc.get("task_id") != task_id:
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "verification evidence task_id does not match the event",
                                       "verification_identity"))
        if doc.get("round_id") != round_id:
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "verification evidence round_id does not match the event",
                                       "verification_identity"))
        commands = doc.get("commands")
        result = doc.get("result")
        if not isinstance(commands, list) or not commands:
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "verification evidence lacks command results", "commands"))
            continue
        command_problems = 0
        for entry in commands:
            if not isinstance(entry, dict):
                command_problems += 1
                continue
            command = entry.get("command")
            argv = entry.get("argv")
            if not isinstance(command, str) and not (
                    isinstance(argv, list) and argv and all(isinstance(item, str) for item in argv)):
                command_problems += 1
                continue
            if isinstance(entry.get("exit_code"), bool) or not isinstance(entry.get("exit_code"), int):
                command_problems += 1
        if command_problems:
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "verification command entry lacks command/argv/exit_code",
                                       "commands"))
            continue
        if not strict:
            failing = (
                result in ("fail", "failed", "verification_failed")
                or any(entry.get("exit_code") != 0 for entry in commands)
            )
            if not failing:
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "verification_failed requires genuine failure evidence",
                                           "verification_result"))
            if len(issues) == before:
                ok = True
            continue
        if result not in ("pass", "passed", "verified"):
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "task_verified requires a passing result", "verification_result"))
        if any(entry.get("exit_code") != 0 for entry in commands):
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "task_verified requires every command exit status 0",
                                       "verification_result"))
        actual_argvs: list[tuple[list[str], int]] = []
        for entry in commands:
            argv = entry.get("argv")
            if not isinstance(argv, list) or not argv or not all(isinstance(item, str) for item in argv):
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "successful verification requires structured actual argv",
                                           "command_argv"))
                continue
            command = entry.get("command")
            if command is not None and (not isinstance(command, str)
                                        or not _display_matches_argv(command, argv)):
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "display command does not match the actual argv",
                                           "command_argv_conflict"))
            actual_argvs.append((argv, entry.get("exit_code")))
        for argv, _ in actual_argvs:
            if required_commands and not any(
                    _executable_matches(argv[0], required[0]) for required in required_commands):
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "command executable identity does not match the declared "
                                           "interpreter/tool policy", "executable_identity"))
                break
        for required in required_commands:
            if not any(exit_code == 0 and _argv_matches_required(argv, required)
                       for argv, exit_code in actual_argvs):
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "verification evidence does not cover required command "
                                           f"argv: {' '.join(required)}", "command_coverage"))
        inventory_rel = doc.get("candidate_inventory") or doc.get("candidate_inventory_path")
        inventory = None
        if not isinstance(inventory_rel, str) or not inventory_rel:
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "verification evidence lacks a candidate inventory",
                                       "candidate_inventory"))
        else:
            inventory_path = _resolve_evidence_file(base_dir, inventory_rel, rel, issues,
                                                    "candidate_inventory")
            if inventory_path is not None:
                declared_inventory_sha = (doc.get("candidate_inventory_file_sha256")
                                          or doc.get("candidate_inventory_sha256"))
                if not common.valid_sha256(declared_inventory_sha):
                    declared_inventory_sha = evidence_index.get(
                        _evidence_repo_path(rel, inventory_rel))
                actual_inventory_sha = common.sha256_file(inventory_path)
                if not common.valid_sha256(declared_inventory_sha) or \
                        declared_inventory_sha != actual_inventory_sha:
                    issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                               "candidate inventory file hash is missing or disagrees",
                                               "candidate_inventory_hash"))
                try:
                    inventory = common.read_json_strict(inventory_path)
                except (OSError, UnicodeDecodeError, ValueError) as exc:
                    issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                               f"candidate inventory is malformed: {exc}",
                                               "candidate_inventory"))
                else:
                    _validate_candidate_inventory(root, rel, inventory, inventory_path, event,
                                                  task_id, round_id, issues)
        fingerprint = doc.get("candidate_fingerprint")
        if isinstance(inventory, dict) and (
                not isinstance(fingerprint, str)
                or fingerprint != _inventory_fingerprint(inventory)):
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "candidate fingerprint is missing, malformed or does not bind "
                                       "the candidate inventory", "fingerprint"))
        for entry in commands:
            for field in ("stdout", "stderr"):
                value, digest = _evidence_output(entry, field)
                if value is None:
                    issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                               f"command raw {field} path is missing", "raw_output"))
                    continue
                indexed = evidence_index.get(_evidence_repo_path(rel, value))
                if common.valid_sha256(digest) and common.valid_sha256(indexed) and digest != indexed:
                    issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                               f"command raw {field} inline hash disagrees with the "
                                               "evidence index", "output_hash"))
                    continue
                digest = digest if common.valid_sha256(digest) else indexed
                if not common.valid_sha256(digest):
                    issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                               f"command raw {field} hash is missing", "raw_output"))
                    continue
                output_path = _resolve_evidence_file(base_dir, value, rel, issues, "raw_output")
                if output_path is not None and common.sha256_file(output_path) != digest:
                    issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                               f"command raw {field} hash is missing or tampered",
                                               "output_hash"))
        declared = doc.get("acceptance_refs")
        if not isinstance(declared, list) or not declared or not all(
                isinstance(item, str) for item in declared):
            issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                       "verification evidence lacks acceptance coverage",
                                       "acceptance_coverage"))
        else:
            unknown = sorted(set(declared) - known_acs)
            if unknown:
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "verification evidence references unknown acceptance "
                                           f"criteria: {', '.join(unknown)}", "acceptance_unknown"))
            if required_refs and not required_refs <= set(declared):
                issues.append(common.Issue("EVIDENCE_MISSING", rel,
                                           "verification evidence does not cover the frozen task "
                                           "acceptance criteria", "acceptance_coverage"))
        if len(issues) == before:
            ok = True
    return ok


def _check_submission(root: Path, event: Mapping[str, Any], task_id: str, round_id: str,
                      artifacts: Mapping[str, str], issues: list[common.Issue],
                      state: "_State") -> None:
    report_rel = _report_rel(task_id, round_id)
    if report_rel not in artifacts:
        issues.append(common.Issue("EVIDENCE_MISSING", report_rel,
                                   "implementation_submitted event does not bind the round report",
                                   "submitted_report"))
        return
    try:
        raw = common.safe_join(root, report_rel, must_exist=True, must_be_file=True).read_bytes()
    except common.GovernanceError as exc:
        issues.append(common.Issue("EVIDENCE_MISSING", report_rel, str(exc), "submitted_report"))
        return
    header = common.parse_report_header(raw)
    if header is None:
        issues.append(common.Issue("EVIDENCE_MISSING", report_rel,
                                   "completion report is not valid UTF-8 YAML", "report_encoding"))
        return
    if header.get("task_id") != task_id:
        issues.append(common.Issue("ROUND_IDENTITY", report_rel,
                                   "completion report task_id disagrees", "report_task"))
    if header.get("round_id") != round_id:
        issues.append(common.Issue("ROUND_IDENTITY", report_rel,
                                   "completion report round_id disagrees", "report_round"))
    status = header.get("implementation_status")
    if status is None:
        issues.append(common.Issue("EVIDENCE_MISSING", report_rel,
                                   "completion report lacks implementation_status", "report_schema"))
    elif status != "submitted":
        issues.append(common.Issue("EVIDENCE_MISSING", report_rel,
                                   f"completion report claims {status!r}; only 'submitted' is a claim",
                                   "report_status"))
    manifest_rel = _manifest_rel(task_id, round_id)
    declared_path = header.get("round_manifest_path")
    if declared_path != manifest_rel:
        issues.append(common.Issue("DISPATCH_MISSING", report_rel,
                                   "completion report round_manifest_path is not the exact report-round "
                                   "package", "report_manifest_path"))
    manifest_path = root / Path(*manifest_rel.split("/"))
    if not manifest_path.is_file():
        issues.append(common.Issue("DISPATCH_MISSING", manifest_rel,
                                   "the report-round package manifest is missing", "submitted_manifest"))
        return
    actual_sha = common.sha256_file(manifest_path)
    if header.get("round_manifest_sha256") != actual_sha:
        issues.append(common.Issue("DISPATCH_MISSING", report_rel,
                                   "completion report round_manifest_sha256 does not match the exact "
                                   "report-round package", "report_manifest_hash"))
    dispatch_event = state.dispatch_events.get((task_id, round_id))
    if dispatch_event is None:
        issues.append(common.Issue("DISPATCH_MISSING", manifest_rel,
                                   "submission has no dispatched package for its own round",
                                   "submitted_report_dispatch"))
        return
    dispatch_hashes = dispatch_event.get("artifact_hashes") or {}
    if dispatch_hashes.get(manifest_rel) != actual_sha:
        issues.append(common.Issue("DISPATCH_MISSING", manifest_rel,
                                   "the report-round dispatch event does not bind the exact manifest "
                                   "hash used by the report", "report_dispatch_hash"))
    has_capture = bool(_document_artifacts(root, artifacts, "submission_capture_v2"))
    capture = _validate_submission_capture(root, event, task_id, round_id, artifacts,
                                           issues, state)
    if capture is None and not has_capture:
        state.submissions[(task_id, round_id)] = {
            "legacy": True,
            "event_id": event.get("event_id"),
            "report_rel": report_rel,
            "report_sha256": artifacts.get(report_rel),
        }


def _validate_transitions(root: Path, events: list[dict[str, Any]], issues: list[common.Issue],
                          state: _State, digest_cache: dict[str, str | None],
                          snapshots: dict[int, dict[str, str]],
                          migrations: list[dict[str, Any]], coverage: dict[str, Any]) -> None:
    dispatch_packages: dict[str, str] = {}
    if events and events[0].get("event_type") != "project_initialized":
        issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                   "the first accepted event must initialize the project", "initialization"))
    for index, event in enumerate(events, start=1):
        event_type = event.get("event_type")
        domain = event.get("state_domain")
        task_id = event.get("task_id")
        round_id = event.get("round_id")
        artifacts = {
            rel: digest for rel, digest in (event.get("artifact_hashes") or {}).items()
            if isinstance(rel, str) and isinstance(digest, str)
        }
        if domain == "project":
            if index > 1 and event_type != "governance_metadata_updated":
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"record {index} is an unexpected project event", "project_event"))
            if event.get("previous_state") not in (None, "initialized"):
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           "project transition must start from initialized",
                                           "project_transition"))
            if event_type == "governance_metadata_updated":
                baselines = [rel for rel in artifacts if rel.startswith("artifacts/events/baselines/")]
                if not baselines:
                    issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                               "metadata transition is not linked to an immutable baseline",
                                               "metadata_baseline"))
            continue
        if not common.valid_task_id(task_id):
            continue
        if domain == "consultation":
            if event_type != "consultation_agreed":
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"unsupported consultation event type {event_type}",
                                           "consultation_event"))
                continue
            if task_id in state.consult_agreed:
                issues.append(common.Issue("WITNESS_CONFLICT", common.EVENT_LOG_PATH,
                                           f"duplicate agreement for {task_id}", "duplicate_agreement"))
            predecessor = witness_predecessor(snapshots, index, task_id, issues)
            declared = event.get("previous_state")
            if predecessor is None:
                if declared != "awaiting_decision":
                    issues.append(common.Issue("WITNESS_CONFLICT", common.EVENT_LOG_PATH,
                                               f"no eligible earlier witness for {task_id}; only "
                                               "awaiting_decision may use the documented default",
                                               "missing_evidence"))
            elif declared != predecessor:
                issues.append(common.Issue("WITNESS_CONFLICT", common.EVENT_LOG_PATH,
                                           f"stale declaration for {task_id}: declared {declared!r} but "
                                           f"the latest earlier position says {predecessor!r}",
                                           "stale_declaration"))
            allowed = common.LEGAL_CONSULTATION_TARGETS.get(str(predecessor if predecessor is not None else declared), set())
            if "agreed" not in allowed and (predecessor if predecessor is not None else declared) != "agreed":
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"illegal consultation transition into agreed for {task_id}",
                                           "illegal_transition"))
            if not any(".zh-cn.md" in rel.casefold() and "user_decision" in rel.casefold()
                       for rel in artifacts):
                issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                           f"consultation_agreed for {task_id} lacks immutable user "
                                           "decision evidence", "user_decision"))
            if not any("consultations/" in rel.casefold() for rel in artifacts):
                issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                           f"consultation_agreed for {task_id} lacks the agreed "
                                           "consultation artifact", "consultation_artifact"))
            state.consult_agreed[task_id] = index
            state.last_consult[task_id] = (index, "agreed")
            continue
        if domain == "execution":
            previous = state.exec_state.get(task_id, "draft")
            declared = event.get("previous_state")
            new_state = str(event.get("new_state"))
            if declared != previous:
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"execution event {index} for {task_id} declares {declared!r} "
                                           f"but the tracked state is {previous!r}",
                                           "stale_previous_state"))
            if (previous, new_state) not in common.LEGAL_EXECUTION_TRANSITIONS:
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"illegal execution transition {previous!r} -> {new_state!r} "
                                           f"for {task_id}", "illegal_transition"))
            if event_type == "task_approved":
                if task_id not in state.consult_agreed:
                    issues.append(common.Issue("ROLE_DENIED", common.EVENT_LOG_PATH,
                                               f"approval of {task_id} without a prior agreed consultation",
                                               "approval_without_consultation"))
                if not any(rel.startswith("task_interactions/") and rel.endswith("/round-manifest.json")
                           for rel in artifacts):
                    issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                               f"approval of {task_id} lacks a bound round manifest",
                                               "approval_package"))
            if event_type == "implementation_submitted":
                _check_submission(root, event, task_id, str(round_id), artifacts, issues, state)
                state.submitted.add((task_id, str(round_id)))
            if event_type in ("task_verified", "verification_failed"):
                manifest_candidates = [rel for rel in artifacts if rel.endswith("/round-manifest.json")]
                if not manifest_candidates:
                    issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                               f"{event_type} for {task_id} lacks a round manifest",
                                               "verification_round"))
                if event_type == "task_verified" and (task_id, str(round_id)) not in state.submitted:
                    issues.append(common.Issue("EVIDENCE_MISSING", common.EVENT_LOG_PATH,
                                               f"verification of {task_id} without a prior submission event",
                                               "verification_without_submission"))
                if _check_verification_evidence(root, event, task_id, str(round_id), artifacts,
                                                issues, state):
                    state.verified.add((task_id, str(round_id)))
            state.exec_state[task_id] = new_state
            state.last_exec[task_id] = (index, new_state)
            continue
        if domain == "dispatch":
            if event_type != "task_dispatched":
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"unsupported dispatch event type {event_type}", "dispatch_event"))
                continue
            if event.get("previous_state") != "not_dispatched":
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"record {index} dispatch transition must start from not_dispatched",
                                           "dispatch_transition"))
            key = (task_id, str(round_id))
            if key in state.dispatch_events:
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"duplicate dispatch for {task_id}/{round_id}", "duplicate_dispatch"))
            manifest_rel = _manifest_rel(task_id, str(round_id))
            if artifacts.get(manifest_rel) is None:
                issues.append(common.Issue("DISPATCH_MISSING", manifest_rel,
                                           "dispatch event does not bind the current round manifest",
                                           "manifest_binding"))
            else:
                try:
                    info = verify_package(root, manifest_rel)
                except (PackageError, OSError, ValueError) as exc:
                    issues.append(common.Issue("PACKAGE_HASH", manifest_rel,
                                               f"dispatched package is invalid: {exc}", "package"))
                else:
                    dispatch_packages[manifest_rel] = info["manifest_sha256"]
            _check_release_and_storage(root, event, task_id, str(round_id), artifacts, issues,
                                       migrations, coverage)
            state.dispatch_events[key] = event
            state.last_dispatch[task_id] = (index, "dispatched")
            coverage.setdefault("dispatches", []).append(f"{task_id}/{round_id}")
            continue
        if domain == "round":
            if event_type != "task_superseded":
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"unsupported round event type {event_type}", "round_event"))
                continue
            if (task_id, str(round_id)) not in state.dispatch_events:
                issues.append(common.Issue("EVENT_CHAIN", common.EVENT_LOG_PATH,
                                           f"supersede of {task_id}/{round_id} without a prior dispatch",
                                           "supersede_without_dispatch"))
            superseded_rel = f"artifacts/dispatch/{task_id}-{round_id}-superseded.json"
            if superseded_rel not in artifacts:
                issues.append(common.Issue("EVIDENCE_MISSING", superseded_rel,
                                           "supersede event lacks its immutable record", "supersede_record"))
            else:
                doc = _load_json_rel(root, superseded_rel, issues)
                if doc is not None:
                    if doc.get("task_id") != task_id or doc.get("round_id") != round_id:
                        issues.append(common.Issue("ROUND_IDENTITY", superseded_rel,
                                                   "supersede record identity disagrees", "supersede_identity"))
                    replacement = doc.get("replacement_round_id")
                    if not common.valid_round_id(replacement) or replacement == round_id:
                        issues.append(common.Issue("ROUND_IDENTITY", superseded_rel,
                                                   "supersede record lacks a distinct replacement round",
                                                   "replacement_round"))
                    migration_rel = doc.get("migration_record")
                    if isinstance(migration_rel, str):
                        if migration_rel not in artifacts:
                            issues.append(common.Issue("EVIDENCE_MISSING", migration_rel,
                                                       "supersede migration record is not hash-bound",
                                                       "migration_binding"))
                        elif not any(record["path"] == migration_rel for record in migrations):
                            issues.append(common.Issue("BASELINE_MISSING", migration_rel,
                                                       "supersede migration record is unreadable",
                                                       "migration"))
            state.superseded.setdefault(task_id, set()).add(str(round_id))
            continue
    _check_consultation_reset(snapshots, state.consult_agreed, issues)


def _check_ledger_agreement(status: Mapping[str, Any], state: _State,
                            issues: list[common.Issue],
                            snapshots: Mapping[int, Mapping[str, str]]) -> None:
    log = status.get("governance_event_log")
    if isinstance(log, Mapping):
        project_events = [event for event in state.events if event.get("state_domain") == "project"]
        if project_events and log.get("status") != project_events[-1].get("new_state"):
            issues.append(common.Issue("EVENT_CHAIN", common.LIVE_LEDGER_PATH,
                                       "live ledger governance_event_log.status disagrees with the "
                                       "final project event", "ledger_project"))
    tasks = common.task_index(status)
    for task_id, task in tasks.items():
        declared_consult = task.get("consultation_status")
        recorded_consult = state.last_consult.get(task_id)
        if recorded_consult is not None:
            if declared_consult != "agreed":
                issues.append(common.Issue("WITNESS_CONFLICT", common.LIVE_LEDGER_PATH,
                                           f"tracked agreement for {task_id} cannot be reset to "
                                           f"{declared_consult!r}", "ledger_consultation"))
        else:
            latest_position = None
            latest_states: set[str] = set()
            for position, states in snapshots.items():
                if task_id not in states:
                    continue
                if latest_position is None or position > latest_position:
                    latest_position = position
                    latest_states = {states[task_id]}
                elif position == latest_position:
                    latest_states.add(states[task_id])
            if len(latest_states) > 1:
                issues.append(common.Issue("WITNESS_CONFLICT", common.LIVE_LEDGER_PATH,
                                           f"latest metadata witness for {task_id} conflicts at "
                                           f"position {latest_position}", "ledger_consultation"))
            else:
                witnessed = next(iter(latest_states), None)
                if declared_consult == "agreed":
                    issues.append(common.Issue("WITNESS_CONFLICT", common.LIVE_LEDGER_PATH,
                                               f"ledger consultation state for {task_id} claims agreed without "
                                               "an agreement event", "ledger_consultation"))
                elif declared_consult == "not_started":
                    if witnessed is not None and witnessed != "not_started":
                        issues.append(common.Issue("EVENT_CHAIN", common.LIVE_LEDGER_PATH,
                                                   f"ledger consultation state for {task_id} is not_started but "
                                                   f"the latest metadata witness is {witnessed!r}",
                                                   "ledger_consultation"))
                elif declared_consult in common.CONSULTATION_VOCABULARY:
                    if witnessed is None:
                        issues.append(common.Issue("WITNESS_CONFLICT", common.LIVE_LEDGER_PATH,
                                                   f"ledger consultation state for {task_id} has no metadata "
                                                   "witness", "ledger_consultation"))
                    elif witnessed != declared_consult:
                        issues.append(common.Issue("EVENT_CHAIN", common.LIVE_LEDGER_PATH,
                                                   f"ledger consultation state for {task_id} disagrees with the "
                                                   f"latest metadata witness {witnessed!r}",
                                                   "ledger_consultation"))
        declared_exec = task.get("execution_status")
        recorded_exec = state.last_exec.get(task_id)
        if declared_exec != "draft":
            if recorded_exec is None:
                issues.append(common.Issue("EVIDENCE_MISSING", common.LIVE_LEDGER_PATH,
                                           f"ledger execution state for {task_id} has no recorded event",
                                           "ledger_execution"))
            elif declared_exec != recorded_exec[1]:
                issues.append(common.Issue("EVENT_CHAIN", common.LIVE_LEDGER_PATH,
                                           f"ledger execution state for {task_id} disagrees with the final "
                                           "execution event", "ledger_execution"))
        declared_dispatch = task.get("dispatch_status")
        recorded_dispatch = state.last_dispatch.get(task_id)
        if declared_dispatch == "dispatched":
            if recorded_dispatch is None:
                issues.append(common.Issue("DISPATCH_MISSING", common.LIVE_LEDGER_PATH,
                                           f"ledger says {task_id} is dispatched but no dispatch event exists",
                                           "ledger_dispatch"))
            else:
                if task.get("round_id") != state.dispatch_event_round(task_id):
                    issues.append(common.Issue("ROUND_IDENTITY", common.LIVE_LEDGER_PATH,
                                               f"ledger round_id for {task_id} is not the dispatched round",
                                               "ledger_round"))
                manifest_rel = _manifest_rel(task_id, str(task.get("round_id")))
                digest = state.dispatch_manifest_digest(task_id)
                manifest_path = state.root / Path(*manifest_rel.split("/"))
                if digest is None:
                    issues.append(common.Issue("DISPATCH_MISSING", common.LIVE_LEDGER_PATH,
                                               f"current round of {task_id} has no dispatched manifest",
                                               "current_round_dispatch"))
                elif not manifest_path.is_file():
                    issues.append(common.Issue("DISPATCH_MISSING", manifest_rel,
                                               "current round manifest is missing though dispatched",
                                               "current_round_manifest"))
                elif digest != common.sha256_file(manifest_path):
                    issues.append(common.Issue("DISPATCH_MISSING", manifest_rel,
                                               "current round manifest hash is not the dispatched hash",
                                               "current_round_hash"))
        elif declared_dispatch == "superseded":
            issues.append(common.Issue("EVENT_CHAIN", common.LIVE_LEDGER_PATH,
                                       f"ledger cannot leave {task_id} in superseded dispatch state",
                                       "ledger_dispatch"))
        superseded = task.get("superseded_rounds")
        if isinstance(superseded, list):
            for entry in superseded:
                if isinstance(entry, Mapping):
                    round_id = entry.get("round_id")
                    if round_id not in state.superseded.get(task_id, set()):
                        issues.append(common.Issue("EVENT_CHAIN", common.LIVE_LEDGER_PATH,
                                                   f"ledger superseded round {round_id} of {task_id} has "
                                                   "no supersede event", "ledger_supersede"))


def analyze(root: Path, status: Mapping[str, Any] | None = None) -> common.Result:
    """Run every event-level check and return the accumulated result."""
    root = Path(root)
    result = common.Result("event_check", "execution")
    events, raw, issues = load_events(root)
    if status is None:
        try:
            status = common.read_json_strict(root / common.LIVE_LEDGER_PATH)
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            result.unable = True
            result.add("EVIDENCE_MISSING", common.LIVE_LEDGER_PATH,
                       f"unreadable live status ledger: {exc}", "ledger_missing")
            result.coverage["events"] = 0
            return result
    result.extend(issues)
    if not events:
        result.unable = True
        return result
    digest_cache: dict[str, str | None] = {}
    event_ids: set[str] = set()
    for index, event in enumerate(events, start=1):
        _validate_event_fields(event, index, result.issues, digest_cache, root, event_ids)
    _check_chain(events, result.issues)
    snapshots = witness_snapshots(root, events, result.issues)
    migrations, migration_issues = common.load_migrations(root)
    result.extend(migration_issues)
    state = _State()
    state.events = events
    state.root = root

    def dispatch_event_round(task_id: str) -> str | None:
        latest = None
        for (candidate_task, round_id), _ in state.dispatch_events.items():
            if candidate_task == task_id:
                latest = round_id
        return latest

    def dispatch_manifest_digest(task_id: str) -> str | None:
        latest = None
        for (candidate_task, round_id), event in state.dispatch_events.items():
            if candidate_task != task_id:
                continue
            latest = (event.get("artifact_hashes") or {}).get(_manifest_rel(task_id, round_id))
        return latest if isinstance(latest, str) else None

    state.dispatch_event_round = dispatch_event_round  # type: ignore[attr-defined]
    state.dispatch_manifest_digest = dispatch_manifest_digest  # type: ignore[attr-defined]
    _validate_transitions(root, events, result.issues, state, digest_cache, snapshots,
                          migrations, result.coverage)
    _check_ledger_agreement(status, state, result.issues, snapshots)
    bound_baselines: list[str] = []
    for event in events:
        hashes = event.get("artifact_hashes")
        if not isinstance(hashes, Mapping):
            continue
        for rel in hashes:
            if (isinstance(rel, str) and rel.startswith("artifacts/events/baselines/")
                    and rel.endswith("/inventory.json") and rel not in bound_baselines):
                bound_baselines.append(rel)
    for baseline in bound_baselines:
        result.extend(common.validate_baseline_binding(root, baseline, events))
    result.coverage["baselines_bound"] = bound_baselines
    result.coverage.update({
        "events": len(events),
        "event_log_bytes": len(raw),
        "witness_positions": len(snapshots),
        "tasks": len(common.task_index(status)),
    })
    result.limit("Hash chains detect repository-record tampering only; they are not an "
                 "external timestamp, signature or OS immutability boundary.")
    result.limit("Provider receipt and implementation start are not observable offline; publication "
                 "is not provider acceptance.")
    if any(event.get("event_type") == "task_verified" for event in events):
        result.limit("Verification evidence is validated structurally; semantic correctness of the "
                     "independent review is outside this offline checker.")
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    result = analyze(args.root)
    result.mode = "check"
    print(json.dumps(result.payload(), ensure_ascii=False))
    return result.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
