"""Tick -> candle building and lower-TF -> higher-TF resampling.

Bucket alignment is market-specific:
  * Indian markets (NSE/BSE/NFO): intraday buckets anchor at the session open
    09:15 IST (Kite charts align 5m/15m/60m this way); daily = IST calendar date;
    weekly = Monday-start week in IST.
  * CDS (currency derivatives): anchor 09:00 IST [CONFIRM].
  * Crypto (Delta/CoinDCX): buckets anchor at 00:00 UTC (exchange candle convention).

Rule N14: nothing below 5m is ever produced.
"""
from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, time, timedelta, timezone, tzinfo

from propdesk.core.models import IST, Candle, Exchange, Tick, Timeframe

INDIAN_EXCHANGES = {Exchange.NSE, Exchange.BSE, Exchange.NFO, Exchange.CDS}


@dataclass(frozen=True)
class SessionAnchor:
    tz: tzinfo
    day_anchor: time  # intraday buckets count from this time of day


def anchor_for(exchange: Exchange) -> SessionAnchor:
    if exchange == Exchange.CDS:
        return SessionAnchor(IST, time(9, 0))
    if exchange in INDIAN_EXCHANGES:
        return SessionAnchor(IST, time(9, 15))
    return SessionAnchor(timezone.utc, time(0, 0))


def bucket_start(ts: datetime, tf: Timeframe, anchor: SessionAnchor) -> datetime:
    """Return the tz-aware start of the bucket that contains ts."""
    if ts.tzinfo is None:
        raise ValueError("ts must be timezone-aware")
    local = ts.astimezone(anchor.tz)
    if tf == Timeframe.D1:
        return datetime.combine(local.date(), time(0, 0), tzinfo=anchor.tz)
    if tf == Timeframe.W1:
        day = datetime.combine(local.date(), time(0, 0), tzinfo=anchor.tz)
        return day - timedelta(days=local.weekday())
    day_anchor = datetime.combine(local.date(), anchor.day_anchor, tzinfo=anchor.tz)
    if local < day_anchor:
        day_anchor -= timedelta(days=1)
    elapsed = int((local - day_anchor).total_seconds() // 60)
    return day_anchor + timedelta(minutes=(elapsed // tf.minutes) * tf.minutes)


class CandleBuilder:
    """Builds candles of one timeframe for one symbol from ticks.

    Only *closed* candles are returned; the forming candle is never exposed to the engine.
    """

    def __init__(self, exchange: Exchange, symbol: str, tf: Timeframe) -> None:
        self.exchange, self.symbol, self.tf = exchange, symbol, tf
        self.anchor = anchor_for(exchange)
        self._start: datetime | None = None
        self._o = self._h = self._l = self._c = 0.0
        self._v = 0.0
        self.late_ticks = 0

    def _emit(self) -> Candle:
        assert self._start is not None
        return Candle(self.exchange, self.symbol, self.tf, self._start,
                      self._o, self._h, self._l, self._c, self._v)

    def on_tick(self, tick: Tick) -> Candle | None:
        if tick.symbol != self.symbol or tick.exchange != self.exchange:
            raise ValueError("tick for a different instrument")
        start = bucket_start(tick.ts, self.tf, self.anchor)
        if self._start is not None and start < self._start:
            self.late_ticks += 1  # late tick from an already-closed bucket: dropped
            return None
        closed = None
        if self._start is not None and start > self._start:
            closed = self._emit()
            self._start = None
        if self._start is None:
            self._start = start
            self._o = self._h = self._l = self._c = tick.price
            self._v = tick.qty
        else:
            self._h = max(self._h, tick.price)
            self._l = min(self._l, tick.price)
            self._c = tick.price
            self._v += tick.qty
        return closed

    def flush(self, now: datetime) -> Candle | None:
        """Close the forming candle if its bucket has ended by `now` (no tick needed)."""
        if self._start is None:
            return None
        if bucket_start(now, self.tf, self.anchor) > self._start:
            closed = self._emit()
            self._start = None
            return closed
        return None


def resample(candles: Iterable[Candle], tf: Timeframe) -> list[Candle]:
    """Aggregate lower-TF candles into higher-TF candles.

    The last output candle may be partial if the source ends mid-bucket; the engine
    must only consume buckets whose end time has passed.
    """
    src = sorted(candles, key=lambda x: x.start)
    out: list[Candle] = []
    cur: dict | None = None
    for c in src:
        if c.tf.minutes >= tf.minutes:
            raise ValueError(f"cannot resample {c.tf} into {tf}")
        start = bucket_start(c.start, tf, anchor_for(c.exchange))
        if cur is not None and cur["start"] != start:
            out.append(Candle(c.exchange, c.symbol, tf, **cur))
            cur = None
        if cur is None:
            cur = dict(start=start, open=c.open, high=c.high, low=c.low, close=c.close, volume=c.volume)
        else:
            cur["high"] = max(cur["high"], c.high)
            cur["low"] = min(cur["low"], c.low)
            cur["close"] = c.close
            cur["volume"] += c.volume
    if cur is not None:
        out.append(Candle(src[-1].exchange, src[-1].symbol, tf, **cur))
    return out


@dataclass(frozen=True)
class CandleMismatch:
    start: datetime
    field: str
    ours: float
    broker: float


def compare_candles(ours: Iterable[Candle], broker: Iterable[Candle], tick: float) -> list[CandleMismatch]:
    """Phase 1 gate helper: our built candles must match broker candles within one tick."""
    theirs = {c.start: c for c in broker}
    out: list[CandleMismatch] = []
    for c in ours:
        b = theirs.get(c.start)
        if b is None:
            out.append(CandleMismatch(c.start, "missing", 0.0, 0.0))
            continue
        for f in ("open", "high", "low", "close"):
            if abs(getattr(c, f) - getattr(b, f)) > tick + 1e-9:
                out.append(CandleMismatch(c.start, f, getattr(c, f), getattr(b, f)))
    return out
