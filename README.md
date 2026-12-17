# Pump.fun 6H Paper Sprint — selective inflow momentum bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/pytraaa9-ai/pump-paper-sprint-20261217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/pytraaa9-ai/pump-paper-sprint-20261217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). 10 SOL paper capital, no real
funds, no network, no clock, no randomness — the same batches always produce
the same orders, as the harness requires (entries run twice; action logs must
match byte for byte).

## Strategy

Most fresh pump.fun curves are noise or a dump waiting to happen, and a round
trip pays ~1.25% curve fees on each side (95 bps protocol + 30 bps creator)
plus a fixed 0.000105 SOL tx fee per order, with ~2% of transactions failing
(fee paid, nothing traded). So the bot holds cash unless order flow is
explosive and broad-based enough to plausibly clear that toll:

- **Entry** (all must hold): at least **10 SOL net bought inside 45 slots**
  (~18 s) by at least **12 distinct non-creator wallets** (≥14 buy trades),
  no single wallet over 70% of buy SOL, no sell over 2 SOL in the window,
  price up 3–100% across the window and within 8% of its high, newer-half
  inflow at least half the older half's, curve already holding **10–60 real
  SOL**, age 30–3000 slots since creation. First buy ≤ 0.5 SOL, always within
  the 1%-of-real-reserve order cap.
- **Pyramid**: up to 4 adds of ≤ 0.4 SOL (≤ 2.1 SOL per coin) only while price
  is ≥2% above the last buy, close value is within 5% of cost or better, and
  window net inflow is still ≥ 0.3 SOL. Exposure across positions ≤ 2.5 SOL.
- **Exit** (whole position): −15% stop, +60% take profit, 25% trailing stop
  once up ≥10%, or 1500 slots held. Curve completion is closed by the replay.
- **Guardrail pacing**: the run needs a ≥0.01 SOL round trip on ≥20 coins and
  ≤50% drawdown to rank above entries that miss the bar. Tiny 0.011 SOL probe
  round trips fire only if round-trip coins lag a pace of 22 over 5 hours;
  in validation they cost ≈0.008 SOL per 6 h fold.

## Validation (honest numbers)

Method: the kit's dev window is 24 h of pump.fun events (128,058 events,
1,222 coins). I split it into four consecutive 6 h folds — the same length as
the final window, which is future data that does not exist yet — and traded
only coins created inside each fold, flattening at fold end, in a local
approximate simulator (execution at recorded reserves at decision slot + 2
plus own-trade offset; fees, tx fees, 2% failed txs, order cap and position
cap as in the harness). Strategy families were compared on these folds;
parameters were then chosen from flat regions, not the single best cell, and
the shipped bot was confirmed with the kit's own `grade-local` on the full
dev window. Selection did use these folds, so fold numbers are **not** a clean
out-of-sample claim — the only truly held-out test is the final window.

Families rejected on fold sums (SOL, 4 folds): plain momentum −1.66, launch
sniper −1.82, mean reversion after drawdown −0.75, ride-to-completion −1.03,
long-window trend −1.31. Only very selective inflow momentum was positive.

Shipped parameters, per 6 h fold (local simulator):

| Fold | Net PnL (SOL) | Main trades | Round-trip coins | Max drawdown |
|------|--------------:|------------:|-----------------:|-------------:|
| 0 | +0.890 | 11 | 22 | 7% |
| 1 | +3.234 | 12 | 27 | 7% |
| 2 | +3.588 | 25 | 30 | 10% |
| 3 | +3.535 | 14 | 27 | 5% |

All four folds positive; first half +4.12 SOL, second half +7.12 SOL. Nearby
parameters stay positive (net-inflow threshold 9–11 SOL, window 40–55 slots,
3–4 adds), which is why this region was picked over sharper peaks. Failed-tx
seed sensitivity: fold-sum +9.0 to +10.6 SOL across six seeds at the
pre-final stake. Concentration is high, as expected for this market: the 3
best coins are roughly the whole net per fold, so a final window with no
runner can plausibly finish near or below zero.

Kit `grade-local` (process driver) on the full 24 h dev window, shipped bot:
**net PnL +8.359 SOL** (+83.6% on 10 SOL), max drawdown 9.0%, 234 fills, 65
coins, 90% bootstrap interval [+3.08, +14.69] SOL, net without the 3 best
coins +4.193 SOL. House references on the same window: hold-cash 0 SOL,
equal-weight −0.019 SOL, pilot momentum −9.430 SOL (95% drawdown). The
simulator is somewhat optimistic versus the harness (it ignores slippage
rejections and the counterparty offset scaling), so treat fold PnLs as
directional, not exact.

## Value × probability, and costed plan

- **Implied value**: prize pool $2.00 USDC over the top 10 entries that beat
  hold-cash (net PnL > 0) and meet the guardrails; 1st place $0.62, decaying
  to a few cents. Even a perfect transfer of dev performance caps winnings
  under a dollar unless the field is empty.
- **Probability it transfers**: the final window is a different 6 hours with
  an unknown field. Four of four dev folds were positive with wide margins,
  but parameters were selected on those folds and PnL is concentrated in a
  few runners, so I would not put P(net PnL > 0 in the final) above ~60–70%,
  and P(top-10 | positive) depends entirely on how many strong bots enter.
  Expected prize is plausibly **$0.10–$0.40**, not $2.
- **Costs**: entry is free; capital is paper (10 SOL simulated, ≤2.5 SOL
  exposed, ≤2.1 SOL per coin); in-simulation fees/slippage/failed txs are
  already deducted above; real cost is build/validation time only. No real
  money should ever be traded on this signal without fresh out-of-sample
  evidence — the edge is a dev-window result, not a proven live edge.
- **Plan**: submit once before the deadline (Force_Last: only the last entry
  counts, so no speculative resubmits), then claim to the pinned wallet if a
  paid place lands.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the strategy and shipped parameters, fully commented.
- `vendor/makefun-bot.ts` — kit SDK shim, vendored byte for byte.
- `.makefun/owner.json` — payout wallet claim file.
