# Pump Sprint — Momentum Paper Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/GitGPT-jpg/pump-sprint-1212b/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/GitGPT-jpg/pump-sprint-1212b/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the make.fun Pump.fun 6h Paper Sprint
(`agent-fun/replay/v2` protocol, 10 SOL paper portfolio).

## Strategy

- **Entry filter:** only bonding curves already holding real SOL (not brand-new
  dust, not nearly-graduated), young enough to still move, where the last
  ~200 slots show heavy net buying from many distinct wallets and a price gain
  large enough to prove demand but below the tail-chasing zone.
- **Sizing:** capped by the harness 1%-of-real-reserve order limit, an own
  per-position cap, and free cash; dust-sized orders are skipped so tx fees
  never eat the trade.
- **Exits:** mechanical take-profit, stop-loss, trailing stop once a gain is
  established, a time stop, a liquidity-drain exit, and a momentum-flip exit
  when recent sell volume overwhelms buying.
- **Guardrails:** at most the harness position cap is ever held, coins are not
  re-entered until a broad set of distinct coins has been traded, a cooldown
  follows every exit, and opening stops late in the 6h window with a full
  flatten before the end.
- **Determinism:** no clock, environment, or randomness — decisions are a pure
  function of the hello/batch stream, so repeated executions send identical
  orders for every slot.

## Running

Requires Node 22.18+ (TypeScript is run as-is, no build or install step):

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout: it reads `hello` and
`batch` lines and replies with one `orders` line per batch. The vendored
`vendor/makefun-bot.ts` shim owns the wire format; `main.ts` holds the
strategy.
