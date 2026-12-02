"""Broker-neutral domain models shared by adapters, data layer and engine."""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from enum import Enum

IST = timezone(timedelta(hours=5, minutes=30))


class Exchange(str, Enum):
    NSE = "NSE"
    BSE = "BSE"
    NFO = "NFO"
    CDS = "CDS"          # NSE currency derivatives (INR pairs only)
    DELTA = "DELTA"
    COINDCX = "COINDCX"


class Timeframe(str, Enum):
    M5 = "5m"
    M15 = "15m"
    H1 = "1h"
    H4 = "4h"
    D1 = "1d"
    W1 = "1w"

    @property
    def minutes(self) -> int:
        return {"5m": 5, "15m": 15, "1h": 60, "4h": 240, "1d": 1440, "1w": 10080}[self.value]

    @property
    def is_intraday(self) -> bool:
        return self.minutes < 1440


@dataclass(frozen=True)
class Candle:
    exchange: Exchange
    symbol: str
    tf: Timeframe
    start: datetime          # tz-aware bucket start
    open: float
    high: float
    low: float
    close: float
    volume: float = 0.0

    def __post_init__(self) -> None:
        if self.start.tzinfo is None:
            raise ValueError("Candle.start must be timezone-aware")
        if not (self.low <= min(self.open, self.close) and self.high >= max(self.open, self.close)):
            raise ValueError(f"Inconsistent OHLC for {self.symbol} {self.start}")


@dataclass(frozen=True)
class Tick:
    exchange: Exchange
    symbol: str
    ts: datetime             # tz-aware
    price: float
    qty: float = 0.0         # traded quantity in this tick (not cumulative)


class Side(str, Enum):
    BUY = "BUY"
    SELL = "SELL"


class OrderType(str, Enum):
    LIMIT = "LIMIT"
    MARKET = "MARKET"
    STOP_MARKET = "STOP_MARKET"   # Kite SL-M / exchange stop-market
    STOP_LIMIT = "STOP_LIMIT"


class OrderStatus(str, Enum):
    OPEN = "OPEN"
    PARTIAL = "PARTIAL"
    FILLED = "FILLED"
    CANCELLED = "CANCELLED"
    REJECTED = "REJECTED"
    TRIGGER_PENDING = "TRIGGER_PENDING"
    UNKNOWN = "UNKNOWN"


@dataclass(frozen=True)
class OrderRequest:
    exchange: Exchange
    symbol: str
    side: Side
    qty: Decimal
    order_type: OrderType
    client_order_id: str
    price: Decimal | None = None
    trigger_price: Decimal | None = None
    reduce_only: bool = False
    product: str = "MIS"        # broker-specific product (MIS/NRML/CNC for Kite)
    tag: str = ""

    def __post_init__(self) -> None:
        if self.qty <= 0:
            raise ValueError("qty must be positive")
        if self.order_type in (OrderType.LIMIT, OrderType.STOP_LIMIT) and self.price is None:
            raise ValueError(f"{self.order_type} needs price")
        if self.order_type in (OrderType.STOP_MARKET, OrderType.STOP_LIMIT) and self.trigger_price is None:
            raise ValueError(f"{self.order_type} needs trigger_price")


@dataclass
class OrderAck:
    broker_order_id: str
    client_order_id: str
    status: OrderStatus
    raw: dict = field(default_factory=dict)


@dataclass(frozen=True)
class Position:
    exchange: Exchange
    symbol: str
    qty: Decimal               # signed: + long, - short
    avg_price: Decimal
