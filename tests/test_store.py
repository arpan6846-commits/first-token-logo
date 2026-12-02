from datetime import datetime, timedelta, timezone

from propdesk.core.models import IST, Candle, Exchange, Timeframe
from propdesk.data.store import CandleStore


def c(start, close):
    return Candle(Exchange.NSE, "INFY", Timeframe.M5, start, close, close + 1, close - 1, close, 10)


def test_upsert_roundtrip_and_overwrite(tmp_path):
    store = CandleStore(f"sqlite:///{tmp_path / 't.db'}")
    t0 = datetime(2026, 12, 2, 9, 15, tzinfo=IST)
    assert store.upsert([c(t0, 100), c(t0 + timedelta(minutes=5), 101)]) == 2
    assert store.upsert([c(t0, 105)]) == 1   # same key -> overwritten, not duplicated
    rows = store.load(Exchange.NSE, "INFY", Timeframe.M5, t0, t0 + timedelta(hours=1))
    assert [r.close for r in rows] == [105, 101]
    assert rows[0].start == t0 and rows[0].start.tzinfo is not None
    assert rows[0].start.astimezone(timezone.utc) == t0.astimezone(timezone.utc)


def test_load_filters_by_symbol_and_tf(tmp_path):
    store = CandleStore(f"sqlite:///{tmp_path / 't.db'}")
    t0 = datetime(2026, 12, 2, 9, 15, tzinfo=IST)
    store.upsert([c(t0, 100)])
    assert store.load(Exchange.NSE, "TCS", Timeframe.M5, t0, t0 + timedelta(hours=1)) == []
    assert store.load(Exchange.NSE, "INFY", Timeframe.M15, t0, t0 + timedelta(hours=1)) == []
