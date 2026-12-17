[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Nghyuu/pumpfun-dec17-entry-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Nghyuu/pumpfun-dec17-entry-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

# Fresh-Wave Paper Sprint Bot

A small deterministic trading bot for a six-hour paper-trading replay on
pump.fun-style bonding curves. It is a single Node program (`main.ts`,
standard library only) that speaks newline-delimited JSON: it reads a
`hello` handshake, then for every `batch` of trades, marks, fills and the
account snapshot it answers with exactly one `reply` line containing its
orders for that slot. A `done` message ends the session silently.

## How it trades

- **Join fresh waves, not old stories.** A mint only becomes a candidate
  while it is actively trading, still young, and showing broad buy
  pressure: several distinct buyers, one-sided buy volume, a price that
  has started lifting but has not already stretched too far, and no sharp
  pullback from the recent high.
- **Small tickets.** Each buy is roughly 0.02–0.055 SOL, always capped at
  0.9% of the mint's real SOL reserves and skipped entirely when reserves
  are too thin for a clean exit. At most five positions are open at once.
- **Fast, full exits.** Positions are sold in full on a take-profit pop, a
  stop-loss, a trailing drop after a good peak, a momentum flip where
  sellers take over the tape, or a maximum holding time — whichever comes
  first. Nothing is held hoping for a second act.
- **Rotate, never revisit.** Every mint is attempted at most once, so the
  book spreads across many distinct names over the window. If slots pass
  with too few distinct mints traded, the entry gate eases a little; once
  rotation is comfortable, the gate tightens to protect the score.
- **Respect the plumbing.** Pending orders are tracked by client id,
  rejected or failed orders free their seat (a failed sell is retried on a
  later batch), the account snapshot is treated as the source of truth for
  holdings, and ticket size shrinks while the book is in drawdown.

## Running it

The bot is a pure stdin-to-stdout program with no output files, no network
and no randomness, so two runs over the same input produce byte-identical
replies:

```sh
node main.ts < session.ndjson
```

`sim.mjs` is a practice simulator: it replays a folder of recorded trade
events grouped by slot, models roughly 1.25% fees plus a fixed per-order
fee and two-slot execution latency, and reports net PnL, distinct
round trips, maximum drawdown and fill counts.

## License

MIT — see `LICENSE`.
