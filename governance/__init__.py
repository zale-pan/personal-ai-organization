"""Offline governance checks for the Personal Agent P0 bootstrap task.

Modules
-------
``common``         shared strict JSON/JCS, path, storage and role helpers
``v2_package``     immutable, path-preserving round package build/verify
``v2_review``      deterministic JSON-to-Markdown review views
``project_check``  layered plan/route/role/evidence/event/view checker
``scope_check``    exact scope and complete-baseline comparison
``event_check``    append-only event chain, temporal witness and dispatch

All checkers are read-only.  They are governance contracts, not OS isolation,
external timestamps, signatures or a backup service.
"""

__all__ = [
    "common",
    "v2_package",
    "v2_review",
    "project_check",
    "scope_check",
    "event_check",
]

__version__ = "0.1.0"
