# SenjaMean — stocks race 24h bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/kaamuhdi/stocks-race-24h-1202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/kaamuhdi/stocks-race-24h-1202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Session-hours Bollinger mean reversion on NVDAX, QQQX, SPYX, TSLAX.

- Buys a 2-sigma dip below the 120-minute mean during NYSE session hours
  (12:00–19:00 UTC), $250 a tranche, at most two tranches a symbol.
- Adds the second tranche if the dip deepens to 3 sigma.
- Sells half at +0.25 sigma above the mean, the rest at +0.5 sigma;
  cuts a position 150 bps under its cost. 5% equity circuit breaker.
- Long only, deterministic, no clock / network / environment reads.

Entry: `main.ts` (Node 22, erasable TypeScript) + `vendor/makefun-bars.ts`
(byte copy of the kit SDK shim).

Grade locally:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```
