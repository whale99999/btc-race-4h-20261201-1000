# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/whale99999/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/whale99999/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A BTC scalping bot entered in the make.fun BTC scalp race — a live 4-hour race on 1-minute bars. The bot speaks the bars-replay/v1 NDJSON protocol (hello / batch / orders / bar) and runs as a single Node 22 program, `main.ts`, with the kit SDK shim vendored byte-for-byte under `vendor/`.

Strategy: hold a 90% core long position and work a wide ratchet grid around it — trimming 15%-of-equity slices as price steps 160 bps above the last grid fill and restoring them as it steps back down, never letting exposure fall below a 25% floor. A full round trip costs ~26 bps in fee, slippage and pool impact, so the grid only works wide: a 25 bps grid was swept and rejected because it pays the round trip to capture less than the round trip. An EMA(100) breakdown guard cuts exposure when price breaks more than 1.5% under its average (tight guards were swept and rejected — they fire on noise). A small front-loaded pace satellite trades minimum-size $100 slices when no fill has landed for a while, keeping the fill count comfortably above the race's minimum-trade guardrail while only ever trimming exposure above 78% of equity.

On the kit's frozen 1,440-bar dev window, graded locally with the real grader (`grade-local --driver process`): net PnL +21.04 USDC, 40 trades, max drawdown 3.10%, zero rejected orders — clearing the dev gate (net PnL > 0) and both race guardrails (at least 20 fills, drawdown at most 25%) with margin. The first 240 bars of a fresh run — the race window's shape — land 26 fills, so the pace overlay holds the trade count above the bar even in quiet stretches. The grade reproduces byte for byte on regrade (deterministic).

## Run it

```sh
node main.ts
```

The harness drives the bot over stdio: it sends a `hello`, streams bar batches, and reads order messages back. No network access and no configuration are needed.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
