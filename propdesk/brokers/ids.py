"""Deterministic client order IDs: retries of the same leg reuse the same ID (idempotent)."""
from __future__ import annotations

import hashlib

PREFIX = "PD"
ID_LEN = 18  # fits Kite's 20-char tag limit


def client_order_id(plan_id: str, leg: str, attempt: int = 0) -> str:
    if not plan_id or not leg or attempt < 0:
        raise ValueError("plan_id and leg are required, attempt >= 0")
    digest = hashlib.sha256(f"{plan_id}|{leg}|{attempt}".encode()).hexdigest()
    return (PREFIX + digest)[:ID_LEN]
