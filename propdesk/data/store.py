"""Candle store. SQLite for tests/paper, PostgreSQL/TimescaleDB in production (same schema)."""
from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime, timezone

from sqlalchemy import (Column, DateTime, Float, MetaData, String, Table, create_engine, select)
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from propdesk.core.models import Candle, Exchange, Timeframe

metadata = MetaData()

candles = Table(
    "candles", metadata,
    Column("exchange", String(16), primary_key=True),
    Column("symbol", String(64), primary_key=True),
    Column("tf", String(8), primary_key=True),
    Column("start", DateTime(timezone=True), primary_key=True),
    Column("open", Float, nullable=False),
    Column("high", Float, nullable=False),
    Column("low", Float, nullable=False),
    Column("close", Float, nullable=False),
    Column("volume", Float, nullable=False),
)


class CandleStore:
    def __init__(self, url: str) -> None:
        self.engine = create_engine(url, future=True)
        metadata.create_all(self.engine)

    def _insert(self):
        name = self.engine.dialect.name
        if name == "postgresql":
            return pg_insert(candles)
        if name == "sqlite":
            return sqlite_insert(candles)
        raise RuntimeError(f"unsupported database dialect {name}")

    def upsert(self, rows: Iterable[Candle]) -> int:
        payload = [dict(exchange=c.exchange.value, symbol=c.symbol, tf=c.tf.value,
                        start=c.start.astimezone(timezone.utc), open=c.open, high=c.high,
                        low=c.low, close=c.close, volume=c.volume) for c in rows]
        if not payload:
            return 0
        stmt = self._insert()
        stmt = stmt.on_conflict_do_update(
            index_elements=["exchange", "symbol", "tf", "start"],
            set_={k: stmt.excluded[k] for k in ("open", "high", "low", "close", "volume")},
        )
        with self.engine.begin() as conn:
            conn.execute(stmt, payload)
        return len(payload)

    def load(self, exchange: Exchange, symbol: str, tf: Timeframe,
             start: datetime, end: datetime) -> list[Candle]:
        q = (select(candles)
             .where(candles.c.exchange == exchange.value, candles.c.symbol == symbol,
                    candles.c.tf == tf.value,
                    candles.c.start >= start.astimezone(timezone.utc),
                    candles.c.start < end.astimezone(timezone.utc))
             .order_by(candles.c.start))
        with self.engine.connect() as conn:
            rows = conn.execute(q).mappings().all()
        out = []
        for r in rows:
            ts = r["start"]
            if ts.tzinfo is None:  # SQLite drops tz info; we always store UTC
                ts = ts.replace(tzinfo=timezone.utc)
            out.append(Candle(exchange, symbol, tf, ts, r["open"], r["high"], r["low"], r["close"], r["volume"]))
        return out
