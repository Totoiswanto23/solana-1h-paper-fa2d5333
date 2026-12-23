# Solana 1H Bar Paper Sprint (Dec 23)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Totoiswanto23/solana-1h-paper-fa2d5333/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Totoiswanto23/solana-1h-paper-fa2d5333/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

Deterministic long-only paper-trading bot for make.fun's `solana-bars-1h` template (`bars-forward-72h`, ranked by `net_pnl`, at least 8 trades, max drawdown guardrail 25%). Breadth-gated, volatility-scaled 3h/6h/18h momentum with a stabilising-dip lane, cash on weak tape, -1.5% stop, +3% take-profit, trailing exit, and fallback probes guaranteeing the trade-count guardrail. No clock, randomness or network.

## Run

```sh
node main.ts  # speaks the bars-replay protocol on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
