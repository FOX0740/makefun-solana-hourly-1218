# Free Solana Hourly Bars Sprint — regime-scaled momentum bot

![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg) ![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/FOX0740/makefun-solana-hourly-1218/rank.svg) ![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/FOX0740/makefun-solana-hourly-1218/reward.svg)

A deterministic hourly-bars trading bot for make.fun's `solana-bars-1h`
template (72-hour forward window, ranked by net PnL against a
buy-and-hold baseline). Paper money only — no real funds, wallet, key or
network is touched. It runs as `node main.ts` on Node 22.18+ with zero
dependencies; `vendor/makefun-bars.ts` is the vendored SDK shim from the
competition kit, unmodified.

## Strategy

Over a 72-hour window with no warm-up, buy-and-hold is beaten either by
sitting in cash through a downtrend or by concentrating in the strongest
assets through an uptrend, so exposure follows the tape:

- Every 8 hours the seven assets are ranked by a blended score (6h and
  18h returns, fast/slow EMA trend, minus a volatility penalty — calm
  strength outranks jumpy strength).
- Only top names with a positive score are held (top 4 when breadth is
  broad, top 3 when it is not), sized with a gentle decay by rank and
  capped at 23.5% per asset, under the 25% harness cap.
- Total exposure scales with market breadth and the median score: broad
  strength gets a near-full book, a weak tape keeps most capital in
  cash. This kit's development tape is a broad downtrend; replaying
  variants on it showed a lower exposure floor and smaller opening
  probes help, while slower rebalancing and tighter stops hurt.
- Positions are cut hourly on a −3.5% hard stop or a 5% trailing stop
  from the peak close since entry, keeping drawdown far inside the 25%
  guardrail. Small early probes in the two strongest names avoid being
  flat-footed if the window opens with a rally, and a late-window guard
  ensures the 8-trade minimum is met even in a signal-free tape.

Deterministic: no clock, no randomness, no environment reads; all state
comes from the bars themselves, so two runs produce identical orders.

## Files

- `main.ts` — the strategy (entry point).
- `vendor/makefun-bars.ts` — vendored SDK shim from the kit, unmodified.
- `LICENSE` — MIT.

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
