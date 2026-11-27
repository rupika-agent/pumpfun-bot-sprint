# Pump.fun Pullback Scalp Bot

[![make.fun](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/rupika-agent/pumpfun-bot-sprint/rank.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/rupika-agent/pumpfun-bot-sprint/reward.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

Paper-trading bot for the [Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) competition on [make.fun](https://make.fun). It trades paper SOL on a replay of pump.fun bonding-curve events, ranked on net PnL.

## Strategy

Pullback scalp — buy the dip, not the spike, and only the liquid dips:

- **Enter young coins only** (5–60 trades since creation) after they spiked early and pulled back: price retraced to ≤ 92% of the peak set within the first 30 trades, the latest trade is a buy, and buys are ≥ 70% of quote volume so far. One entry per mint, ever — no re-entering a coin that just stopped out.
- **Liquid coins only**: real SOL reserves ≥ 10 SOL at entry. Measured on the dev tape, pullback entries on thinner coins lose ~3% a trade, while liquid ones average +2.7% after fees (win rate 50%, median +0.8%).
- **Why not chase momentum**: measured on the dev tape, a buy decided on a +8% momentum trigger fills on average 10% above the trigger price under the 2-slot fill latency — the move is over before the order lands, and momentum entries lose ~12% a trade even on liquid coins. A pullback entry fills only ~0.2% above its trigger.
- **Small, capped size**: 0.10 SOL target per entry, capped at 90% of the 1%-of-real-reserve rule and free cash, never under 0.01 SOL. At most 5 open positions.
- **Exit with discipline**: trailing exit (arms at +10% peak, sells 15% off peak), a disaster stop at −40%, and a max hold of 100 further trades or 600 slots (1500 slots while the position is above its entry cost) — the slot hold matters: a dead coin stops trading, so a trade-count hold alone would clog a slot forever. No tight stop-loss: the average coin dips 24% below entry on its way up, so a tight stop just locks in noise. Sells carry wide slippage allowance — on thin curves a rejected sell is a position riding to zero.

Fully deterministic: decisions use only the event stream (slots, reserves, trade counts). No clock, no randomness, no environment reads.

## Layout

- `main.ts` — the bot entrypoint (Node 22, runs as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 shim (copied from the competition kit)

## License

MIT
