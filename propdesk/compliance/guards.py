"""Compliance guards evaluated before any order leaves the bot.

* Forex: only INR pairs on NSE currency derivatives (CDS).
* Brokers: only the three approved adapters exist; anything else is refused.
* Static IP: Indian broker orders are blocked unless the VPS public IP matches the
  whitelisted STATIC_IP (verified at startup and periodically).
"""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass

from propdesk.core.models import Exchange, OrderRequest

ALLOWED_BROKERS = frozenset({"zerodha", "delta", "coindcx"})
INR_PAIRS = ("USDINR", "EURINR", "GBPINR", "JPYINR")
INDIAN_EXCHANGES = frozenset({Exchange.NSE, Exchange.BSE, Exchange.NFO, Exchange.CDS})


class ComplianceError(RuntimeError):
    pass


def check_broker_allowed(name: str) -> None:
    if name not in ALLOWED_BROKERS:
        raise ComplianceError(f"broker '{name}' is not an approved broker; only {sorted(ALLOWED_BROKERS)}")


def check_forex(req: OrderRequest) -> None:
    if req.exchange == Exchange.CDS and not req.symbol.upper().startswith(INR_PAIRS):
        raise ComplianceError(f"{req.symbol}: only INR currency pairs {INR_PAIRS} are allowed on CDS")


@dataclass(frozen=True)
class IPCheck:
    ok: bool
    observed: tuple[str, ...]
    reason: str


IPFetcher = Callable[[], Awaitable[str]]


async def verify_static_ip(expected: str, fetchers: Sequence[IPFetcher]) -> IPCheck:
    """All echo services must answer and agree with `expected`; any doubt = not ok."""
    if not expected:
        return IPCheck(False, (), "STATIC_IP not configured")
    if len(fetchers) < 2:
        return IPCheck(False, (), "need at least two independent IP echo services")
    results = await asyncio.gather(*(f() for f in fetchers), return_exceptions=True)
    observed = tuple(r.strip() if isinstance(r, str) else f"error:{type(r).__name__}" for r in results)
    if any(o.startswith("error:") for o in observed):
        return IPCheck(False, observed, "an IP echo service failed")
    if len(set(observed)) != 1:
        return IPCheck(False, observed, "IP echo services disagree")
    if observed[0] != expected:
        return IPCheck(False, observed, f"public IP {observed[0]} != whitelisted {expected}")
    return IPCheck(True, observed, "match")


def default_ip_fetchers() -> list[IPFetcher]:
    import httpx

    async def _get(url: str) -> str:
        async with httpx.AsyncClient(timeout=10) as c:
            r = await c.get(url)
            r.raise_for_status()
            return r.text

    return [lambda: _get("https://api.ipify.org"), lambda: _get("https://checkip.amazonaws.com")]


class ComplianceGate:
    """Holds the latest IP-check result; `check` is called by every adapter before sending."""

    def __init__(self) -> None:
        self.ip_check: IPCheck = IPCheck(False, (), "not checked yet")

    def update_ip(self, result: IPCheck) -> None:
        self.ip_check = result

    def check(self, req: OrderRequest) -> None:
        check_forex(req)
        if req.exchange in INDIAN_EXCHANGES and not self.ip_check.ok:
            raise ComplianceError(f"static IP check failed: {self.ip_check.reason}")
