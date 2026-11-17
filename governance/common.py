"""Shared governance primitives for the Personal Agent P0 offline checks.

Standard library only.  The module implements the small amount of machinery the
package, scope, event and project checkers share:

* strict JSON parsing (duplicate keys and non-JSON numbers are rejected);
* RFC 8785 JSON Canonicalization Scheme (JCS) and hash-chain helpers;
* exact repository-relative path validation and reparse/symlink rejection;
* authorization glob matching (``*``, ``?`` and ``**``);
* historical path resolution through the immutable migration record;
* durable-storage receipt validation (REQ-09).

The checkers are read-only.  Nothing in this module writes project files.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import tempfile
import unicodedata
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable, Mapping

STATUS_VOCABULARY = (
    "draft",
    "ready_for_review",
    "approved",
    "implementation_in_progress",
    "implementation_submitted",
    "verification_failed",
    "verified",
)
CONSULTATION_VOCABULARY = (
    "not_started",
    "awaiting_discussion",
    "awaiting_decision",
    "ready_for_review",
    "agreed",
    "rejected",
)
DISPATCH_VOCABULARY = ("not_dispatched", "dispatched", "superseded")
ROUND_VOCABULARY = ("dispatched", "superseded")

ACTOR_ROLES = ("task_steward", "implementation_agent", "discussion_agent")

EVENT_TYPES = {
    "project_initialized",
    "governance_metadata_updated",
    "consultation_agreed",
    "task_approved",
    "task_dispatched",
    "implementation_started",
    "implementation_submitted",
    "verification_failed",
    "task_verified",
    "task_superseded",
    "task_blocked",
}

DOMAIN_STATES = {
    "project": ("initialized",),
    "consultation": CONSULTATION_VOCABULARY,
    "execution": STATUS_VOCABULARY,
    "dispatch": DISPATCH_VOCABULARY,
    "round": ROUND_VOCABULARY,
}

EVENT_DOMAIN = {
    "project_initialized": "project",
    "governance_metadata_updated": "project",
    "consultation_agreed": "consultation",
    "task_approved": "execution",
    "implementation_started": "execution",
    "implementation_submitted": "execution",
    "verification_failed": "execution",
    "task_verified": "execution",
    "task_superseded": "round",
    "task_dispatched": "dispatch",
    "task_blocked": None,
}

# event_type -> required new state (None means the event carries no state change)
EVENT_NEW_STATE = {
    "project_initialized": "initialized",
    "governance_metadata_updated": "initialized",
    "consultation_agreed": "agreed",
    "task_approved": "approved",
    "implementation_started": "implementation_in_progress",
    "implementation_submitted": "implementation_submitted",
    "verification_failed": "verification_failed",
    "task_verified": "verified",
    "task_superseded": "superseded",
    "task_dispatched": "dispatched",
}

LEGAL_EXECUTION_TRANSITIONS = {
    ("draft", "ready_for_review"),
    ("draft", "approved"),
    ("ready_for_review", "approved"),
    ("approved", "implementation_in_progress"),
    ("approved", "implementation_submitted"),
    ("implementation_in_progress", "implementation_submitted"),
    ("implementation_submitted", "verification_failed"),
    ("implementation_submitted", "verified"),
    ("verification_failed", "approved"),
    ("verification_failed", "implementation_submitted"),
}

LEGAL_CONSULTATION_TARGETS = {
    # previous -> allowed consultation_agreed targets
    "not_started": {"agreed"},
    "awaiting_discussion": {"agreed"},
    "awaiting_decision": {"agreed"},
    "ready_for_review": {"agreed"},
}

LIVE_LEDGER_PATH = "DEVELOPMENT_STATUS.json"
EVENT_LOG_PATH = "artifacts/events/governance-events.jsonl"
VIEW_OUTPUTS = {
    "docs/GOVERNANCE_REVIEW.zh-CN.md",
    "TASK_CATALOG.md",
    "TRACEABILITY_MATRIX.md",
}
BLOCKED_SEGMENTS = {".git", "secrets", "credentials", "private_keys"}
RESERVED_WINDOWS_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
GLOB_CHARS = set("*?[]")
FOREIGN_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)


class GovernanceError(ValueError):
    """A contract violation detected while reading governed data."""

    def __init__(self, message: str, *, code: str = "PLAN_REFERENCE", path: str | None = None,
                 subtype: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.path = path
        self.subtype = subtype


class PathSafetyError(GovernanceError):
    def __init__(self, message: str, path: str | None = None, subtype: str | None = None) -> None:
        super().__init__(message, code="PATH_UNSAFE", path=path, subtype=subtype)


class Issue:
    """One stable, JSON-serializable contract finding."""

    __slots__ = ("code", "path", "details", "subtype")

    def __init__(self, code: str, path: str | None = None, details: str = "",
                 subtype: str | None = None) -> None:
        self.code = code
        self.path = path
        self.details = details
        self.subtype = subtype

    def as_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code}
        if self.subtype:
            payload["subtype"] = self.subtype
        if self.path is not None:
            payload["path"] = self.path
        if self.details:
            payload["details"] = self.details
        return payload

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"Issue({self.code!r}, {self.path!r}, {self.details!r})"

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Issue) and self.as_dict() == other.as_dict()


class Result:
    """Accumulated read-only check result with the frozen JSON contract."""

    def __init__(self, tool: str, mode: str | None = None) -> None:
        self.tool = tool
        self.mode = mode
        self.issues: list[Issue] = []
        self.coverage: dict[str, Any] = {}
        self.limitations: list[str] = []
        self.unable = False

    def add(self, code: str, path: str | None = None, details: str = "",
            subtype: str | None = None) -> Issue:
        issue = Issue(code, path, details, subtype)
        self.issues.append(issue)
        return issue

    def add_issue(self, issue: Issue) -> None:
        self.issues.append(issue)

    def extend(self, issues: Iterable[Issue]) -> None:
        self.issues.extend(issues)

    def limit(self, message: str) -> None:
        if message not in self.limitations:
            self.limitations.append(message)

    @property
    def result(self) -> str:
        if self.unable:
            return "error"
        return "fail" if self.issues else "pass"

    @property
    def exit_code(self) -> int:
        return {"pass": 0, "fail": 1, "error": 2}[self.result]

    def payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "tool": self.tool,
            "mode": self.mode,
            "result": self.result,
            "errors": [issue.as_dict() for issue in self.issues],
            "coverage": self.coverage,
            "limitations": self.limitations,
        }
        return payload


# ---------------------------------------------------------------------------
# hashing and canonical JSON


def sha256_bytes(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(Path(path).read_bytes())


def _utf16_key(text: str) -> bytes:
    return text.encode("utf-16-be")


def number_to_jcs(value: float | int) -> str:
    """Serialize a JSON number exactly as ECMAScript ``Number::toString``.

    RFC 8785 requires the ECMAScript shortest round-tripping representation,
    including its thresholds for fixed versus exponential notation.  Python's
    ``repr`` supplies the shortest digits, but normalizes exponents differently,
    so the digits are re-formatted here.
    """
    if isinstance(value, bool):
        raise ValueError("boolean is not a number")
    if isinstance(value, int):
        # RFC 8785 numbers are IEEE 754 doubles.  Integers beyond the exact
        # double range must be rounded like ECMAScript JSON.parse.
        if -9007199254740992 <= value <= 9007199254740992:
            return str(value)
        try:
            return number_to_jcs(float(value))
        except OverflowError as exc:
            raise ValueError("integer is outside the IEEE 754 range") from exc
    if not isinstance(value, float) or not math.isfinite(value):
        raise ValueError("non-finite or non-JSON number")
    if value == 0:
        return "0"
    negative = value < 0
    text = repr(abs(value)).lower()
    if "e" not in text:
        if text.endswith(".0"):
            text = text[:-2]
        return ("-" if negative else "") + text
    mantissa, exponent_text = text.split("e")
    exponent = int(exponent_text)
    integer_part, _, fraction_part = mantissa.partition(".")
    digits = (integer_part + fraction_part).lstrip("0")
    exponent_position = exponent + len(integer_part)
    digits = digits.rstrip("0") or "0"
    length = len(digits)
    if 0 < exponent_position <= 21 and length <= exponent_position:
        body = digits + "0" * (exponent_position - length)
    elif 0 < exponent_position <= 21:
        body = digits[:exponent_position] + "." + digits[exponent_position:]
    elif -6 < exponent_position <= 0:
        body = "0." + "0" * (-exponent_position) + digits
    else:
        power = exponent_position - 1
        body = digits[0]
        if length > 1:
            body += "." + digits[1:]
        body += "e" + ("+" if power >= 0 else "-") + str(abs(power))
    return ("-" if negative else "") + body


def canonicalize(value: Any) -> str:
    """Return the RFC 8785 textual canonical form (no trailing newline)."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        # JSON string escaping matches JSON.stringify for the RFC 8785 subset.
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (int, float)):
        return number_to_jcs(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonicalize(item) for item in value) + "]"
    if isinstance(value, Mapping):
        for key in value:
            if not isinstance(key, str):
                raise ValueError("JSON object keys must be strings")
        items = sorted(value.items(), key=lambda item: _utf16_key(item[0]))
        return "{" + ",".join(
            canonicalize(key) + ":" + canonicalize(item) for key, item in items
        ) + "}"
    raise ValueError(f"value is not representable in RFC 8785 JSON: {type(value).__name__}")


