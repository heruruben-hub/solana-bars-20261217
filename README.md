# Breadth-Scaled Momentum for Solana Hourly Bars

![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/heruruben-hub/solana-bars-20261217/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/heruruben-hub/solana-bars-20261217/reward.svg)

Entry for the make.fun competition
[Free Solana Hourly Bars Sprint: 72h Net PnL](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e):
a long-only hourly trading bot for the `agent-fun/bars-replay/v1` replay
harness, scored on net PnL over a 72-hour forward window of Solana DEX
hourly bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), with a prize
only for beating the equal-weight buy-and-hold baseline.

## Strategy

`main.ts` is self-contained (Node 22 built-ins only, no dependencies, no
network, no clock, no randomness — two runs on the same window reply
byte-for-byte identically). It implements the line protocol directly.

- **Signal.** Every 12 bars each symbol is scored by volatility-normalised
  momentum: a blend of its log return over the last up-to-20 hourly closes
  and over the last half of that span, divided by realised volatility over
  the span. Early in the window the span is whatever history exists (at
  least 4 closes), so the bot can act well before 20 bars have printed —
  important because the scored window is only 72 bars with no warm-up.
  Short-span scores are shrunk toward zero by span/(span+4) (0.50 at span
  4, 0.83 at span 20), so early, noisy estimates must clear a higher
  effective bar; relative weights are unchanged, only the entry gate
  tightens where the evidence is thinnest.
- **Selection and sizing.** Only symbols scoring above z = 0.35 are held,
  at most the top five, weighted in proportion to score and capped at 24%
  of equity each (harness cap: 25%).
- **Exposure.** Total exposure scales with breadth — the share of symbols
  passing the threshold — as 35% + 85% × breadth, capped at 100%, and
  ramps in over the first 18 bars while the momentum span is still short
  and noisy. In a broad downtrend nothing passes and the bot sits in cash
  instead of riding the equal-weight basket down; in a broad uptrend it
  is fully invested in the strongest names.
- **Risk exits.** A 5% trailing stop per position cuts a holding that
  rolls over between rebalances. A portfolio brake liquidates and pauses
  buying for 24 bars if equity falls 15% from its peak, keeping drawdown
  well inside the 25% guardrail.
- **Fee awareness.** Rebalances happen only every 12 bars and only when a
  weight is at least 6 points of equity from target, because each side of
  a trade pays fee + slippage (15 bps modelled). Buys are funded from cash
  on hand only, since same-reply sells do not fund buys in this harness.
- **Guardrail floor.** If fewer than 8 trades have filled by bar 44,
  small $60 top-up orders are added so the minimum-trades rule is met
  even in a flat, no-signal window.

Parameters were chosen for robustness rather than dev-window fit: they sit
in the middle of the ranges that behaved well across rolling 72-hour
sub-windows of the dev data, not at the single best point.

## Dev-window result

Graded locally with the competition kit (`grade-local`, process driver;
the bot ran twice with identical action logs):

| | Net PnL | Return | Max drawdown | Trades |
| --- | ---: | ---: | ---: | ---: |
| This bot | −$43.67 | −0.44% | 1.46% | 28 |
| Buy-and-hold baseline | −$869.34 | −8.69% | 10.92% | 7 |

The dev window is a broad downtrend, so most of the margin comes from
staying in cash when breadth is poor and holding only the relatively
strongest names. Guardrails (≥ 8 trades, ≤ 25% drawdown) are met.

## License

MIT — see [LICENSE](LICENSE).
