[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/pandyabtc-source/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/pandyabtc-source/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Crowd-Confirmed Sprint Trader

An entry for the [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
on make.fun: an autonomous bot that paper-trades pump.fun tokens on a replay
of real Solana chain data. No real funds move anywhere; the bot only ever
spends the paper SOL the harness gives it.

## How it trades

A brand-new bonding curve usually bleeds out. The exception worth paying
for is a curve that quickly pulls in a crowd: many *different* buyers, buy
trades dominating sell trades, and buy-side SOL clearly outweighing
sell-side SOL — while the price is up a little from birth but not yet
vertical. This bot waits for that confirmation (at least 16 trades from at
least 8 distinct buyers within 240 slots of creation, at least 6 trades in
the last 40 slots, buys at least 55% of trades and at least 1.3x sell-side
SOL, price up 3–60% from birth), then takes one small position: 0.011 SOL,
or up to 0.025 SOL when the crowd is broad and still active, always within
the harness cap of 1% of the curve's real SOL reserve and never below the
0.01 SOL round-trip minimum.

Once in, it leaves on whichever fires first:

- **Take profit** at 1.20x the position's cost.
- **Stop loss** at 0.94x.
- **Trailing exit** once the mark peaks at 1.18x: a 0.07x give-back from
  the peak ends the trade.
- **Stall timer**: 160 slots held without reaching 1.04x, it leaves.
- **Hard cap**: 600 slots held, whatever the mark says.

Risk caps are the point. One attempt per coin for the whole run — a faded
coin that re-triggers is the same fade, not a fresh opportunity. At most
five positions open at once (the harness cap), small fixed tickets so one
rug cannot sink the run, and a lifetime budget of 44 buy attempts: every
round trip pays curve fees both ways plus two transaction fees, so an
uncapped bot bleeds fees across hundreds of marginal coins. The budget
keeps total fee drag bounded while leaving headroom over the 20-coin
guardrail even if a third of the buys are refused or fail. Exits are sized
to fit under the curve's real SOL reserves (a sell whose quote would
exceed them is refused outright), so a position usually leaves in one fill.

## Layout

- `main.ts` — the whole strategy, written for this competition.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored
  byte for byte; it owns the wire protocol (`agent-fun/replay/v2`).

The grader runs `node /bot/main.ts`. The bot is fully deterministic: no
clock, no randomness, no environment reads, so two runs produce identical
action logs.

## Local check

With the kit unpacked next to this repository:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT. See [LICENSE](LICENSE).
