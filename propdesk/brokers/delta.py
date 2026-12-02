"""Delta Exchange India adapter (REST).

Auth per Delta docs: signature = hex(HMAC_SHA256(secret, method + timestamp + path + query + body)),
headers `api-key`, `timestamp`, `signature`.

ENDPOINTS ARE [CONFIRM]: written from the public API docs, not yet exercised against the
exchange (the build sandbox cannot reach it). Phase 1 gate verifies them on testnet.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import time
from datetime import datetime, timezone
from decimal import Decimal
from urllib.parse import urlencode

import httpx

from propdesk.brokers.base import BrokerAdapter, Mode
from propdesk.core.models import (Candle, Exchange, OrderAck, OrderRequest, OrderStatus, OrderType,
                                  Position, Side, Timeframe)

LIVE_URL = "https://api.india.delta.exchange"
TESTNET_URL = "https://cdn-ind.testnet.deltaex.org"


def sign(secret: str, method: str, timestamp: str, path: str, query: str, body: str) -> str:
    msg = method.upper() + timestamp + path + query + body
    return hmac.new(secret.encode(), msg.encode(), hashlib.sha256).hexdigest()


class DeltaAdapter(BrokerAdapter):
    name = "delta"

    def __init__(self, *args, api_key: str = "", api_secret: str = "",
                 transport: httpx.AsyncBaseTransport | None = None,
                 clock=time.time, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        base = TESTNET_URL if self.mode == Mode.TESTNET else LIVE_URL
        self._key, self._secret, self._clock = api_key, api_secret, clock
        self._http = httpx.AsyncClient(base_url=base, timeout=15, transport=transport,
                                       headers={"User-Agent": "propdesk/0.1"})

    async def _request(self, method: str, path: str, params: dict | None = None,
                       body: dict | None = None, auth: bool = False) -> dict:
        query = ("?" + urlencode(params)) if params else ""
        payload = json.dumps(body, separators=(",", ":")) if body is not None else ""
        headers = {"Content-Type": "application/json"}
        if auth:
            if not self._key or not self._secret:
                raise RuntimeError("Delta API credentials missing")
            ts = str(int(self._clock()))
            headers |= {"api-key": self._key, "timestamp": ts,
                        "signature": sign(self._secret, method, ts, path, query, payload)}
        r = await self._http.request(method, path + query, content=payload or None, headers=headers)
        r.raise_for_status()
        data = r.json()
        if not data.get("success", False):
            raise RuntimeError(f"Delta error: {data.get('error')}")
        return data

    async def candles(self, symbol: str, tf: Timeframe, start: datetime, end: datetime) -> list[Candle]:
        data = await self._request("GET", "/v2/history/candles", params={
            "resolution": tf.value, "symbol": symbol,
            "start": int(start.timestamp()), "end": int(end.timestamp())})
        out = [Candle(Exchange.DELTA, symbol, tf, datetime.fromtimestamp(int(c["time"]), tz=timezone.utc),
                      float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"]),
                      float(c.get("volume") or 0)) for c in data["result"]]
        return sorted(out, key=lambda c: c.start)

    async def _place_order(self, req: OrderRequest) -> OrderAck:
        body: dict = {"product_symbol": req.symbol, "size": int(req.qty),
                      "side": "buy" if req.side == Side.BUY else "sell",
                      "client_order_id": req.client_order_id, "reduce_only": req.reduce_only}
        if req.order_type == OrderType.LIMIT:
            body |= {"order_type": "limit_order", "limit_price": str(req.price)}
        elif req.order_type == OrderType.MARKET:
            body |= {"order_type": "market_order"}
        elif req.order_type == OrderType.STOP_MARKET:
            body |= {"order_type": "market_order", "stop_order_type": "stop_loss_order",
                     "stop_price": str(req.trigger_price)}
        else:
            body |= {"order_type": "limit_order", "limit_price": str(req.price),
                     "stop_order_type": "stop_loss_order", "stop_price": str(req.trigger_price)}
        data = await self._request("POST", "/v2/orders", body=body, auth=True)
        res = data["result"]
        return OrderAck(str(res["id"]), req.client_order_id, _status(res.get("state")), res)

    async def _cancel_order(self, broker_order_id: str, symbol: str) -> None:
        await self._request("DELETE", "/v2/orders",
                            body={"id": int(broker_order_id), "product_symbol": symbol}, auth=True)

    async def positions(self) -> list[Position]:
        data = await self._request("GET", "/v2/positions/margined", auth=True)
        return [Position(Exchange.DELTA, p["product_symbol"], Decimal(str(p["size"])),
                         Decimal(str(p.get("entry_price") or 0)))
                for p in data["result"] if Decimal(str(p["size"])) != 0]


def _status(state: str | None) -> OrderStatus:
    return {"open": OrderStatus.OPEN, "pending": OrderStatus.TRIGGER_PENDING,
            "closed": OrderStatus.FILLED, "cancelled": OrderStatus.CANCELLED}.get(state or "", OrderStatus.UNKNOWN)
