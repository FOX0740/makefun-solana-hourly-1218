# Solana Hourly Bars Bot

![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg) ![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/FOX0740/makefun-solana-hourly-1218/rank.svg) ![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/FOX0740/makefun-solana-hourly-1218/reward.svg)

A deterministic hourly trading bot for make.fun's `solana-bars-1h` template: 10,000 USDC of paper money across seven Solana assets, ranked by net PnL against buy-and-hold. Paper only.

## Strategy

Cross-sectional momentum with regime-scaled exposure. The bot opens
with a 3% probe across the three strongest symbols, then rebalances
every 8 hours. Symbols are ranked by a blend of 24h and 72h returns
with a mild penalty for realised volatility, and the top four positive
names are held with score-weighted sizes under the per-symbol cap.

Total exposure follows the regime: `clamp(0.30 + 0.6 * breadth +
2 * median 24h return, 0.20, 0.90)`, where breadth is the share of
symbols rising over 24 hours. Broad strength leans the book in; a
falling tape shrinks it toward the 20% floor, which is how it aims to
finish above buy-and-hold. Each position carries an 8% hard stop and
a trailing stop that arms after a 12% gain; stopped symbols sit out
for 16 bars. Rotation sells settle one bar before the buys they fund,
and rebalances smaller than 2% of equity are skipped to save fees.

## Run

Requires Node 22.18 or later; TypeScript runs as-is, nothing to install.

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

With the competition kit downloaded, grade it locally:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree .
```

MIT licensed; see `LICENSE`. The shim in `vendor/` is make.fun's SDK.

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