def canonical_bytes(value: Any) -> bytes:
    return canonicalize(value).encode("utf-8")


def compute_event_hash(event: Mapping[str, Any]) -> str:
    body = {key: value for key, value in event.items() if key != "event_hash"}
    return sha256_bytes(canonical_bytes(body))


# ---------------------------------------------------------------------------
# strict JSON loading


class _DuplicateKey(ValueError):
    pass


def _pairs_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateKey(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _reject_constant(text: str) -> Any:
    raise ValueError(f"non-JSON numeric literal: {text}")


def _check_finite(value: Any) -> None:
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("non-finite JSON number")
    if isinstance(value, list):
        for item in value:
            _check_finite(item)
    elif isinstance(value, dict):
        for item in value.values():
            _check_finite(item)


def loads_strict(raw: bytes | str) -> Any:
    """Parse JSON rejecting duplicate keys, NaN/Infinity and non-finite numbers."""
    if isinstance(raw, bytes):
        text = raw.decode("utf-8")
    elif isinstance(raw, str):
        text = raw
    else:  # pragma: no cover - programming error
        raise TypeError("raw JSON must be bytes or str")
    value = json.loads(text, object_pairs_hook=_pairs_hook, parse_constant=_reject_constant)
    _check_finite(value)
    return value


def read_json_strict(path: Path) -> Any:
    return loads_strict(Path(path).read_bytes())


# ---------------------------------------------------------------------------
# path safety


def normalize_relpath(rel: str) -> str:
    return unicodedata.normalize("NFC", rel)


def validate_relpath(rel: Any, *, allow_glob: bool = False,
                     allow_missing: bool = False) -> str:
    """Return a validated POSIX repository-relative path or raise PathSafetyError."""
    if not isinstance(rel, str) or not rel:
        raise PathSafetyError(f"invalid relative path: {rel!r}", path=str(rel))
    if "\\" in rel:
        raise PathSafetyError("backslash separators are not repository-relative POSIX paths", path=rel)
    if rel.startswith("/") or rel.startswith("~"):
        raise PathSafetyError("absolute or home-relative path is forbidden", path=rel)
    if "\x00" in rel or any(ord(char) < 32 for char in rel):
        raise PathSafetyError("control character in path", path=rel)
    parts = rel.split("/")
    for part in parts:
        if part in ("", ".", ".."):
            raise PathSafetyError("ambiguous or traversal path segment", path=rel)
        if ":" in part:
            raise PathSafetyError("drive/alternate-data-stream separator in path", path=rel)
        if part.endswith(" ") or part.endswith("."):
            raise PathSafetyError("Windows-ambiguous trailing space/dot", path=rel)
        stem = part.split(".", 1)[0].upper()
        if stem in RESERVED_WINDOWS_NAMES:
            raise PathSafetyError(f"reserved Windows device name: {part}", path=rel)
        if not allow_glob and any(char in GLOB_CHARS for char in part):
            raise PathSafetyError("wildcard is not allowed in an exact path", path=rel)
        if part.casefold() in BLOCKED_SEGMENTS:
            raise PathSafetyError("protected path segment", path=rel)
    if rel.casefold().endswith((".pem", ".key", ".p12", ".env")):
        raise PathSafetyError("protected credential-like path", path=rel)
    if rel != unicodedata.normalize("NFC", rel):
        raise PathSafetyError("path is not Unicode NFC-normalized", path=rel)
    return rel


def is_reparse(path: Path) -> bool:
    try:
        info = os.lstat(path)
    except OSError:
        return False
    if stat.S_ISLNK(info.st_mode):
        return True
    return bool(getattr(info, "st_file_attributes", 0) & FOREIGN_REPARSE)


def ensure_no_reparse(root: Path, rel: str) -> Path:
    """Walk each segment below root rejecting symlinks, junctions and reparse points."""
    validate_relpath(rel)
    current = Path(root)
    for part in rel.split("/"):
        current = current / part
        if is_reparse(current):
            raise PathSafetyError("symlink/reparse/junction path is forbidden", path=rel)
    return current


def safe_join(root: Path, rel: str, *, must_exist: bool = False,
              must_be_file: bool = False) -> Path:
    validate_relpath(rel)
    path = ensure_no_reparse(Path(root), rel)
    if must_exist and not path.exists():
        raise PathSafetyError("path does not exist", path=rel, subtype="missing")
    if must_be_file and path.exists() and not path.is_file():
        raise PathSafetyError("path is not a regular file", path=rel)
    return path


def contains_glob(pattern: str) -> bool:
    return any(char in GLOB_CHARS for char in pattern)


def _glob_to_regex(pattern: str) -> str:
    segments = pattern.split("/")
    chunks: list[str] = []
    for index, segment in enumerate(segments):
        last = index == len(segments) - 1
        if segment == "**":
            if last:
                chunks.append(".*")
            else:
                chunks.append("(?:[^/]+/)*")
            continue
        converted = ""
        for char in segment:
            if char == "*":
                converted += "[^/]*"
            elif char == "?":
                converted += "[^/]"
            else:
                converted += re.escape(char)
        chunks.append(converted)
        if not last:
            chunks.append("/")
    return "".join(chunks)


_SCOPE_CACHE: dict[str, re.Pattern[str]] = {}


def matches_scope(path: str, pattern: str) -> bool:
    """Match a repository-relative path against an authorization scope pattern.

    Exact patterns compare case-insensitively (Windows workspace).  Glob
    patterns support ``*``/``?`` inside one segment and a whole-segment ``**``
    that spans zero or more directories, including a trailing ``/**``.
    """
    if not isinstance(path, str) or not isinstance(pattern, str) or not pattern:
        return False
    normalized_path = path.replace("\\", "/").casefold()
    normalized_pattern = pattern.replace("\\", "/").casefold()
    if not contains_glob(normalized_pattern):
        return normalized_path == normalized_pattern
    compiled = _SCOPE_CACHE.get(normalized_pattern)
    if compiled is None:
        compiled = re.compile(_glob_to_regex(normalized_pattern))
        _SCOPE_CACHE[normalized_pattern] = compiled
    return compiled.fullmatch(normalized_path) is not None


def in_scope(rel: str, patterns: Iterable[str]) -> bool:
    return any(matches_scope(rel, pattern) for pattern in patterns)


# ---------------------------------------------------------------------------
# project file discovery


def is_excluded(rel: str, exclusions: Iterable[str]) -> bool:
    for exclusion in exclusions:
        if exclusion.endswith("/"):
            prefix = exclusion[:-1]
            if rel == prefix or rel.startswith(exclusion):
                return True
        elif rel == exclusion:
            return True
    return False


def walk_project(root: Path, exclusions: Iterable[str] = ()) -> tuple[dict[str, Path], list[Issue]]:
    """Return every regular project file outside declared exclusions.

    Directory links are never followed; any link/reparse point is a failure.
    """
    root = Path(root)
    exclusions = list(exclusions)
    files: dict[str, Path] = {}
    issues: list[Issue] = []
    if not root.is_dir():
        return files, [Issue("PATH_UNSAFE", None, f"root is not a directory: {root}")]
    for current, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
        current_path = Path(current)
        rel_dir = current_path.relative_to(root).as_posix()
        rel_prefix = "" if rel_dir == "." else rel_dir + "/"
        kept: list[str] = []
        for name in sorted(dirnames):
            rel = rel_prefix + name
            child = current_path / name
            if is_excluded(rel + "/", exclusions):
                continue
            if is_reparse(child):
                issues.append(Issue("PATH_UNSAFE", rel, "symlink/reparse/junction directory", "link"))
                continue
            kept.append(name)
        dirnames[:] = kept
        for name in sorted(filenames):
            rel = rel_prefix + name
            if is_excluded(rel, exclusions):
                continue
            child = current_path / name
            if is_reparse(child):
                issues.append(Issue("PATH_UNSAFE", rel, "symlink/reparse/junction file", "link"))
                continue
            try:
                if not child.is_file():
                    issues.append(Issue("PATH_UNSAFE", rel, "special file is not allowed", "special"))
                    continue
            except OSError as exc:
                issues.append(Issue("PATH_UNSAFE", rel, f"unreadable path: {exc}", "unreadable"))
                continue
            files[rel] = child
    return files, issues


def casefold_collisions(paths: Iterable[str]) -> list[tuple[str, str]]:
    seen: dict[str, str] = {}
    collisions: list[tuple[str, str]] = []
    for path in paths:
        key = unicodedata.normalize("NFC", path).casefold()
        if key in seen and seen[key] != path:
            collisions.append((seen[key], path))
        else:
            seen[key] = path
    return collisions


# ---------------------------------------------------------------------------
# timestamps and identities


_TIMESTAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$")
_ROUND = re.compile(r"^round-\d{3}$")
_TASK = re.compile(r"^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$")


def valid_timestamp(value: Any) -> bool:
    if not isinstance(value, str) or not _TIMESTAMP.match(value):
        return False
    try:
        datetime.strptime(value.replace("Z", "+00:00"), "%Y-%m-%dT%H:%M:%S%z")
    except ValueError:
        try:
            datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return False
    return True


def valid_round_id(value: Any) -> bool:
    return isinstance(value, str) and bool(_ROUND.match(value))


def valid_task_id(value: Any) -> bool:
    return isinstance(value, str) and bool(_TASK.match(value))


def valid_event_id(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    try:
        uuid.UUID(value)
    except (ValueError, AttributeError):
        return False
    return True


def valid_sha256(value: Any) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(
        char in "0123456789abcdef" for char in value
    )


# ---------------------------------------------------------------------------
# fact source helpers


def iter_tasks(status: Mapping[str, Any]) -> Iterable[tuple[str, Mapping[str, Any]]]:
    for phase in status.get("phases", []) if isinstance(status.get("phases"), list) else []:
        if not isinstance(phase, Mapping):
            continue
        phase_id = phase.get("id")
        for field in ("completed_details", "pending_items"):
            entries = phase.get(field, [])
            if not isinstance(entries, list):
                continue
            for task in entries:
                if isinstance(task, Mapping):
                    yield phase_id, task


def task_index(status: Mapping[str, Any]) -> dict[str, Mapping[str, Any]]:
    index: dict[str, Mapping[str, Any]] = {}
    for _, task in iter_tasks(status):
        task_id = task.get("id") or task.get("task_id")
        if isinstance(task_id, str):
            index[task_id] = task
    return index


def goals_index(goals: Mapping[str, Any]) -> tuple[dict[str, Mapping[str, Any]],
                                                   dict[str, Mapping[str, Any]],
                                                   dict[str, str]]:
    goal_map: dict[str, Mapping[str, Any]] = {}
    ac_map: dict[str, Mapping[str, Any]] = {}
    ac_owner: dict[str, str] = {}
    for goal in goals.get("goals", []) if isinstance(goals.get("goals"), list) else []:
        if not isinstance(goal, Mapping):
            continue
        goal_id = goal.get("id")
        if isinstance(goal_id, str):
            goal_map[goal_id] = goal
        for ac in goal.get("acceptance_criteria", []) if isinstance(
            goal.get("acceptance_criteria"), list
        ) else []:
            if isinstance(ac, Mapping) and isinstance(ac.get("id"), str):
                ac_map[ac["id"]] = ac
                ac_owner[ac["id"]] = str(goal_id)
    return goal_map, ac_map, ac_owner


def has_agreed_consultation(text: str) -> bool:
    return re.search(r"商讨状态\s*[：:]\s*`?agreed`?", text) is not None


def front_matter(text: str) -> dict[str, str]:
    """Parse the simple ``key: value`` YAML front matter used by CURRENT_TASK.md."""
    if not text.startswith("---\n") or "\n---\n" not in text[4:]:
        raise GovernanceError("front matter is missing", code="ROUND_IDENTITY")
    block = text[4:].split("\n---\n", 1)[0]
    front: dict[str, str] = {}
    for line in block.splitlines():
        if ":" in line and not line.lstrip().startswith("#"):
            key, value = line.split(":", 1)
            front[key.strip()] = value.strip()
    return front


# ---------------------------------------------------------------------------
# migration and historical paths


def load_migrations(root: Path) -> tuple[list[dict[str, Any]], list[Issue]]:
    """Load every immutable migration record under artifacts/storage/migrations."""
    root = Path(root)
    directory = root / "artifacts" / "storage" / "migrations"
    records: list[dict[str, Any]] = []
    issues: list[Issue] = []
    if not directory.is_dir():
        return records, issues
    for path in sorted(directory.glob("*.json")):
        rel = path.relative_to(root).as_posix()
        try:
            doc = read_json_strict(path)
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            issues.append(Issue("BASELINE_MISSING", rel, f"unreadable migration record: {exc}", "migration"))
            continue
        if not isinstance(doc, dict):
            issues.append(Issue("BASELINE_MISSING", rel, "migration record must be an object", "migration"))
            continue
        mappings = doc.get("path_mappings")
        valid = isinstance(mappings, list) and all(
            isinstance(entry, dict) and isinstance(entry.get("old"), str)
            and isinstance(entry.get("new"), str) for entry in mappings
        )
        if not valid:
            issues.append(Issue("BASELINE_MISSING", rel, "migration record has invalid mappings", "migration"))
            continue
        records.append({"path": rel, "document": doc})
    return records, issues


def resolve_historical_path(raw: str, migrations: list[dict[str, Any]]) -> str:
    """Resolve an absolute historical location by longest old-prefix match."""
    if not isinstance(raw, str) or not raw:
        return raw
    normalized = raw.replace("\\", "/")
    best: tuple[int, str] | None = None
    for record in migrations:
        for mapping in record["document"]["path_mappings"]:
            old = mapping["old"].replace("\\", "/").rstrip("/")
            new = mapping["new"].replace("\\", "/").rstrip("/")
            if normalized == old or normalized.startswith(old + "/"):
                if best is None or len(old) > best[0]:
                    best = (len(old), new + normalized[len(old):])
    return best[1] if best else raw


def path_is_under(child: Path, parent: Path) -> bool:
    try:
        child = child.resolve(strict=False)
        parent = parent.resolve(strict=False)
    except OSError:
        return False
    return child == parent or parent in child.parents


def is_system_temp(path: Path) -> bool:
    temp_root = Path(tempfile.gettempdir())
    return path_is_under(Path(path), temp_root)


def is_candidate_cache(path: Path) -> bool:
    """True for the runtime candidate-cache tree (``.agent-local/workspaces/...``)."""
    parts = [part.casefold() for part in Path(path).parts]
    return ".agent-local" in parts and "workspaces" in parts


def canonical_location(path: Path) -> str:
    """Canonical absolute location with links, junctions and aliases resolved."""
    return os.path.normcase(os.path.realpath(os.path.abspath(str(path))))


def same_location(left: Path, right: Path) -> bool:
    """True when two declared locations are physically the same object.

    This compares canonical/real paths first, then uses the OS file identity
    (inode/file index) when both locations exist.  Junctions, symlinks and
    hardlink-like aliases therefore cannot masquerade as a second durable copy.
    """
    if canonical_location(left) == canonical_location(right):
        return True
    try:
        return os.path.samefile(str(left), str(right))
    except OSError:
        return False


# ---------------------------------------------------------------------------
# storage receipts


def _baseline_entries(root: Path, rel: str) -> tuple[dict[str, Any] | None, list[Issue]]:
    issues: list[Issue] = []
    try:
        path = safe_join(root, rel, must_exist=True, must_be_file=True)
    except PathSafetyError as exc:
        issues.append(Issue("BASELINE_MISSING", rel, str(exc), exc.subtype or "path"))
        return None, issues
    try:
        doc = read_json_strict(path)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(Issue("BASELINE_MISSING", rel, f"unreadable baseline inventory: {exc}", "malformed"))
        return None, issues
    if not isinstance(doc, dict) or not isinstance(doc.get("entries"), list):
        issues.append(Issue("BASELINE_MISSING", rel, "baseline inventory schema is invalid", "schema"))
        return None, issues
    return doc, issues


def validate_baseline_inventory(root: Path, rel: str) -> tuple[dict[str, Any] | None, list[Issue]]:
    """Validate a baseline inventory's structure, paths and raw bytes."""
    root = Path(root)
    doc, issues = _baseline_entries(root, rel)
    if doc is None:
        return None, issues
    seen: dict[str, str] = {}
    for entry in doc["entries"]:
        if not isinstance(entry, dict):
            issues.append(Issue("BASELINE_MISSING", rel, "baseline entry is not an object", "entry"))
            continue
        entry_rel = entry.get("path")
        try:
            validate_relpath(entry_rel)
        except PathSafetyError as exc:
            issues.append(Issue("PATH_UNSAFE", rel, f"baseline entry path: {exc}", "baseline_entry"))
            continue
        key = unicodedata.normalize("NFC", entry_rel).casefold()
        if key in seen:
            issues.append(Issue("BASELINE_MISSING", rel, f"duplicate/case-colliding baseline path: {entry_rel}", "collision"))
        seen[key] = entry_rel
        if entry.get("type") != "file":
            issues.append(Issue("BASELINE_MISSING", rel, f"unsupported baseline entry type at {entry_rel}", "entry"))
            continue
        if not isinstance(entry.get("bytes"), int) or entry["bytes"] < 0:
            issues.append(Issue("BASELINE_MISSING", rel, f"invalid byte count at {entry_rel}", "entry"))
        if not valid_sha256(entry.get("sha256")):
            issues.append(Issue("BASELINE_MISSING", rel, f"invalid SHA-256 at {entry_rel}", "entry"))
    for field in ("baseline_id", "project_id", "captured_at", "coverage"):
        if not isinstance(doc.get(field), str) or not doc.get(field):
            issues.append(Issue("BASELINE_MISSING", rel, f"baseline inventory lacks {field}", "schema"))
    if not valid_timestamp(doc.get("captured_at")):
        issues.append(Issue("BASELINE_MISSING", rel, "baseline captured_at is not RFC 3339 UTC", "schema"))
    exclusions = doc.get("exclusions")
    if not isinstance(exclusions, list) or not exclusions:
        issues.append(Issue("BASELINE_MISSING", rel, "baseline must declare its exclusions", "schema"))
    else:
        for exclusion in exclusions:
            if not isinstance(exclusion, dict):
                issues.append(Issue("BASELINE_MISSING", rel, "invalid exclusion declaration", "schema"))
                continue
            exrel = exclusion.get("path")
            try:
                validate_relpath(exrel.rstrip("/") if isinstance(exrel, str) else exrel,
                                 allow_glob=False)
            except PathSafetyError as exc:
                issues.append(Issue("PATH_UNSAFE", rel, f"baseline exclusion path: {exc}", "exclusion"))
            if not isinstance(exclusion.get("kind"), str) or not isinstance(exclusion.get("validation"), str):
                issues.append(Issue("BASELINE_MISSING", rel, "exclusion lacks kind/validation", "exclusion"))
    prefix = doc.get("event_log_prefix")
    if not isinstance(prefix, dict) or not isinstance(prefix.get("bytes"), int) or not valid_sha256(prefix.get("sha256")):
        issues.append(Issue("BASELINE_MISSING", rel, "baseline lacks a valid event-log prefix binding", "schema"))
    else:
        log_path = root / EVENT_LOG_PATH
        if log_path.is_file():
            raw = log_path.read_bytes()
            if prefix["bytes"] > len(raw):
                issues.append(Issue("EVENT_CHAIN", rel, "event-log prefix is longer than the log", "prefix"))
            elif sha256_bytes(raw[: prefix["bytes"]]) != prefix["sha256"]:
                issues.append(Issue("EVENT_CHAIN", rel, "event-log prefix hash mismatch", "prefix"))
            elif prefix["bytes"] and not raw[: prefix["bytes"]].endswith(b"\n"):
                issues.append(Issue("EVENT_CHAIN", rel, "event-log prefix ends mid-line", "prefix"))
    return doc, issues


def validate_storage_receipt(root: Path, receipt_rel: str, *,
                             expected_task: str | None = None,
                             expected_round: str | None = None,
                             completion_report_rel: str | None = None,
                             migrations: list[dict[str, Any]] | None = None,
                             ) -> tuple[dict[str, Any] | None, list[Issue], dict[str, Any]]:
    """Validate a storage receipt, both durable stores and required raw objects.

    Returns ``(document, issues, coverage)``.  Historical absolute paths are
    resolved through the immutable migration record before verification; the
    record itself is never rewritten.
    """
    root = Path(root)
    issues: list[Issue] = []
    coverage: dict[str, Any] = {}
    try:
        receipt_path = safe_join(root, receipt_rel, must_exist=True, must_be_file=True)
    except PathSafetyError as exc:
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, str(exc), "missing_receipt"))
        return None, issues, coverage
    try:
        doc = read_json_strict(receipt_path)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, f"unreadable storage receipt: {exc}", "malformed"))
        return None, issues, coverage
    if not isinstance(doc, dict):
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, "storage receipt must be an object", "schema"))
        return None, issues, coverage
    if doc.get("status") != "verified":
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, "storage receipt is not verified", "unverified"))
    if expected_task is not None and doc.get("task_id") != expected_task:
        issues.append(Issue("ROUND_IDENTITY", receipt_rel, "storage receipt task_id disagrees", "storage_task"))
    if expected_round is not None and doc.get("round_id") != expected_round:
        issues.append(Issue("ROUND_IDENTITY", receipt_rel, "storage receipt round_id disagrees", "storage_round"))
    baseline_rel = doc.get("baseline_inventory")
    if not isinstance(baseline_rel, str) or not baseline_rel:
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, "storage receipt lacks baseline_inventory", "schema"))
        return doc, issues, coverage
    baseline, baseline_issues = validate_baseline_inventory(root, baseline_rel)
    issues.extend(baseline_issues)
    if baseline is None:
        return doc, issues, coverage
    baseline_sha = sha256_file(root / baseline_rel)
    if doc.get("baseline_sha256") != baseline_sha:
        issues.append(Issue("BASELINE_MISSING", receipt_rel, "baseline SHA-256 does not match the receipt", "tampered"))
    coverage["baseline_entries"] = len(baseline["entries"])
    if doc.get("files_captured") != len(baseline["entries"]):
        issues.append(Issue("BASELINE_MISSING", baseline_rel, "files_captured disagrees with inventory size", "coverage"))
    if completion_report_rel:
        for entry in baseline["entries"]:
            if isinstance(entry, dict) and entry.get("path") == completion_report_rel:
                issues.append(Issue("STORAGE_INCOMPLETE", completion_report_rel,
                                    "pre-implementation baseline already contains the round report; "
                                    "a current-file inventory cannot prove history", "reconstructed_history"))
    if migrations is None:
        migrations, migration_issues = load_migrations(root)
        issues.extend(migration_issues)
    secondary_inventory = doc.get("secondary_inventory_path")
    if not isinstance(secondary_inventory, str) or not secondary_inventory:
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, "secondary inventory path is missing", "second_copy"))
    else:
        resolved = Path(resolve_historical_path(secondary_inventory, migrations))
        if not resolved.is_absolute():
            resolved = root / resolved
        baseline_path = (root / Path(*baseline_rel.split("/"))).resolve(strict=False)
        resolved_absolute = resolved.resolve(strict=False)
        if same_location(baseline_path, resolved_absolute):
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                "primary baseline inventory and secondary inventory resolve to the "
                                "same physical object; a second durable copy is required",
                                "duplicate_location"))
        if is_system_temp(resolved_absolute) or is_candidate_cache(resolved_absolute):
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                "secondary inventory copy resolves to the system Temp or the "
                                "candidate cache", "second_copy_temp"))
        elif not resolved_absolute.is_file():
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                "secondary inventory copy is missing or unreadable", "second_copy"))
        elif sha256_file(resolved_absolute) != baseline_sha:
            issues.append(Issue("BASELINE_MISSING", receipt_rel,
                                "secondary inventory copy does not match the baseline", "tampered_second_copy"))
        coverage["secondary_inventory"] = resolved_absolute.as_posix()
    primary_raw = doc.get("primary_object_root")
    secondary_raw = doc.get("secondary_object_root")
    if not isinstance(primary_raw, str) or not isinstance(secondary_raw, str):
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, "object roots are not declared", "schema"))
        return doc, issues, coverage
    primary = Path(resolve_historical_path(primary_raw, migrations))
    secondary = Path(resolve_historical_path(secondary_raw, migrations))
    if not primary.is_absolute():
        primary = root / primary
    if not secondary.is_absolute():
        secondary = root / secondary
    primary = primary.resolve(strict=False)
    secondary = secondary.resolve(strict=False)
    if same_location(primary, secondary):
        issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                            "primary and secondary object stores resolve to the same physical "
                            "location; a real second durable copy is required", "duplicate_location"))
    for label, store in (("primary", primary), ("secondary", secondary)):
        if not store.is_dir():
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                f"{label} object store is missing", "object_store"))
        elif is_system_temp(store) or is_candidate_cache(store):
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                f"{label} object store resolves to the system Temp or the "
                                "candidate cache", "temp_only"))
    if primary.is_dir() and secondary.is_dir():
        required = doc.get("all_objects_verified")
        if not isinstance(required, int) or required < 0:
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel, "all_objects_verified is invalid", "schema"))
            required = 0
        names = sorted(path.name for path in primary.iterdir() if path.is_file())
        if len(names) < required:
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                f"object store has {len(names)} objects but {required} were verified", "object_store"))
        verified = 0
        for name in names:
            if not valid_sha256(name):
                issues.append(Issue("BASELINE_MISSING", receipt_rel,
                                    f"object filename is not a SHA-256: {name}", "object_name"))
                continue
            raw = (primary / name).read_bytes()
            if sha256_bytes(raw) != name:
                issues.append(Issue("BASELINE_MISSING", receipt_rel,
                                    f"primary object is tampered: {name}", "tampered_object"))
                continue
            twin = secondary / name
            if not twin.is_file():
                issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                    f"object is missing from the durable second copy: {name}", "second_copy"))
                continue
            if twin.read_bytes() != raw:
                issues.append(Issue("BASELINE_MISSING", receipt_rel,
                                    f"secondary object is tampered: {name}", "tampered_second_copy"))
                continue
            verified += 1
        coverage["objects_verified"] = verified
        coverage["objects_required"] = required
        needed: set[str] = set()
        for entry in baseline["entries"]:
            if isinstance(entry, dict) and valid_sha256(entry.get("sha256")):
                needed.add(entry["sha256"])
        missing_objects = sorted(
            digest for digest in needed
            if not (primary / digest).is_file() or not (secondary / digest).is_file()
        )
        for digest in missing_objects:
            issues.append(Issue("STORAGE_INCOMPLETE", receipt_rel,
                                f"required raw object is missing from a durable store: {digest}",
                                "missing_object"))
        coverage["required_objects"] = len(needed)
        coverage["missing_objects"] = len(missing_objects)
    coverage["primary_object_root"] = primary.as_posix()
    coverage["secondary_object_root"] = secondary.as_posix()
    return doc, issues, coverage


