# Option-Chain-Only Dynamic Support & Resistance

## Scope

`src/lib/market/optionChainSR.ts` is a separate option-chain-only S/R intelligence layer. It does not use chart candles, VWAP, volume profile, market depth, CVD, or structural pivots. Existing chart-structure zones remain available separately in the chart/confluence panel; they are not inputs to this option-chain score.

## Inputs

For each underlying + expiry + strike, the engine retains timestamped CE/PE OI and LTP snapshots. It calculates independent rolling 2m, 5m, and 15m windows from real observations, plus session OI context. Premium deltas are calculated against the same time baselines as their corresponding OI windows.

The 2m baseline has a tighter ±45-second match tolerance. 5m/15m use ±150 seconds. A baseline outside tolerance is unavailable; the engine does not substitute a stale observation.

## Score (0–100)

| Component | Max |
|---|---:|
| Total OI concentration | 10 |
| 2m rapid OI signal | 25 |
| 5m OI signal | 25 |
| 15m OI context | 5 |
| Premium confirmation (2m=9, 5m=8, 15m=3) | 20 |
| Strike migration proximity | 5 |
| Positioning persistence | 10 |
| **Total** | **100** |

A likely writing pattern is positive OI change with falling option premium. Negative OI with rising premium is treated as possible unwinding. Positive OI and rising premium is treated as possible buying, not as automatic support/resistance. These remain probabilistic interpretations.

Support candidates are PE OI concentrations below spot; resistance candidates are CE OI concentrations above spot. Immediate levels are nearest qualifying strikes. Primary levels are the highest-scoring candidates on each side.

## Status and refresh

The S/R panel polls `/api/sr` every 15 seconds. This route reads the server's cached option-chain observations and does not call Upstox. The underlying option chain continues to refresh through the existing coordinated chain scheduler (nominally 30 seconds, subject to scheduler configuration and rate limiting).

A status trend is recalculated only when a newer provider snapshot arrives. If a 15-second UI refresh sees the same source snapshot, it preserves the last trend rather than resetting it to STABLE. Trend classification prioritizes 2m (55%) and 5m (45%) writing/unwinding evidence. 15m is context only and cannot override a fresh 2m/5m shift. If required history is missing, the level is labelled INSUFFICIENT_DATA.

## Important limitations

- A 15-second display refresh does not mean new exchange data arrives every 15 seconds.
- OI and premium do not reveal the identity or intent of individual traders.
- OI-only levels are positioning candidates, not confirmed price rejection levels.
- Scores are strength/confluence measures, not calibrated probabilities.
- The in-memory OI history must warm up after a process restart. Until real baselines exist, the corresponding windows remain COLLECTING.
- Rapid 2m alerts use a material OI-change threshold or acceleration versus the 5m/15m per-minute rate, together with an interpretable premium signal; a single OI jump alone is not treated as a confirmed writer action. A 2m unwind/buying signal opposing 5m writing also creates a scalping reversal watch.


## Scalping-first update

2m and 5m OI windows receive 25 points each; 2m/5m premium confirmation is prioritized. 15m OI and premium are context only and cannot overpower a fresh 2m/5m change. The 2m window is compared with the 5m per-minute rate for rapid-change alerts. UI S/R status refresh remains 15 seconds from cached provider snapshots; it does not imply a fresh exchange snapshot every 15 seconds.
