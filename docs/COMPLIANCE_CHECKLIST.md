# PropDesk Bot — First-Run Compliance Checklist

The bot prints this on first start and stays in `SETUP` state until every item is answered `yes` from the CLI. Answers are stored with a timestamp in the audit log. Any `no` keeps the affected market disabled.

## Infrastructure
- [ ] VPS has a **static public IP** (Mumbai region recommended).
- [ ] That exact IP is **whitelisted with Zerodha** for Kite Connect order APIs.
- [ ] Static IP whitelisted with CoinDCX / Delta API keys (if the exchange supports IP whitelisting — strongly recommended).
- [ ] System clock synced (chrony/NTP); timezone handling is IST-aware.

## Zerodha (Kite Connect)
- [ ] Kite Connect app subscription active (incl. historical data if backtests use it).
- [ ] Redirect URL of the Kite app points to this VPS's `/kite/callback` over HTTPS.
- [ ] I understand the bot will **not** automate my password or TOTP; I log in daily via the Telegram link.
- [ ] Segments enabled on my account: Equity / F&O / Currency (CDS) — only those I intend to trade.
- [ ] I understand the bot caps order rate at 5 orders/sec (below SEBI's 10 OPS registration threshold) and tags every order.

## Forex
- [ ] I will trade forex **only** as INR-pair exchange-traded currency derivatives (USDINR, EURINR, GBPINR, JPYINR).
- [ ] I am not connecting any offshore forex/CFD broker (RBI alert list).

## Crypto
- [ ] CoinDCX and Delta Exchange India accounts KYC-complete; platforms FIU-IND registered.
- [ ] API keys created with **trade permission only — withdrawal permission DISABLED**.
- [ ] I understand 1% TDS and 30% tax (no loss set-off) apply; I will confirm treatment of crypto derivatives with my CA.
- [ ] I understand crypto trading uses an **untested adaptation** of the rulebook and stays paper-only until it passes its own gates.

## Secrets
- [ ] All API keys / tokens are in environment variables or a secret manager on the VPS, not in code, git, or chat.

## Risk acknowledgement
- [ ] I have reviewed `config/risk_limits.yaml` (daily risk ≤ 1%, daily loss 2%, weekly DD 5%, monthly DD 10%).
- [ ] I understand this is software built on a course rulebook, not financial advice; I can lose real money; final decisions and responsibility are mine.
- [ ] I know how to use `/pause`, `/kill`, and how to log in to each broker manually to square off if the bot is unreachable.