def validate_baseline_binding(root: Path, baseline_rel: str, events: Iterable[Mapping[str, Any]]
                              ) -> list[Issue]:
    """Bind an inventory to the event that first published it and its event head."""
    root = Path(root)
    issues: list[Issue] = []
    try:
        inventory = read_json_strict(root / baseline_rel)
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        return [Issue("BASELINE_MISSING", baseline_rel, f"unreadable baseline: {exc}", "malformed")]
    if not isinstance(inventory, dict):
        return [Issue("BASELINE_MISSING", baseline_rel, "baseline must be an object", "schema")]
    digest = sha256_file(root / baseline_rel)
    binding = None
    for event in events:
        hashes = event.get("artifact_hashes")
        if isinstance(hashes, Mapping) and hashes.get(baseline_rel) == digest:
            binding = event
            break
    if binding is None:
        issues.append(Issue("BASELINE_MISSING", baseline_rel,
                            "baseline is not bound by any accepted event", "unbound"))
        return issues
    if inventory.get("capture_event_head") != binding.get("previous_event_hash"):
        issues.append(Issue("EVENT_CHAIN", baseline_rel,
                            "baseline capture_event_head does not match the binding event's predecessor",
                            "baseline_head"))
    return issues


def parse_report_header(raw: bytes) -> dict[str, str] | None:
    """Extract the small set of scalar completion-report fields without a YAML dep."""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    header: dict[str, str] = {}
    for line in text.splitlines():
        if not line or line.startswith(("#", " ", "\t", "-")):
            continue
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        key = key.strip()
        value = value.strip().strip("'\"")
        if key and key not in header:
            header[key] = value
    return header


def parse_report_changed_files(raw: bytes) -> list[str]:
    """Extract the ``changed_files[].path`` values from a completion report."""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        return []
    paths: list[str] = []
    in_block = False
    for line in text.splitlines():
        stripped = line.strip()
        if not in_block:
            if stripped == "changed_files:":
                in_block = True
            continue
        if not line.startswith((" ", "\t")) and stripped:
            break
        if stripped.startswith("- path:"):
            value = stripped.split(":", 1)[1].strip().strip("'\"")
            if value:
                paths.append(value)
    return paths
