# PropDesk Bot — Phase 0: Plan, Architecture, Compliance

Status: **DRAFT — awaiting owner approval (Phase 0 gate)**
Date: 2026-12-02
Source of truth for trading logic: `propdesk/rulebook/SKILL.md` (prop-trading-desk skill, "The Language of Price").

Items marked **[CONFIRM KARNA HAI]** are facts I could not verify or decisions that belong to the owner. Nothing below is built until this document is approved.

---

## 1. Design principles

1. **Safety > profit.** Every path that is uncertain resolves to *No trade*.
2. **The rulebook is the only strategy.** No indicators, no ML signals, no "edges" outside SKILL.md.
3. **Unmeasurable = FAIL.** If a rule cannot be turned into a measurable proxy, that check fails and the setup goes to the watchlist with the reason logged.
4. **Deterministic core, advisory LLM.** Python detects, sizes, risk-checks and executes. Claude only analyses, explains, reviews. The LLM has no handle to the order manager.
5. **Risk layer is independent.** Separate module, separate read-only config, can veto anything, cannot be changed by the learning system.
6. **Exchange-side protection.** Every position has a stop resting at the exchange before the bot considers it "open".
7. **Human in the loop by default** (see §6.4): the bot proposes, you approve, until the data says otherwise.

---

## 2. Honest feasibility notes (read before approving)

These change the plan, so I am putting them first.

| # | Issue | Impact | Proposal |
|---|---|---|---|
| F1 | **Zerodha Kite Connect and CoinDCX have no sandbox/testnet.** Only Delta Exchange India has a testnet. | Phase 1 gate "all 3 sandbox connections pass" cannot be met literally. | Zerodha/CoinDCX: validate read-only endpoints (profile, margins, instruments, historical, websocket) against live. Order path validated with (a) a mocked adapter in tests and (b) **one** owner-approved tiny limit order placed far from market and cancelled. Delta: full order lifecycle on testnet. |
| F2 | Many rulebook checks are **interpretive** ("name the retail illusion", "logic present?", "fundamental reason", "who dominates 70/30", "design matches sector"). | If all are FAIL-by-default, the bot will almost never trade. If they are loosely coded, the bot trades on fake logic. | Each gets an explicit measurable proxy (§5.3), versioned in `params.yaml`, unit-tested on the course's 58 sahi / 58 galat examples. Proxies that can't be validated stay FAIL. |
| F3 | The rulebook is **discretionary and chart-driven**; the "sahi/galat" examples are screenshots with approximate (~) levels. | Phase 2 tests need reconstructed OHLC data for those dates/symbols. | Pull historical candles for each example's symbol/TF/date from Kite historical API, label expected verdicts from the table, use as regression fixtures. Commodity examples (Natural Gas, Gold, Silver, Zinc — MCX) need MCX data **[CONFIRM: do you have MCX on Kite?]**; otherwise those fixtures are skipped and listed. |
| F4 | Rulebook NEVER-24: profile file must be **pen & paper**. | A bot cannot do this. | Bot writes `lessons.md` / profile *drafts*; you keep the pen & paper profile. Final Check point 92 = "profile draft generated" for the bot. |
| F5 | Final Check points 15–20, 91–94 (written pre-trade reasons, psychology, paper-trade as learner) are **human-routine** items. | Can't be "passed" by code alone. | Bot generates the written pre-trade note (template 3.5) automatically; points needing *you* are satisfied by your `/approve` in semi-auto mode. |
| F6 | **Crypto is an untested adaptation** of an Indian-equity rulebook (sector correlation → BTC/ETH dominance + coin group). | Unknown edge. | Crypto stays paper-only until it independently passes Phase 3 + Phase 4 gates. Not bundled with equity results. |
| F7 | Fully autonomous 24/7 discretionary trading with real money is high risk. | — | Default live mode = **semi-auto**: bot builds the plan, sends it on Telegram with chart + Final Check, you `/approve` within N minutes or it expires. Full-auto is a per-market switch you can enable only after Phase 5 data justifies it. |

---

## 3. Compliance design (India)

### 3.1 SEBI retail algo framework
**[CONFIRM KARNA HAI]** exact current effective date and thresholds — the framework's rollout dates were revised more than once; I will re-check the latest SEBI/NSE circular and Zerodha's implementation notice before Phase 1. Design assumes:

| Requirement | Implementation |
|---|---|
| Orders only from a whitelisted static IP | `ops/healthcheck.py::verify_static_ip()` at startup and every 5 min: fetch public IP from 2 independent echo services; must equal `STATIC_IP` in env **and** each other. Mismatch → Indian leg (and any broker that requires it) `TRADING_DISABLED`, Telegram alert. |
| Daily 2FA login, no automation of credentials | 08:00 IST Telegram message with Kite login URL. Redirect URL → small HTTPS endpoint on the VPS (`/kite/callback`) captures `request_token` → `generate_session`. Bot **never** stores password/TOTP. No login by 09:10 → Indian leg OFF for the day; crypto unaffected. |
| < 10 orders/sec without registration | Global async token bucket, **hard cap 5 OPS** across all brokers, plus per-broker limits (Kite also has its own per-second API limits). Order manager refuses to exceed; it does not queue unboundedly. |
| Algo ID / strategy tag | Every order carries `tag` (Kite supports a 20-char tag) = `PD-<strategy_ver>-<plan_id>`; exchange Algo ID passed if/when broker exposes it. **[CONFIRM: does Zerodha assign an Algo ID for self-built retail algos below the OPS threshold?]** |
| Audit trail | Append-only `audit_log` table: who/what/why for every order — plan_id, rule IDs that passed, Final Check snapshot, risk-manager decision, broker response. |

### 3.2 Forex
- Only `CDS` segment INR pairs: USDINR, EURINR, GBPINR, JPYINR via Kite.
- `brokers/` exposes only three adapters; there is no generic "add a broker" path at runtime. A static denylist test asserts no offshore forex/CFD SDKs are in dependencies and no non-INR currency symbols can reach the order manager.

### 3.3 Crypto tax
- P&L engine records gross P&L, fees, **1% TDS (Sec 194S)** where deducted, and computes **30% (Sec 115BBH)** on gains with **no loss set-off**.
- **[CONFIRM KARNA HAI with your CA]** tax treatment of crypto *futures/options* on Delta/CoinDCX (VDA vs business income) — the engine will make the rate configurable, default to the conservative 30%-no-set-off view.
- Both exchanges are FIU-IND registered per your brief; bot does not verify this.

### 3.4 First-run compliance checklist
See `docs/COMPLIANCE_CHECKLIST.md`. The bot prints it on first start and refuses to leave `SETUP` state until every item is answered `yes` via CLI.

---

## 4. Architecture

### 4.1 Process layout
```
                 ┌──────────────────────────── VPS (Mumbai, static IP) ───────────────────────────┐
 Telegram  ◀───▶ │ ops/telegram_bot ──commands──▶ control bus (asyncio queues + Postgres state)  │
                 │                                                                                │
 Kite WS ───────▶│ data/feed ──ticks──▶ candle builder (5m,15m,1h,4h,D,W) ──▶ data/store (Timescale)│
 CoinDCX WS ────▶│                                                                                │
 Delta WS ──────▶│ engine/* (pure functions over candles) ──▶ planner ──▶ final_check             │
                 │                                        │                     │                 │
                 │ llm/analyst (read-only: candles, plans; writes text only) ◀───┘                 │
                 │                                                              ▼                 │
                 │                 risk/risk_manager (read-only limits) ──veto/allow──▶           │
                 │                                                              ▼                 │
                 │ execution/order_manager ──▶ brokers/{zerodha,coindcx,delta}                    │
                 │        ▲ reconciliation every 60 s                                             │
                 │ risk/kill_switch  (separate process; own broker sessions; /kill)               │
                 │ ops/healthcheck (heartbeat, feed staleness, IP check) ── dead-man ──▶ no entries│
                 │ learning/* (offline jobs; read DB; write proposals only)                       │
                 │ ops/dashboard (FastAPI, read-only views)                                       │
                 └────────────────────────────────────────────────────────────────────────────────┘
```
- **Main bot** and **kill switch** are separate supervisord/systemd services. The kill switch has its own broker clients so it works even if the main loop is hung.
- Postgres/TimescaleDB in docker-compose; daily encrypted backup.

