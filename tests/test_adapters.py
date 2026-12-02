"""Adapters against mocked HTTP / mocked Kite SDK. No network."""
import hashlib
import hmac
import json
from datetime import datetime, timezone
from decimal import Decimal

import httpx
import pytest

from propdesk.brokers.base import Mode
from propdesk.brokers.coindcx import CoinDCXAdapter, UnsupportedOrderType
from propdesk.brokers.delta import TESTNET_URL, DeltaAdapter
from propdesk.brokers.ratelimit import OrderRateLimiter
from propdesk.brokers.zerodha import ZerodhaAdapter
from propdesk.compliance.guards import ComplianceGate, IPCheck
from propdesk.core.models import IST, Exchange, OrderRequest, OrderStatus, OrderType, Side, Timeframe


def order(exchange, symbol, ot=OrderType.STOP_MARKET, **kw):
    base = dict(exchange=exchange, symbol=symbol, side=Side.SELL, qty=Decimal(2), order_type=ot,
                client_order_id="PDabc", trigger_price=Decimal("95"))
    return OrderRequest(**(base | kw))


# ---------------- Delta ----------------
async def test_delta_signs_request_and_maps_stop_order():
    seen = {}

    def handler(request: httpx.Request):
        seen["req"] = request
        return httpx.Response(200, json={"success": True, "result": {"id": 77, "state": "pending"}})

    a = DeltaAdapter(Mode.TESTNET, OrderRateLimiter(5), ComplianceGate(), api_key="key", api_secret="sec",
                     transport=httpx.MockTransport(handler), clock=lambda: 1700000000)
    ack = await a.place_order(order(Exchange.DELTA, "BTCUSD"))
    r = seen["req"]
    body = r.content.decode()
    assert str(r.url).startswith(TESTNET_URL + "/v2/orders")
    expected_sig = hmac.new(b"sec", ("POST" + "1700000000" + "/v2/orders" + "" + body).encode(),
                            hashlib.sha256).hexdigest()
    assert r.headers["signature"] == expected_sig and r.headers["api-key"] == "key"
    assert json.loads(body) | {} == {"product_symbol": "BTCUSD", "size": 2, "side": "sell",
                                     "client_order_id": "PDabc", "reduce_only": False,
                                     "order_type": "market_order", "stop_order_type": "stop_loss_order",
                                     "stop_price": "95"}
    assert ack.broker_order_id == "77" and ack.status == OrderStatus.TRIGGER_PENDING


async def test_delta_candles_parsed_and_sorted():
    def handler(request):
        assert request.url.params["resolution"] == "15m"
        return httpx.Response(200, json={"success": True, "result": [
            {"time": 1700000900, "open": 2, "high": 3, "low": 1, "close": 2.5, "volume": 4},
            {"time": 1700000000, "open": 1, "high": 2, "low": 0.5, "close": 2, "volume": 3}]})

    a = DeltaAdapter(Mode.PAPER, OrderRateLimiter(5), ComplianceGate(), transport=httpx.MockTransport(handler))
    cs = await a.candles("BTCUSD", Timeframe.M15, datetime(2023, 11, 14, tzinfo=timezone.utc),
                         datetime(2023, 11, 15, tzinfo=timezone.utc))
    assert [c.close for c in cs] == [2, 2.5]
    assert cs[0].start == datetime.fromtimestamp(1700000000, tz=timezone.utc)


async def test_delta_error_response_raises():
    a = DeltaAdapter(Mode.TESTNET, OrderRateLimiter(5), ComplianceGate(), api_key="k", api_secret="s",
                     transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"success": False, "error": {"code": "x"}})))
    with pytest.raises(RuntimeError, match="Delta error"):
        await a.positions()


