"""Global order-rate limiter.

SEBI retail-algo threshold is 10 orders/sec; we hard-cap at 5 orders/sec across ALL
brokers (one shared instance). Sliding 1-second window, so bursts can never exceed the cap.
"""
from __future__ import annotations

import asyncio
import time
from collections import deque
from collections.abc import Awaitable, Callable

GLOBAL_MAX_OPS = 5


class OrderRateLimiter:
    def __init__(self, max_per_second: int = GLOBAL_MAX_OPS,
                 clock: Callable[[], float] = time.monotonic,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep) -> None:
        if not 1 <= max_per_second <= GLOBAL_MAX_OPS:
            raise ValueError(f"max_per_second must be 1..{GLOBAL_MAX_OPS}")
        self.max = max_per_second
        self._clock, self._sleep = clock, sleep
        self._sent: deque[float] = deque()
        self._lock = asyncio.Lock()

    async def acquire(self) -> None:
        async with self._lock:
            while True:
                now = self._clock()
                while self._sent and now - self._sent[0] >= 1.0:
                    self._sent.popleft()
                if len(self._sent) < self.max:
                    self._sent.append(now)
                    return
                await self._sleep(1.0 - (now - self._sent[0]))