### 4.2 Module responsibilities (matches the prompt's tree)
| Module | Responsibility | Key outputs |
|---|---|---|
| `config/` | `app.yaml` (universe, schedules), `risk_limits.yaml` (**read-only**, checksum pinned), secrets via env | typed `Settings` (pydantic) |
| `brokers/base.py` | `BrokerAdapter` ABC: `auth`, `quote`, `candles`, `place/modify/cancel`, `positions`, `orders`, `margins`, `stream` | normalized `Order`, `Fill`, `Position`, `Candle` |
| `data/feed.py` | WS ticks → candles; gap detection; backfill from REST | closed candles only to engine |
| `data/calendar.py` | econ calendar (US/IN/EU/UK/CN, NFP/CPI/PMI/GDP...), NSE/MCX holidays, blackout windows | `is_blackout(ts, symbol)` |
| `rulebook/rules.py` | each rule = pure function, ID = rulebook ID (M1..M22, N1..N26, 3.8 rows, Final Check 1..100) | `RuleResult(id, pass, value, threshold, note)` |
| `engine/territory.py` | important levels, breach, initiator, sustenance (closes beyond), territory state machine per TF | `Territory(side, breach_level, initiator, sustained_closes)` |
| `engine/momentum.py` | impulse/correction legs on bodies, one TF lower; retracement %; speed (candle count); wick ratio | `LegStats` |
| `engine/structure.py` | range (4 touches), trend, channel; build-up; V normal/lopsided | `Structure`, `BuildUp`, `VFormation` |
| `engine/confirm.py` | probe, flush, PDH/PDL, C/S/A candle, phases 1/2/3, 70/30 dominance | confirmations list |
| `engine/selection.py` | workflow 3.2: Nifty → sector grid → B/M/BE score → watchlist | ranked watchlist |
| `engine/planner.py` | template 3.5 → `TradePlan` (entry, stop, target, R:R, qty, management) | `TradePlan` |
| `engine/final_check.py` | 100 points → table; any FAIL → `NO_TRADE` | `FinalCheckReport` |
| `risk/risk_manager.py` | hard limits §7; pre-trade and continuous | `allow/veto(reason)` |
| `execution/order_manager.py` | idempotent client IDs, entry + exchange stop (SL-M / stop-market), retries, partial fills, reconciliation | state machine per order |
| `learning/*` | journal, mistake tags, daily/weekly reports, proposals, walk-forward backtest | reports, proposals |
| `llm/analyst.py` | Mode A pre-market narrative, post-market review text, explanations | text, never orders |
| `ops/*` | scheduler (IST), Telegram, dashboard, healthcheck | — |

### 4.3 Tech stack
Python 3.12, asyncio, pydantic v2, SQLAlchemy 2 + asyncpg, TimescaleDB, `kiteconnect`, Delta/CoinDCX via official REST/WS (thin own clients if SDKs are weak), `python-telegram-bot`, FastAPI, APScheduler, `structlog`, pytest + pytest-asyncio + hypothesis, Docker + compose, supervisord. Claude API via official `anthropic` SDK; model configurable in `app.yaml`.

### 4.4 Order lifecycle (state machine)
`PLANNED → APPROVED(auto|human) → RISK_OK → ENTRY_SENT → ENTRY_(PARTIAL_)FILLED → STOP_PLACED → OPEN → (BOOKED_25/50 | PYRAMID_ADD)* → EXIT_SENT → CLOSED`
- If `STOP_PLACED` is not confirmed within 5 s of any fill → immediately market-exit that fill and alert. (No naked position, ever.)
- Client order ID = hash(plan_id, leg, attempt) → retries are idempotent.

---

## 5. Rulebook → code

### 5.1 Data requirements
- Timeframes: 5m, 15m, 1h, 4h, D, W, M (Monthly only for positional pair). Nothing below 5m (N14).
- Indian equity: Nifty 50, sector indices, Nifty 200 F&O constituents, ₹100–₹4000 filter with exception list (Maruti-class needs explicit allowlist from you).
- Option-chain bid–ask spread per stock for liquidity filter (Kite quote depth).

### 5.2 Pipeline (live, per evaluation cycle on candle close)
1. `calendar.is_blackout` → skip.
2. Territory on HTF (two-TF pairs: 15m→1h intraday, D→W swing).
3. TTF momentum legs of opposite side → 100% retracement detected?
4. V-formation type; last attempt of failing side → failed?
5. Build-up: ≥4 alternating touches at the dominant side's better price.
6. ≥2 confirmations from {probe, PDH/PDL, flush done, phase, C/S/A candle, 70/30}.
7. Sector correlation (≥ N sector stocks same breach direction).
8. Planner → stop/target per table 3.8, target = nearest opposing price-action level.
9. R:R + qty computed and reverse-checked (§5.4).
10. Final Check 100 → any FAIL = `NO_TRADE` + reason logged + watchlist.
11. Risk manager → allow/veto.
12. Semi-auto: Telegram plan card → `/approve <id>` within TTL → order manager.

