"""Abstract broker adapter. Every order passes: mode guard -> compliance -> rate limit."""
from __future__ import annotations

from abc import ABC, abstractmethod
from datetime import datetime
from enum import Enum

from propdesk.brokers.ratelimit import OrderRateLimiter
from propdesk.compliance.guards import ComplianceGate, check_broker_allowed
from propdesk.core.models import Candle, OrderAck, OrderRequest, Position, Timeframe


class Mode(str, Enum):
    PAPER = "paper"      # no broker order calls at all
    TESTNET = "testnet"  # exchange sandbox (Delta only)
    LIVE = "live"


class OrderPathNotVerified(RuntimeError):
    """Raised for live orders through an adapter whose order path has not passed the Phase 1 gate."""


class PaperModeOrder(RuntimeError):
    """Adapters never send orders in paper mode; the paper engine simulates fills instead."""


class BrokerAdapter(ABC):
    name: str = ""

    def __init__(self, mode: Mode, limiter: OrderRateLimiter, gate: ComplianceGate,
                 order_path_verified: bool = False) -> None:
        check_broker_allowed(self.name)
        self.mode, self.limiter, self.gate = mode, limiter, gate
        self.order_path_verified = order_path_verified

    # ---- market data ----
    @abstractmethod
    async def candles(self, symbol: str, tf: Timeframe, start: datetime, end: datetime) -> list[Candle]: ...

    # ---- orders ----
    async def place_order(self, req: OrderRequest) -> OrderAck:
        if self.mode == Mode.PAPER:
            raise PaperModeOrder(f"{self.name}: paper mode never sends orders")
        if self.mode == Mode.LIVE and not self.order_path_verified:
            raise OrderPathNotVerified(f"{self.name}: live order path not verified (Phase 1 gate)")
        self.gate.check(req)
        await self.limiter.acquire()
        return await self._place_order(req)

    async def cancel_order(self, broker_order_id: str, symbol: str) -> None:
        if self.mode == Mode.PAPER:
            raise PaperModeOrder(f"{self.name}: paper mode never sends orders")
        await self.limiter.acquire()
        await self._cancel_order(broker_order_id, symbol)

    @abstractmethod
    async def _place_order(self, req: OrderRequest) -> OrderAck: ...

    @abstractmethod
    async def _cancel_order(self, broker_order_id: str, symbol: str) -> None: ...

    @abstractmethod
    async def positions(self) -> list[Position]: ...