# ---------------- CoinDCX ----------------
async def test_coindcx_signs_body_and_rejects_stop_market():
    seen = {}

    def handler(request):
        seen["req"] = request
        return httpx.Response(200, json={"orders": [{"id": "abc", "status": "open"}]})

    a = CoinDCXAdapter(Mode.LIVE, OrderRateLimiter(5), ComplianceGate(), order_path_verified=True,
                       api_key="key", api_secret="sec", transport=httpx.MockTransport(handler),
                       clock=lambda: 1700000000.123)
    with pytest.raises(UnsupportedOrderType):
        await a.place_order(order(Exchange.COINDCX, "BTCUSDT"))
    ack = await a.place_order(order(Exchange.COINDCX, "BTCUSDT", OrderType.LIMIT, price=Decimal("100"),
                                    trigger_price=None))
    r = seen["req"]
    body = r.content.decode()
    assert r.headers["X-AUTH-SIGNATURE"] == hmac.new(b"sec", body.encode(), hashlib.sha256).hexdigest()
    assert json.loads(body)["timestamp"] == 1700000000123
    assert json.loads(body)["order_type"] == "limit_order"
    assert ack.broker_order_id == "abc" and ack.status == OrderStatus.OPEN


def test_coindcx_has_no_testnet():
    with pytest.raises(ValueError):
        CoinDCXAdapter(Mode.TESTNET, OrderRateLimiter(5), ComplianceGate())


# ---------------- Zerodha ----------------
class FakeKite:
    def __init__(self):
        self.orders = []
        self.access_token = None

    def login_url(self):
        return "https://kite.example/login"

    def generate_session(self, request_token, api_secret):
        assert request_token == "rt" and api_secret == "sec"
        return {"access_token": "at"}

    def set_access_token(self, t):
        self.access_token = t

    def instruments(self, exchange):
        return [{"tradingsymbol": "INFY", "instrument_token": 408065}]

    def historical_data(self, token, start, end, interval):
        assert token == 408065
        rows = []
        if interval == "60minute":
            for i, h in enumerate((9, 10, 11, 12, 13)):
                rows.append({"date": datetime(2026, 12, 2, h, 15, tzinfo=IST), "open": 100 + i,
                             "high": 101 + i, "low": 99 + i, "close": 100.5 + i, "volume": 10})
        return rows

    def place_order(self, **params):
        self.orders.append(params)
        return "240001"


def kite_adapter(ip_ok=True):
    gate = ComplianceGate()
    if ip_ok:
        gate.update_ip(IPCheck(True, ("1.2.3.4",), "match"))
    return ZerodhaAdapter(Mode.LIVE, OrderRateLimiter(5), gate, order_path_verified=True,
                          api_secret="sec", kite=FakeKite())


async def test_kite_login_is_manual_and_orders_need_session():
    a = kite_adapter()
    assert a.login_url() == "https://kite.example/login"
    with pytest.raises(RuntimeError, match="login pending"):
        await a.place_order(order(Exchange.NSE, "INFY"))
    await a.complete_login("rt")
    ack = await a.place_order(order(Exchange.NSE, "INFY"))
    sent = a.kite.orders[0]
    assert sent["order_type"] == "SL-M" and sent["trigger_price"] == 95.0
    assert sent["transaction_type"] == "SELL" and sent["tag"] == "PDabc"
    assert ack.broker_order_id == "240001"


async def test_kite_blocked_when_static_ip_not_verified():
    from propdesk.compliance.guards import ComplianceError
    a = kite_adapter(ip_ok=False)
    await a.complete_login("rt")
    with pytest.raises(ComplianceError):
        await a.place_order(order(Exchange.NSE, "INFY"))
    assert a.kite.orders == []


async def test_kite_4h_candles_resampled_from_60m():
    a = kite_adapter()
    await a.load_instruments(Exchange.NSE)
    cs = await a.candles("INFY", Timeframe.H4, datetime(2026, 12, 2, tzinfo=IST), datetime(2026, 12, 3, tzinfo=IST))
    assert [c.start.hour for c in cs] == [9, 13]
    assert cs[0].open == 100 and cs[0].close == 103.5 and cs[0].high == 104 and cs[0].volume == 40
