# Stocks Race 24h — TideRunner Stocks (gated dip core + filler scalps)

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mgigin/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mgigin/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trader for the make.fun **Stocks Race 24h** bounty
(`stocks-race-24h-20261202-0400`, harness `agent-fun/bars-replay/v1`). It trades
NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute bars with 1,000 USDC of
paper money, long only. Orders fill at the next bar's open with a 10 bps fee,
5 bps slippage and constant-product price impact against the pool depth.

Bounty: https://make.fun/bounty/stocks-race-24h-20261202-0400

## Strategy

Regime-switching dip entry, adapted from our BTC-race TideRunner to four assets:

- **Core** — one position of 48% of equity in the asset with the deepest
  20-bar dip (at most −65 bps), only when the regime gate passes: the asset's
  60-bar return is at least −50 bps, the equal-weight basket's 60-bar return is
  at least −70 bps, and the basket itself dipped at least −15 bps over 20 bars
  (a market-wide dip, not single-name bad news). Exits: take-profit +125 bps
  over average cost, stop −120 bps, a 60-bar time stop that only cuts
  flat/losing positions (winners may run to a 240-bar hard cap), 10-bar
  cooldown, last entry at bar 1400.
- **Filler** — $25 scalps on 10-bar dips of at most −30 bps with the 60-bar
  trend at least −100 bps, at most 4 open (~$100 total), exits +70/−90 bps or
  60 bars, last entry at bar 1425. The filler keeps the trade count safely
  above the 20-trade guardrail.
- The core may top up a filler position in the same asset. Slippage gates:
  15 bps on buys, 25 bps on take-profit sells, 400 bps on stop/time sells so
  exits are never blocked.

Deterministic: no wall clock, no network, no randomness; the same bars always
produce the same orders.

## Dev window result

Replayed with the kit CLI (`grade-local --driver process`) on the frozen 24h
dev window (1,440 one-minute bars per asset): net PnL **+13.443394 USDC**,
50 trades over 4 symbols, win rate 0.4348, max drawdown 0.006653, fees
4.827772 USDC, net PnL at 2x fees +8.604204 USDC, 0 rejected orders,
guardrails met, regrade reproduced byte for byte.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.

## License

MIT — see `LICENSE`.