### 5.3 Measurable proxies for interpretive rules (initial, tunable in `params.yaml`)
| Rule | Proxy (v0) |
|---|---|
| Important level | swing high/low on HTF with ≥2 prior reactions (reversal ≥ X% or ≥ k ATR-free body-sum) within lookback L |
| Sustained break | ≥ `sustain_closes` (default 2) HTF closes beyond level |
| Impulsive candle | body ≥ `impulse_body_mult` × median body of prior 10; close in top/bottom 25% of range |
| Corrective leg | median body < prior impulse median, ≥ 40% candles with wick > body |
| Retracement % | on bodies/closes only, measured one TF lower |
| Range / build-up | ≥4 alternating touches (R-S-R-S) within band; band width ≥ min; target ≥ 2× stop distance else "build-up only" |
| V normal vs lopsided | return into origin consolidation; body close beyond = lopsided |
| Probe | wick/close beyond level then close back inside within ≤2 candles; bounce heights compared across probes |
| Flush | dip beyond level by < probe threshold, ≥1 attempt counted, max 3 |
| 70/30 dominance | ratio of (impulse body sum × speed) buyer vs seller over last cycle ≥ 70/30 |
| Retail illusion | **named-pattern proxy**: price at a level the opposite side "trusts" (prior S/R inside the dominant side's territory, touched ≥2×) — must be explicitly identifiable, else FAIL |
| "Logic present" | conjunction: territory + opposite side present + build-up at better price + retail-illusion proxy all PASS |
| Fundamental reason | calendar event or flagged news within window for symbol/sector; else FAIL for breakout-type trades (LLM may *suggest* a reason, but only a calendar/news record counts) |
| Liquidity crunch | corrective-candle range ≥ X× normal, wick ratio high, sudden reversals → sector skipped |
| Design matches sector | same breach direction and date window as sector index |

Every proxy is versioned; changing one = new rulebook version (§6.3).

### 5.4 Numbers (in code, reverse-checked)
```
Long  R:R = (T − E) / (E − S);  Short R:R = (E − T) / (S − E)
Reverse:  E ± R:R × |E − S| == T   (tolerance 1 tick)
Qty = floor(trade_risk ₹ / |E − S|) rounded to lot size
Reverse:  Qty × |E − S| ≤ trade_risk
Daily risk % = Σ(Qty × |E − S|) / capital × 100 ≤ budget (≤1%)
```
Both forward and reverse computed with `Decimal`; mismatch → FAIL point 71/76.

### 5.5 Final Check
All 100 points implemented as functions with explicit status `PASS | FAIL | N/A(reason)`. `N/A` is only allowed for points listed in a fixed allowlist (e.g., spread rules when not trading spreads, pen-and-paper profile). Anything else non-PASS → `NO_TRADE`.

### 5.6 Out of scope for v1
- Mode G long–short spreads (P/E data source, monthly manual review) — proposed for a later phase.
- 3rd-TF early entries — disabled until 2-TF version passes Phase 4.
- Counter-trend trades — disabled (rulebook: only for already-profitable traders, no numeric threshold).

---

## 6. Learning system (controlled)

### 6.1 Daily
- 16:00 IST (equity) and 00:00 IST (crypto): journal every trade and every rejected setup with rule-level pass/fail, entry/exit quality, slippage, mistake tags.
- Daily progress report: P&L (gross + net of costs/taxes), win rate, avg R:R, expectancy, max DD, rule-wise hit rate, top 3 mistakes, what went right → Telegram + dashboard.

### 6.2 Weekly
- Review engine → proposals (e.g., `momentum.ok_band 20→15 for 15m`).
- Each proposal: walk-forward backtest (out-of-sample windows) + 2-week paper run in shadow alongside current version.
- Promotion criteria (all): OOS expectancy better with bootstrap 95% CI not crossing current; ≥100 OOS trades; max DD not worse; no risk-limit breach; param change within pre-declared bounds.
- Pass → `/approve` request to you. Approve → git tag `rulebook-vX.Y`, CHANGELOG entry, one-command rollback.

### 6.3 Guard rails
- Learning code has DB read + `proposals` table write only. It cannot write `params.yaml` or `risk_limits.yaml`; promotion is a separate CLI run on your approval.
- `lessons.md` and per-stock profile drafts written in rulebook format.

### 6.4 Autonomy levels
| Level | Behaviour | Default |
|---|---|---|
| L0 Paper | virtual fills only | Phases 3–4 |
| L1 Semi-auto | bot plans, you `/approve` each trade | Phase 5 |
| L2 Auto | bot executes within limits, you can `/pause` | only after Phase 5 data + your explicit approval, per market |

---

## 7. Risk limits (hard, read-only)

`config/risk_limits.yaml` — mounted read-only in the container, SHA-256 pinned in an env var; mismatch at startup → refuse to start.

| Limit | Value |
|---|---|
| Daily risk budget | from your accuracy per table 3.8 (0.25–1%); **hard ceiling 1%** |
| Daily loss limit | 2% of capital → stop all trading for the day |
| Weekly DD | 5% → pause until manual `/resume` |
| Monthly DD | 10% → pause until manual `/resume` |
| Max open positions | **[CONFIRM]** (proposal: 3) |
| Trades per sector | 2 (hard max 3) |
| Range trades | ≤ 20% of trades (rolling) |
| Crypto leverage | ≤ 3x (default; per-exchange cap) |
| Stop-loss | mandatory, exchange-side; no stop → no position |
| Dead-man | heartbeat / feed / broker API stale > 60 s → no new entries |
| Reconciliation | every 60 s; mismatch → pause + alert |
| Blackouts | **[CONFIRM]** window around high-impact events (proposal: −15 / +30 min), exchange halts, illiquid conditions |
| Revenge block | after SL, same symbol + same territory blocked until territory changes |
| OPS | ≤ 5 orders/sec global |

Kill switch: `/kill` (requires second confirmation `/kill CONFIRM` within 30 s) → cancel all open orders → square off all positions on all 3 brokers → `KILLED` state; restart needs CLI.

---

## 8. Scheduling (IST)
| Time | Job |
|---|---|
| Sun 18:00 | weekly calendar + sector ranges/build-ups (3.1) |
| 08:00 | Kite login link on Telegram |
| 08:30 | Mode A pre-market report + watchlist |
| 09:15–15:30 | equity/F&O live evaluation (on candle close) |
| 09:00–17:00 | currency derivatives **[CONFIRM current NSE CDS hours]** |
| 15:15 | intraday square-off guard (before broker auto-square-off) |
| 16:00 | equity post-market review |
| 00:00 | crypto daily review |
| 24/7 | crypto evaluation, reconciliation (60 s), healthcheck, IP check |
| Weekly | learning cycle |

---

## 9. Rollout phases & gates
| Phase | Work | Gate |
|---|---|---|
| 0 | This doc + compliance checklist | **Your approval** |
| 1 | Broker adapters, feed, candle store | Read-only endpoints on all 3 pass; Delta testnet full order lifecycle; Zerodha/CoinDCX order path via mocks + 1 approved tiny cancel-only order (F1); built candles match broker historical candles (OHLC within 1 tick) for 5 symbols × 5 days |
| 2 | `rules.py` + unit tests | Every rule has tests; sahi/galat fixtures reproduce the expected verdict (unavailable fixtures listed) |
| 3 | Backtest (≥2y, costs + slippage + taxes) | +ve expectancy, DD within limits, ≥100 trades; crypto evaluated separately |
| 4 | Paper trading, live data | 4–6 weeks; results within tolerance of backtest |
| 5 | Live, 5–10% capital, L1 semi-auto | 4 weeks; no limit breach; reconciliation clean |
| 6 | Scale-up | monthly review + your approval |

---

## 10. Repository layout (planned)
```
propdesk/            # package (tree as in master prompt)
docs/PHASE0_PLAN.md
docs/COMPLIANCE_CHECKLIST.md
docker/  docker-compose.yml  .env.example  pyproject.toml
CHANGELOG.md  lessons.md
```
Secrets: env vars only; `.env` git-ignored; pre-commit secret scan.

---

## 11. Open questions for you
(Also listed in chat.) Answers go into `config/app.yaml` and `config/risk_limits.yaml` in Phase 1.
1. Total capital and split (equity cash / F&O / currency / crypto).
2. Intraday, swing, or both.
3. Daily risk % and your current journal accuracy.
4. Static-IP VPS ready? Kite Connect subscription active (with historical data)?
5. CoinDCX and Delta instruments (coins; spot/futures/options).
6. Telegram bot token (set as env var on VPS — **never paste it in chat**) and your chat ID.
7. Semi-auto (L1) as live default — agree?
8. Max open positions; news blackout window.
9. MCX access (needed for commodity rulebook fixtures)?
10. Allowlist for > ₹4000 stocks (e.g., Maruti).
