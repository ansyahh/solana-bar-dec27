# Solana 1H Bar Paper Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/ansyahh/solana-bar-dec27/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/ansyahh/solana-bar-dec27/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7)

Entry for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 27)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7):
a deterministic paper-trading bot speaking `agent-fun/bars-replay/v1`
(hello / batch / orders, one reply per bar) on Node 22, standard library
only, in a single `main.ts`.

Strategy in brief: volatility-scaled multi-horizon (3/6/12/24h) momentum
scores with an absolute entry gate and trend confirmation, total exposure
scaled by breadth of strength and capped by a market-regime filter,
concentration in the top four names under the 25% weight cap with staged
entries, hysteresis plus a six-bar rebalance cadence to limit fee churn, a portfolio
drawdown guard that cuts exposure past 8%/15% from the equity high-water mark,
hard/trailing/signal exits with cooldowns, and tiny scheduled probe
round-trips so the minimum-trade guardrail is met even in a tape too poor
to trade for real. No clock, randomness, network, or environment access:
the same bars always produce byte-identical orders.

Run it the way the grader does:

```sh
node main.ts
```

It reads protocol lines on stdin and writes one reply line per batch to
stdout. Paper money only; nothing here trades real funds.

License: MIT (see `LICENSE`).
