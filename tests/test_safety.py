"""Rate limiter, client order IDs, compliance guards, adapter order guards."""
import asyncio
from decimal import Decimal

import pytest

from propdesk.brokers.base import Mode, OrderPathNotVerified, PaperModeOrder
from propdesk.brokers.delta import DeltaAdapter
from propdesk.brokers.ids import client_order_id
from propdesk.brokers.ratelimit import OrderRateLimiter
from propdesk.compliance.guards import (ComplianceError, ComplianceGate, IPCheck, check_broker_allowed,
                                        check_forex, verify_static_ip)
from propdesk.core.models import Exchange, OrderRequest, OrderType, Side


class FakeClock:
    def __init__(self):
        self.t = 0.0
        self.sleeps = []

    def now(self):
        return self.t

    async def sleep(self, d):
        self.sleeps.append(d)
        self.t += d


async def test_rate_limiter_never_exceeds_five_per_second():
    clk = FakeClock()
    lim = OrderRateLimiter(5, clock=clk.now, sleep=clk.sleep)
    stamps = []
    for _ in range(12):
        await lim.acquire()
        stamps.append(clk.t)
    for i in range(len(stamps)):
        window = [s for s in stamps if stamps[i] <= s < stamps[i] + 1.0]
        assert len(window) <= 5
    assert stamps[5] >= 1.0 and stamps[10] >= 2.0


def test_rate_limiter_cap_cannot_be_raised():
    with pytest.raises(ValueError):
        OrderRateLimiter(10)


def test_client_order_id_is_deterministic_and_short():
    a = client_order_id("plan-1", "entry")
    assert a == client_order_id("plan-1", "entry")
    assert a != client_order_id("plan-1", "entry", attempt=1)
    assert a != client_order_id("plan-1", "stop")
    assert len(a) <= 20 and a.startswith("PD")


def req(exchange=Exchange.NSE, symbol="INFY", order_type=OrderType.LIMIT, **kw):
    base = dict(exchange=exchange, symbol=symbol, side=Side.BUY, qty=Decimal(1), order_type=order_type,
                client_order_id="PDx", price=Decimal("100"))
    return OrderRequest(**(base | kw))


def test_forex_only_inr_pairs():
    check_forex(req(Exchange.CDS, "USDINR26DECFUT"))
    with pytest.raises(ComplianceError):
        check_forex(req(Exchange.CDS, "EURUSD26DECFUT"))


def test_only_three_brokers():
    for b in ("zerodha", "delta", "coindcx"):
        check_broker_allowed(b)
    with pytest.raises(ComplianceError):
        check_broker_allowed("someoffshorefx")


def test_order_request_validation():
    with pytest.raises(ValueError):
        req(order_type=OrderType.STOP_MARKET)            # stop without trigger
    with pytest.raises(ValueError):
        req(qty=Decimal(0))


def ip(value):
    async def f():
        if isinstance(value, Exception):
            raise value
        return value + "\n"
    return f


@pytest.mark.parametrize("fetchers,ok,reason", [
    ([ip("1.2.3.4"), ip("1.2.3.4")], True, "match"),
    ([ip("1.2.3.4"), ip("5.6.7.8")], False, "disagree"),
    ([ip("9.9.9.9"), ip("9.9.9.9")], False, "!= whitelisted"),
    ([ip("1.2.3.4"), ip(OSError("down"))], False, "failed"),
    ([ip("1.2.3.4")], False, "two independent"),
])
async def test_static_ip_check(fetchers, ok, reason):
    r = await verify_static_ip("1.2.3.4", fetchers)
    assert r.ok is ok and reason in r.reason


async def test_static_ip_missing_config():
    assert not (await verify_static_ip("", [ip("1"), ip("1")])).ok


def test_gate_blocks_indian_orders_without_ip_ok_but_not_crypto():
    gate = ComplianceGate()
    with pytest.raises(ComplianceError):
        gate.check(req())
    gate.check(req(Exchange.DELTA, "BTCUSD"))
    gate.update_ip(IPCheck(True, ("1.2.3.4",), "match"))
    gate.check(req())


def delta(mode, verified=False):
    return DeltaAdapter(mode, OrderRateLimiter(5), ComplianceGate(), order_path_verified=verified,
                        api_key="k", api_secret="s")


async def test_paper_mode_never_sends_orders():
    with pytest.raises(PaperModeOrder):
        await delta(Mode.PAPER).place_order(req(Exchange.DELTA, "BTCUSD"))


async def test_live_mode_requires_verified_order_path():
    with pytest.raises(OrderPathNotVerified):
        await delta(Mode.LIVE).place_order(req(Exchange.DELTA, "BTCUSD"))
