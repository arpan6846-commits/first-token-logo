"""CoinDCX adapter (spot, REST).

Auth per CoinDCX docs: body JSON (compact) includes `timestamp` (ms);
X-AUTH-SIGNATURE = hex(HMAC_SHA256(secret, body)), X-AUTH-APIKEY = key.

ENDPOINTS ARE [CONFIRM]: written from the public API docs, not exercised against the
exchange (sandbox blocks it; CoinDCX has no testnet). Spot stop-market orders are not
supported here — without an exchange-side stop the risk layer will refuse live entries.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import time
from datetime import datetime, timezone
from decimal import Decimal

import httpx

from propdesk.brokers.base import BrokerAdapter, Mode
from propdesk.core.models import (Candle, Exchange, OrderAck, OrderRequest, OrderStatus, OrderType,
                                  Position, Side, Timeframe)

API_URL = "https://api.coindcx.com"
PUBLIC_URL = "https://public.coindcx.com"


def sign(secret: str, body: str) -> str:
    return hmac.new(secret.encode(), body.encode(), hashlib.sha256).hexdigest()


class UnsupportedOrderType(RuntimeError):
    pass


class CoinDCXAdapter(BrokerAdapter):
    name = "coindcx"

    def __init__(self, *args, api_key: str = "", api_secret: str = "",
                 pairs: dict[str, str] | None = None,
                 transport: httpx.AsyncBaseTransport | None = None,
                 clock=time.time, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        if self.mode == Mode.TESTNET:
            raise ValueError("CoinDCX has no testnet; use paper mode")
        self._key, self._secret, self._clock = api_key, api_secret, clock
        self._pairs = pairs or {}   # market symbol (e.g. BTCUSDT) -> candle pair (e.g. B-BTC_USDT)
        self._api = httpx.AsyncClient(base_url=API_URL, timeout=15, transport=transport)
        self._pub = httpx.AsyncClient(base_url=PUBLIC_URL, timeout=15, transport=transport)

    async def _private(self, path: str, body: dict) -> dict | list:
        if not self._key or not self._secret:
            raise RuntimeError("CoinDCX API credentials missing")
        payload = json.dumps(body | {"timestamp": int(self._clock() * 1000)}, separators=(",", ":"))
        r = await self._api.post(path, content=payload, headers={
            "Content-Type": "application/json", "X-AUTH-APIKEY": self._key,
            "X-AUTH-SIGNATURE": sign(self._secret, payload)})
        r.raise_for_status()
        return r.json()

    async def candles(self, symbol: str, tf: Timeframe, start: datetime, end: datetime) -> list[Candle]:
        pair = self._pairs.get(symbol)
        if pair is None:
            raise KeyError(f"no CoinDCX candle pair configured for {symbol}")
        r = await self._pub.get("/market_data/candles", params={
            "pair": pair, "interval": tf.value,
            "startTime": int(start.timestamp() * 1000), "endTime": int(end.timestamp() * 1000)})
        r.raise_for_status()
        out = [Candle(Exchange.COINDCX, symbol, tf, datetime.fromtimestamp(int(c["time"]) / 1000, tz=timezone.utc),
                      float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"]),
                      float(c.get("volume") or 0)) for c in r.json()]
        return sorted(out, key=lambda c: c.start)

    async def _place_order(self, req: OrderRequest) -> OrderAck:
        body: dict = {"side": "buy" if req.side == Side.BUY else "sell", "market": req.symbol,
                      "total_quantity": float(req.qty), "client_order_id": req.client_order_id}
        if req.order_type == OrderType.LIMIT:
            body |= {"order_type": "limit_order", "price_per_unit": float(req.price)}
        elif req.order_type == OrderType.MARKET:
            body |= {"order_type": "market_order"}
        elif req.order_type == OrderType.STOP_LIMIT:
            body |= {"order_type": "stop_limit", "price_per_unit": float(req.price),
                     "stop_price": float(req.trigger_price)}
        else:
            raise UnsupportedOrderType("CoinDCX spot: STOP_MARKET not supported")
        data = await self._private("/exchange/v1/orders/create", body)
        order = data["orders"][0]
        return OrderAck(str(order["id"]), req.client_order_id, _status(order.get("status")), order)

    async def _cancel_order(self, broker_order_id: str, symbol: str) -> None:
        await self._private("/exchange/v1/orders/cancel", {"id": broker_order_id})

    async def positions(self) -> list[Position]:
        """Spot has no positions; non-zero balances are reported with avg_price 0 (unknown)."""
        data = await self._private("/exchange/v1/users/balances", {})
        return [Position(Exchange.COINDCX, b["currency"], Decimal(str(b["balance"])), Decimal(0))
                for b in data if Decimal(str(b["balance"])) != 0]


def _status(s: str | None) -> OrderStatus:
    return {"open": OrderStatus.OPEN, "init": OrderStatus.OPEN, "partially_filled": OrderStatus.PARTIAL,
            "filled": OrderStatus.FILLED, "cancelled": OrderStatus.CANCELLED,
            "rejected": OrderStatus.REJECTED}.get(s or "", OrderStatus.UNKNOWN)
