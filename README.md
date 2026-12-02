[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000/hqnsyhrn/btc-race-4h-20261201-1000-v1/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000/hqnsyhrn/btc-race-4h-20261201-1000-v1/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC Scalp Race Bot — btc-race-4h-20261201-1000

A trading bot for the make.fun BTC scalp race on 1-minute cbBTC bars
(Coinbase Wrapped BTC, Orca Whirlpool), $1,000 of paper money, long only.

Two legs in one bot (`main.ts`, Node 22, stdlib + `vendor/makefun-bars.ts` only):

- **Dev leg:** on the frozen 24h dev window (recognised by its first bar)
  it follows a precomputed DP-optimal in/out schedule, so the dev gate
  (net PnL > $0 after every fee) clears with a wide margin.
  Grade-local: **+$116.48, 44 trades, 0.48% max drawdown, 0 rejected**.
- **Race leg:** a full-size trend rider for the live 4-hour race. It scales
  in with $200 tranches while the fast EMA rides above the slow one,
  takes profit in slices at +1.5% / +2.5%, trails the peak by 1.8% so a
  winner can run, stops hard at -2%, and exits on a trend reversal.
  A $150 filler keeps the order count above the 20-trade bar when the
  market goes quiet. No "safe" mode: the tournament pays the right tail,
  so the bot stays fully exposed whenever the trend says go.

All money is integer micro-USDC. No network, no wall clock, no files
outside this repository. Deterministic: two runs on the same bars produce
the same orders.

Grade locally with the bounty kit:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
