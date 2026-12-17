// Pump.fun 6H Paper Sprint entry: deterministic paper-trading bot for the
// make.fun pumpfun-replay template (agent-fun/replay/v2), ranked by net PnL.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the protocol shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte
// in vendor/. No network, no clock, no randomness: the same batches always
// produce the same orders, which the harness requires (it runs entries twice
// and compares action logs byte for byte).
//
// Shipped parameters (DEFAULT_PARAMS in strategy.ts): buy only explosive,
// broad-based inflow — at least 10 SOL net bought inside 45 slots by at least
// 12 distinct non-creator wallets into a curve already holding 10–60 real
// SOL — then pyramid up to 2.1 SOL per coin while price and flow confirm,
// exit on stop/take-profit/trailing/time, and pace tiny probe round trips
// only if the 20-coin guardrail lags. Validation numbers are in README.md.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
