"""Zerodha Kite Connect adapter.

Login is NEVER automated: `login_url()` is sent to the owner on Telegram; the redirect
handler passes the `request_token` to `complete_login()`. No password/TOTP is ever stored.
The kiteconnect SDK is synchronous, so calls run in a worker thread.
Kite historical intervals stop at 60minute/day: 4h and weekly are resampled from them.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any

from propdesk.brokers.base import BrokerAdapter, Mode
from propdesk.core.models import (Candle, Exchange, OrderAck, OrderRequest, OrderStatus, OrderType,
                                  Position, Side, Timeframe)
from propdesk.data.candles import resample

KITE_INTERVAL = {Timeframe.M5: "5minute", Timeframe.M15: "15minute", Timeframe.H1: "60minute",
                 Timeframe.D1: "day"}
RESAMPLE_FROM = {Timeframe.H4: Timeframe.H1, Timeframe.W1: Timeframe.D1}
KITE_ORDER_TYPE = {OrderType.LIMIT: "LIMIT", OrderType.MARKET: "MARKET",
                   OrderType.STOP_MARKET: "SL-M", OrderType.STOP_LIMIT: "SL"}


class ZerodhaAdapter(BrokerAdapter):
    name = "zerodha"

    def __init__(self, *args, api_key: str = "", api_secret: str = "", kite: Any = None, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        if self.mode == Mode.TESTNET:
            raise ValueError("Kite Connect has no sandbox; use paper mode")
        self._secret = api_secret
        if kite is None:
            from kiteconnect import KiteConnect  # optional dependency: pip install .[zerodha]
            kite = KiteConnect(api_key=api_key)
        self.kite = kite
        self._tokens: dict[tuple[Exchange, str], int] = {}
        self.logged_in = False

    # ---- daily 2FA login (human in the loop) ----
    def login_url(self) -> str:
        return self.kite.login_url()

    async def complete_login(self, request_token: str) -> None:
        data = await asyncio.to_thread(self.kite.generate_session, request_token, api_secret=self._secret)
        self.kite.set_access_token(data["access_token"])
        self.logged_in = True

    async def load_instruments(self, exchange: Exchange) -> None:
        rows = await asyncio.to_thread(self.kite.instruments, exchange.value)
        for r in rows:
            self._tokens[(exchange, r["tradingsymbol"])] = int(r["instrument_token"])

    def _token(self, exchange: Exchange, symbol: str) -> int:
        try:
            return self._tokens[(exchange, symbol)]
        except KeyError:
            raise KeyError(f"instrument token unknown for {exchange.value}:{symbol}; call load_instruments") from None

    # ---- market data ----
    async def candles(self, symbol: str, tf: Timeframe, start: datetime, end: datetime,
                      exchange: Exchange = Exchange.NSE) -> list[Candle]:
        if tf in RESAMPLE_FROM:
            base = await self.candles(symbol, RESAMPLE_FROM[tf], start, end, exchange)
            return resample(base, tf)
        rows = await asyncio.to_thread(self.kite.historical_data, self._token(exchange, symbol),
                                       start, end, KITE_INTERVAL[tf])
        return [Candle(exchange, symbol, tf, _aware(r["date"]), float(r["open"]), float(r["high"]),
                       float(r["low"]), float(r["close"]), float(r.get("volume") or 0)) for r in rows]

    # ---- orders ----
    async def _place_order(self, req: OrderRequest) -> OrderAck:
        if not self.logged_in:
            raise RuntimeError("Kite session not active (daily login pending)")
        params = dict(variety="regular", exchange=req.exchange.value, tradingsymbol=req.symbol,
                      transaction_type="BUY" if req.side == Side.BUY else "SELL",
                      quantity=int(req.qty), product=req.product,
                      order_type=KITE_ORDER_TYPE[req.order_type],
                      tag=req.client_order_id[:20])
        if req.price is not None:
            params["price"] = float(req.price)
        if req.trigger_price is not None:
            params["trigger_price"] = float(req.trigger_price)
        order_id = await asyncio.to_thread(lambda: self.kite.place_order(**params))
        return OrderAck(str(order_id), req.client_order_id, OrderStatus.OPEN, {"params": params})

    async def _cancel_order(self, broker_order_id: str, symbol: str) -> None:
        await asyncio.to_thread(self.kite.cancel_order, "regular", broker_order_id)

    async def positions(self) -> list[Position]:
        data = await asyncio.to_thread(self.kite.positions)
        return [Position(Exchange(p["exchange"]), p["tradingsymbol"], Decimal(str(p["quantity"])),
                         Decimal(str(p["average_price"])))
                for p in data["net"] if p["quantity"] != 0 and p["exchange"] in Exchange.__members__]


def _aware(ts: datetime) -> datetime:
    from propdesk.core.models import IST
    return ts if ts.tzinfo else ts.replace(tzinfo=IST)


__all__ = ["ZerodhaAdapter", "KITE_INTERVAL", "timedelta"]
