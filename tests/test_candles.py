from datetime import datetime, timedelta, timezone

import pytest

from propdesk.core.models import IST, Candle, Exchange, Tick, Timeframe
from propdesk.data.candles import CandleBuilder, anchor_for, bucket_start, compare_candles, resample

NSE = anchor_for(Exchange.NSE)
UTC_ANCHOR = anchor_for(Exchange.DELTA)


def ist(h, m, d=2, s=0):
    return datetime(2026, 12, d, h, m, s, tzinfo=IST)


@pytest.mark.parametrize("ts,tf,expected", [
    (ist(9, 15), Timeframe.M5, ist(9, 15)),
    (ist(9, 19, s=59), Timeframe.M5, ist(9, 15)),
    (ist(9, 20), Timeframe.M5, ist(9, 20)),
    (ist(9, 29), Timeframe.M15, ist(9, 15)),
    (ist(9, 30), Timeframe.M15, ist(9, 30)),
    (ist(10, 14), Timeframe.H1, ist(9, 15)),   # Kite 60m candles: 09:15-10:15
    (ist(10, 15), Timeframe.H1, ist(10, 15)),
    (ist(15, 29), Timeframe.H1, ist(15, 15)),
    (ist(13, 14), Timeframe.H4, ist(9, 15)),
    (ist(13, 15), Timeframe.H4, ist(13, 15)),
])
def test_nse_intraday_buckets_anchor_at_0915(ts, tf, expected):
    assert bucket_start(ts, tf, NSE) == expected


def test_daily_and_weekly_buckets_use_ist_calendar():
    # 2026-12-02 is a Wednesday
    assert bucket_start(ist(15, 0), Timeframe.D1, NSE) == datetime(2026, 12, 2, tzinfo=IST)
    assert bucket_start(ist(15, 0), Timeframe.W1, NSE) == datetime(2026, 11, 30, tzinfo=IST)


def test_crypto_buckets_anchor_at_utc_midnight():
    ts = datetime(2026, 12, 2, 3, 47, tzinfo=timezone.utc)
    assert bucket_start(ts, Timeframe.H4, UTC_ANCHOR) == datetime(2026, 12, 2, 0, 0, tzinfo=timezone.utc)
    assert bucket_start(ts, Timeframe.M15, UTC_ANCHOR) == datetime(2026, 12, 2, 3, 45, tzinfo=timezone.utc)
    # an IST timestamp is normalised to UTC before bucketing
    assert bucket_start(ts.astimezone(IST), Timeframe.D1, UTC_ANCHOR) == datetime(2026, 12, 2, tzinfo=timezone.utc)


def test_naive_timestamps_rejected():
    with pytest.raises(ValueError):
        bucket_start(datetime(2026, 12, 2, 9, 15), Timeframe.M5, NSE)


def tick(ts, p, q=1.0):
    return Tick(Exchange.NSE, "INFY", ts, p, q)


def test_builder_emits_only_closed_candles():
    b = CandleBuilder(Exchange.NSE, "INFY", Timeframe.M5)
    assert b.on_tick(tick(ist(9, 15, s=1), 100)) is None
    assert b.on_tick(tick(ist(9, 16), 103)) is None
    assert b.on_tick(tick(ist(9, 18), 99)) is None
    assert b.on_tick(tick(ist(9, 19, s=59), 101, 2)) is None
    closed = b.on_tick(tick(ist(9, 20), 102))
    assert closed == Candle(Exchange.NSE, "INFY", Timeframe.M5, ist(9, 15), 100, 103, 99, 101, 5)


def test_builder_flush_closes_on_time_and_drops_late_ticks():
    b = CandleBuilder(Exchange.NSE, "INFY", Timeframe.M5)
    b.on_tick(tick(ist(9, 21), 100))
    assert b.flush(ist(9, 24)) is None
    c = b.flush(ist(9, 25))
    assert c is not None and c.start == ist(9, 20) and c.close == 100
    b.on_tick(tick(ist(9, 26), 101))
    assert b.on_tick(tick(ist(9, 24), 50)) is None   # late tick for closed bucket
    assert b.late_ticks == 1


def mk(start, o, h, l, c, v=1.0, tf=Timeframe.M5):
    return Candle(Exchange.NSE, "INFY", tf, start, o, h, l, c, v)


def test_resample_5m_to_15m_and_1h():
    src = [mk(ist(9, 15) + timedelta(minutes=5 * i), 100 + i, 101 + i, 99 + i, 100.5 + i) for i in range(12)]
    m15 = resample(src, Timeframe.M15)
    assert [c.start for c in m15] == [ist(9, 15), ist(9, 30), ist(9, 45), ist(10, 0)]
    assert (m15[0].open, m15[0].high, m15[0].low, m15[0].close, m15[0].volume) == (100, 103, 99, 102.5, 3)
    h1 = resample(src, Timeframe.H1)
    assert len(h1) == 1 and h1[0].start == ist(9, 15) and h1[0].high == 112 and h1[0].close == 111.5


def test_resample_refuses_downsampling():
    with pytest.raises(ValueError):
        resample([mk(ist(9, 15), 1, 1, 1, 1, tf=Timeframe.H1)], Timeframe.M15)


def test_candle_rejects_inconsistent_ohlc():
    with pytest.raises(ValueError):
        mk(ist(9, 15), 100, 99, 98, 100)


def test_compare_candles_within_one_tick():
    ours = [mk(ist(9, 15), 100, 101, 99, 100.5), mk(ist(9, 20), 100, 101, 99, 100)]
    broker = [mk(ist(9, 15), 100.05, 101, 99, 100.5)]
    diffs = compare_candles(ours, broker, tick=0.05)
    assert [(d.start, d.field) for d in diffs] == [(ist(9, 20), "missing")]
    diffs = compare_candles(ours[:1], [mk(ist(9, 15), 100, 101.2, 99, 100.5)], tick=0.05)
    assert [d.field for d in diffs] == ["high"]
