# Breadth-Scaled Solana Momentum

![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/adithyafarhan182-bot/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/adithyafarhan182-bot/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)

Entry for the make.fun bounty
[Free Solana Hourly Bars Sprint: 72h Net PnL](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e).
New to make.fun? Join with referral
[mgwpv082](https://make.fun/r/mgwpv082).

## What it does

`main.ts` is a deterministic, long-only hourly trading bot speaking the
`agent-fun/bars-replay/v1` line protocol: it reads the `hello` message and
each hourly `batch` of bars on stdin, and answers every batch with one
`orders` line. No network, no randomness, no secrets.

The final window is only 72 hourly bars with no warm-up history, so the bot
is built to act from the first bar while refusing to chase noise:

- **Signal** — each asset is scored on multi-horizon momentum (3h, 6h, 12h,
  24h returns as history allows) plus a fast/slow EMA trend term, divided by
  the square root of realised volatility so quieter assets are not crowded
  out by meme-coin noise. In the first two bars, before any lookback exists,
  the opening bar's own shape (close vs open, close position in its range)
  stands in for momentum.
- **Selection** — only assets whose momentum clears a positive threshold
  are held, at most five at once, each capped at 23.5% of equity (safely
  under the 25% house cap), so capital concentrates in the strongest names
  instead of spreading evenly like buy-and-hold.
- **Exposure** — gross exposure scales convexly with market breadth: the
  fraction of assets showing positive momentum moves the book between cash
  and 92% invested. A broad rally is ridden hard; a broad slide is mostly
  sat out in cash, which is where the margin over buy-and-hold comes from.
- **Risk controls** — a name down more than 4.5% over 6 hours is exited
  outright; portfolio drawdown past 6% cuts exposure to 60%, past 10% to
  35%, keeping the book far from the 25% drawdown guardrail.
- **Cost control** — target drifts under 5% of equity are ignored and each
  name trades at most once per 20 bars (exits excepted), so fees and
  slippage stay small against a 72-hour window.
- **Guardrails** — if fewer than 8 trades have been placed by bar 36, small
  probe orders in the strongest names make up the minimum-trade count.

## Running it

Node 22.18+ runs the TypeScript directly:

```sh
node main.ts
```

It then waits for protocol lines on stdin. Local grading uses the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

## Licence

MIT — see `LICENSE`.
