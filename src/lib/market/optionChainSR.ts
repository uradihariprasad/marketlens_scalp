/**
 * Option-chain-only dynamic S/R intelligence.
 *
 * Uses only OI concentration, 2m/5m/15m OI deltas, option premium deltas,
 * strike-writing migration and persistence. It deliberately does not consume
 * candles, VWAP, volume, depth, CVD or chart structure.
 *
 * Scores are positioning-strength scores, NOT probabilities and NOT proof
 * that price will reject a strike.
 */
import type { OiIntelligence, OiWindow, PremiumDelta } from "./oiIntelligence";
import { round4 } from "./types";

export type OptionChainSrSide = "SUPPORT" | "RESISTANCE";
export type OptionChainSrTrend = "STRENGTHENING" | "WEAKENING" | "STABLE" | "INSUFFICIENT_DATA";

export interface OptionChainSrLevel {
  id: string;
  side: OptionChainSrSide;
  strike: number;
  score: number;
  trend: OptionChainSrTrend;
  writerSignal: "LIKELY_WRITING" | "LIKELY_UNWINDING" | "POSSIBLE_BUYING" | "NO_CLEAR_SIGNAL";
  confidence: "HIGH" | "MEDIUM" | "LOW" | "INSUFFICIENT";
  components: {
    totalOi: number;
    rapid2m: number | null;
    oi5m: number | null;
    oi15m: number | null;
    premium: number | null;
    migration: number | null;
    persistence: number | null;
  };
  evidence: string[];
  updatedAt: number;
  sourceCapturedAt: number;
}

export interface OptionChainMigration {
  side: OptionChainSrSide;
  fromStrike: number | null;
  toStrike: number | null;
  direction: "UP" | "DOWN" | "NO_SHIFT" | "INSUFFICIENT_DATA";
  distance: number | null;
  note: string;
}

export interface OptionChainSR {
  instrumentKey: string;
  symbol: string;
  expiry: string;
  spot: number | null;
  immediateSupport: OptionChainSrLevel | null;
  primarySupport: OptionChainSrLevel | null;
  immediateResistance: OptionChainSrLevel | null;
  primaryResistance: OptionChainSrLevel | null;
  all: OptionChainSrLevel[];
  migration: { support: OptionChainMigration; resistance: OptionChainMigration };
  rapidAlerts: string[];
  dataCoverage: number;
  dataStatus: "LIVE" | "STALE" | "UNAVAILABLE";
  sourceAgeMs: number | null;
  sourceCapturedAt: number;
  computedAt: number;
  notes: string[];
}

function windowValue(w: OiWindow, strike: number, side: "CE" | "PE"): number | null {
  if (w.status !== "OK") return null;
  const row = w.rows.find((r) => r.strike === strike);
  return side === "CE" ? row?.ceChange ?? null : row?.peChange ?? null;
}

function premiumValue(p: PremiumDelta | undefined, side: "CE" | "PE", tf: "2m" | "5m" | "15m"): number | null {
  if (!p) return null;
  if (side === "CE") return tf === "2m" ? p.ce2m : tf === "5m" ? p.ce5m : p.ce15m;
  return tf === "2m" ? p.pe2m : tf === "5m" ? p.pe5m : p.pe15m;
}

function inferWriter(oi: number | null, premium: number | null): "WRITE" | "UNWIND" | "BUY" | "NONE" {
  if (oi === null || premium === null) return "NONE";
  if (oi > 0 && premium < 0) return "WRITE";
  if (oi < 0 && premium > 0) return "UNWIND";
  if (oi > 0 && premium > 0) return "BUY";
  return "NONE";
}

function weightedCentroid(
  oi: OiWindow,
  premium: PremiumDelta[],
  side: "CE" | "PE",
  strikes: number[],
  tf: "2m" | "5m" | "15m"
): number | null {
  let total = 0;
  let weighted = 0;
  for (const strike of strikes) {
    const change = windowValue(oi, strike, side);
    const prem = premiumValue(premium.find((p) => p.strike === strike), side, tf);
    if (change === null || prem === null || change <= 0 || prem >= 0) continue;
    const weight = change * Math.abs(prem);
    if (!Number.isFinite(weight) || weight <= 0) continue;
    total += weight;
    weighted += strike * weight;
  }
  return total > 0 ? weighted / total : null;
}

function migrationFor(
  side: OptionChainSrSide,
  oi: OiIntelligence,
  optionSide: "CE" | "PE",
  eligible: number[]
): OptionChainMigration {
  const from = weightedCentroid(oi.windows.w15, oi.premiumChanges, optionSide, eligible, "15m");
  const to = weightedCentroid(oi.windows.w2, oi.premiumChanges, optionSide, eligible, "2m");
  if (from === null || to === null) {
    return { side, fromStrike: from, toStrike: to, direction: "INSUFFICIENT_DATA", distance: null, note: "Insufficient matched OI + premium history to calculate writing migration" };
  }
  const interval = oi.strikeInterval ?? 1;
  const delta = to - from;
  const direction = Math.abs(delta) < interval * 0.35 ? "NO_SHIFT" : delta > 0 ? "UP" : "DOWN";
  return {
    side, fromStrike: round4(from), toStrike: round4(to), direction, distance: round4(delta),
    note: direction === "NO_SHIFT" ? "Writing concentration has not materially migrated"
      : `Recent likely writing concentration shifted ${direction.toLowerCase()} by ${Math.abs(delta).toFixed(1)} points`,
  };
}

export function buildOptionChainSR(oi: OiIntelligence, previous: OptionChainSR | null = null, now = Date.now()): OptionChainSR {
  const spot = oi.spot;
  const emptyMigration = (side: OptionChainSrSide): OptionChainMigration => ({
    side, fromStrike: null, toStrike: null, direction: "INSUFFICIENT_DATA", distance: null,
    note: "No valid spot or option-chain history",
  });
  if (spot === null || !Number.isFinite(spot)) {
    return {
      instrumentKey: oi.underlyingKey, symbol: oi.symbol, expiry: oi.expiry, spot: null,
      immediateSupport: null, primarySupport: null, immediateResistance: null, primaryResistance: null,
      all: [], migration: { support: emptyMigration("SUPPORT"), resistance: emptyMigration("RESISTANCE") },
      rapidAlerts: [], dataCoverage: 0, dataStatus: oi.dataQuality.status, sourceAgeMs: oi.dataQuality.ageMs,
      sourceCapturedAt: oi.capturedAt, computedAt: now,
      notes: ["No valid spot reference — option-chain strikes cannot be classified above/below ATM."],
    };
  }

  const supportStrikes = oi.totalOi.filter((r) => r.strike < spot).map((r) => r.strike);
  const resistanceStrikes = oi.totalOi.filter((r) => r.strike > spot).map((r) => r.strike);
  const supportMigration = migrationFor("SUPPORT", oi, "PE", supportStrikes);
  const resistanceMigration = migrationFor("RESISTANCE", oi, "CE", resistanceStrikes);
  const maxPe = Math.max(1, ...oi.totalOi.map((r) => r.peOi ?? 0));
  const maxCe = Math.max(1, ...oi.totalOi.map((r) => r.ceOi ?? 0));
  const premiumByStrike = new Map<number, PremiumDelta>(oi.premiumChanges.map((p) => [p.strike, p] as const));
  const oldById = new Map<string, OptionChainSrLevel>((previous?.all ?? []).map((l) => [l.id, l] as const));
  const all: OptionChainSrLevel[] = [];
  const rapidAlerts: string[] = [];
  const sourceAt = oi.capturedAt;

  for (const row of oi.totalOi) {
    const side: OptionChainSrSide | null = row.strike < spot ? "SUPPORT" : row.strike > spot ? "RESISTANCE" : null;
    if (!side) continue;
    const optSide = side === "SUPPORT" ? "PE" : "CE";
    const totalOi = optSide === "PE" ? row.peOi ?? 0 : row.ceOi ?? 0;
    const peak = optSide === "PE" ? maxPe : maxCe;
    const concentration = totalOi / peak;
    if (concentration < 0.18) continue;

    const c2 = windowValue(oi.windows.w2, row.strike, optSide);
    const c5 = windowValue(oi.windows.w5, row.strike, optSide);
    const c15 = windowValue(oi.windows.w15, row.strike, optSide);
    const p = premiumByStrike.get(row.strike);
    const p2 = premiumValue(p, optSide, "2m");
    const p5 = premiumValue(p, optSide, "5m");
    const p15 = premiumValue(p, optSide, "15m");
    const s2 = inferWriter(c2, p2);
    const s5 = inferWriter(c5, p5);
    const s15 = inferWriter(c15, p15);

    // Scalping-first weighting: 2m + 5m account for 50/100 points.
    // 15m is deliberately contextual (5 points), not allowed to overpower
    // a fresh short-term positioning change. Missing inputs are excluded from
    // the denominator rather than silently treated as bearish/zero evidence.
    const totalOiPoints = 10 * concentration;
    const scoreSignal = (signal: ReturnType<typeof inferWriter>, max: number): number | null => {
      if (signal === "NONE") return null;
      if (signal === "WRITE") return max;
      // Unwinding and option buying both weaken the writer-defence thesis.
      return 0;
    };
    const rapid2m = c2 === null || p2 === null ? null : scoreSignal(s2, 25);
    const oi5m = c5 === null || p5 === null ? null : scoreSignal(s5, 25);
    const oi15m = c15 === null || p15 === null ? null : scoreSignal(s15, 5);

    // Premium confirmation is also short-term weighted: 2m=9, 5m=8, 15m=3.
    const premiumParts = [
      { signal: s2, max: 9, valid: c2 !== null && p2 !== null },
      { signal: s5, max: 8, valid: c5 !== null && p5 !== null },
      { signal: s15, max: 3, valid: c15 !== null && p15 !== null },
    ].filter((x) => x.valid);
    const premium = premiumParts.length === 0 ? null : round4(premiumParts.reduce((sum, x) =>
      sum + (x.signal === "WRITE" ? x.max : x.signal === "NONE" ? x.max * 0.5 : 0), 0));

    const premiumStates = [s2, s5, s15].filter((x) => x !== "NONE");
    const writeCount = premiumStates.filter((x) => x === "WRITE").length;
    const unwindCount = premiumStates.filter((x) => x === "UNWIND").length;
    const buyCount = premiumStates.filter((x) => x === "BUY").length;
    const migration = (side === "SUPPORT" ? supportMigration : resistanceMigration);
    const migrationTarget = migration.toStrike;
    const interval = oi.strikeInterval ?? 1;
    const migrationPoints = migrationTarget === null ? null
      : Math.max(0, 5 * (1 - Math.min(1, Math.abs(row.strike - migrationTarget) / (interval * 3))));
    // Persistence emphasizes the fast windows. 15m agreement adds only a small
    // stabilizer; it cannot veto a strong 2m/5m reversal by itself.
    const fastWrites = Number(s2 === "WRITE") + Number(s5 === "WRITE");
    const fastOpposition = Number(s2 === "UNWIND" || s2 === "BUY") + Number(s5 === "UNWIND" || s5 === "BUY");
    const persistence = premiumStates.length === 0 ? null
      : Math.max(0, Math.min(10, fastWrites * 4 + (s15 === "WRITE" ? 1 : 0) - fastOpposition * 2));

    const components: Array<{ value: number | null; max: number }> = [
      { value: totalOiPoints, max: 10 }, { value: rapid2m, max: 25 },
      { value: oi5m, max: 25 }, { value: oi15m, max: 5 },
      { value: premium, max: 20 }, { value: migrationPoints, max: 5 },
      { value: persistence, max: 10 },
    ];
    const availableMax = components.reduce((sum, c) => sum + (c.value === null ? 0 : c.max), 0);
    const raw = components.reduce((sum, c) => sum + (c.value ?? 0), 0);
    const score = availableMax > 0 ? round4(Math.max(0, Math.min(100, raw / availableMax * 100))) : 0;
    const old = oldById.get(`${oi.underlyingKey}|${oi.expiry}|${side}|${row.strike}`);

    // Direction is decided primarily by 2m/5m positioning. The 15m signal is
    // context only. This is intentionally suitable for 5–20 minute scalping.
    const fastSignal = (signal: ReturnType<typeof inferWriter>): number =>
      signal === "WRITE" ? 1 : signal === "UNWIND" || signal === "BUY" ? -1 : 0;
    const fastBias = fastSignal(s2) * 0.55 + fastSignal(s5) * 0.45;
    const broadBias = fastSignal(s15);
    let trend: OptionChainSrTrend = availableMax < 35 || oi.dataQuality.status !== "LIVE"
      ? "INSUFFICIENT_DATA"
      : fastBias >= 0.4 ? "STRENGTHENING"
      : fastBias <= -0.4 ? "WEAKENING" : "STABLE";
    if (old) {
      if (oi.dataQuality.status !== "LIVE") {
        trend = "INSUFFICIENT_DATA";
      } else if (sourceAt > old.sourceCapturedAt) {
        const diff = score - old.score;
        // A meaningful score move can confirm the fast directional signal;
        // broad 15m disagreement is surfaced in evidence, not allowed to dominate.
        if (Math.abs(fastBias) < 0.35) trend = diff >= 2.5 ? "STRENGTHENING" : diff <= -2.5 ? "WEAKENING" : "STABLE";
      } else {
        trend = old.trend;
      }
    }
    const signalCount = writeCount + unwindCount + buyCount;
    const writerSignal = writeCount >= 2 && writeCount > unwindCount ? "LIKELY_WRITING"
      : unwindCount >= 2 && unwindCount > writeCount ? "LIKELY_UNWINDING"
      : buyCount >= 2 && buyCount > Math.max(writeCount, unwindCount) ? "POSSIBLE_BUYING"
      : signalCount === 1 && writeCount === 1 ? "LIKELY_WRITING"
      : signalCount === 1 && unwindCount === 1 ? "LIKELY_UNWINDING"
      : signalCount === 1 && buyCount === 1 ? "POSSIBLE_BUYING" : "NO_CLEAR_SIGNAL";
    const available = [rapid2m, oi5m, oi15m, premium, migrationPoints, persistence].filter((v) => v !== null).length;
    const rawConfidence = available >= 5 && (writeCount >= 2 || unwindCount >= 2) ? "HIGH"
      : available >= 3 ? "MEDIUM" : available > 0 ? "LOW" : "INSUFFICIENT";
    const confidence = oi.dataQuality.status === "LIVE" ? rawConfidence
      : oi.dataQuality.status === "STALE" && rawConfidence !== "INSUFFICIENT" ? "LOW" : "INSUFFICIENT";
    const evidence = [
      `${optSide} total OI ${Math.round(concentration * 100)}% of side peak`,
      `2m OI ${c2 === null ? "collecting" : `${c2 > 0 ? "+" : ""}${Math.round(c2)}`} · premium ${p2 === null ? "unavailable" : `${p2 > 0 ? "+" : ""}${p2.toFixed(2)}`}`,
      `5m OI ${c5 === null ? "collecting" : `${c5 > 0 ? "+" : ""}${Math.round(c5)}`} · premium ${p5 === null ? "unavailable" : `${p5 > 0 ? "+" : ""}${p5.toFixed(2)}`}`,
      `15m OI ${c15 === null ? "collecting" : `${c15 > 0 ? "+" : ""}${Math.round(c15)}`} · premium ${p15 === null ? "unavailable" : `${p15 > 0 ? "+" : ""}${p15.toFixed(2)}`}`,
      migration.note,
      `Scalping bias: 2m weight 55%, 5m weight 45%; 15m is context only${Math.abs(fastBias) >= 0.55 && broadBias !== 0 && Math.sign(fastBias) !== broadBias ? " — 15m context conflicts with fast positioning" : ""}`,
    ];
    const level: OptionChainSrLevel = {
      id: `${oi.underlyingKey}|${oi.expiry}|${side}|${row.strike}`,
      side, strike: row.strike, score,
      trend, writerSignal, confidence,
      components: {
        totalOi: round4(totalOiPoints), rapid2m, oi5m, oi15m, premium,
        migration: migrationPoints, persistence,
      },
      evidence, updatedAt: now, sourceCapturedAt: sourceAt,
    };
    all.push(level);

    // Rapid warning only when the 2m OI move is material relative to current OI
    // AND the premium supports writing/unwinding interpretation.
    const baselineOi = totalOi > 0 && c2 !== null ? Math.max(1, totalOi - c2) : 1;
    const changePct = c2 !== null ? Math.abs(c2 / baselineOi) * 100 : 0;
    const rapidRateVs5 = c2 !== null && c5 !== null && Math.abs(c5) > 0
      ? (Math.abs(c2) / 2) / (Math.abs(c5) / 5) : 0;
    const rapidRateVs15 = c2 !== null && c15 !== null && Math.abs(c15) > 0
      ? (Math.abs(c2) / 2) / (Math.abs(c15) / 15) : 0;
    if ((changePct >= 0.5 || rapidRateVs5 >= 1.6 || rapidRateVs15 >= 2) && (s2 === "WRITE" || s2 === "UNWIND" || s2 === "BUY")) {
      rapidAlerts.push(`${side} ${row.strike}: rapid ${s2.toLowerCase()} signal in 2m (${c2! > 0 ? "+" : ""}${Math.round(c2!)} OI, ${p2! > 0 ? "+" : ""}${p2!.toFixed(2)} premium)`);
    }
    if ((s2 === "UNWIND" || s2 === "BUY") && s5 === "WRITE" && changePct >= 0.25) {
      rapidAlerts.push(`${side} ${row.strike}: 2m positioning is reversing against the 5m writer trend — scalping reversal watch`);
    }
  }

  const supports = all.filter((l) => l.side === "SUPPORT").sort((a, b) => b.strike - a.strike);
  const resistances = all.filter((l) => l.side === "RESISTANCE").sort((a, b) => a.strike - b.strike);
  const strongest = (levels: OptionChainSrLevel[]) => [...levels].sort((a, b) => b.score - a.score || Math.abs(a.strike - spot) - Math.abs(b.strike - spot))[0] ?? null;
  const primarySupport = strongest(supports);
  const primaryResistance = strongest(resistances);
  const dataCoverage = all.length ? round4(all.filter((l) => l.confidence !== "INSUFFICIENT").length / all.length * 100) : 0;

  return {
    instrumentKey: oi.underlyingKey, symbol: oi.symbol, expiry: oi.expiry, spot,
    immediateSupport: supports[0] ?? null, primarySupport,
    immediateResistance: resistances[0] ?? null, primaryResistance,
    all: all.sort((a, b) => a.strike - b.strike),
    migration: { support: supportMigration, resistance: resistanceMigration },
    rapidAlerts, dataCoverage, dataStatus: oi.dataQuality.status, sourceAgeMs: oi.dataQuality.ageMs,
    sourceCapturedAt: sourceAt, computedAt: now,
    notes: [
      "This panel uses option-chain data only: OI, rolling OI changes, option premiums and strike migration.",
      "Scalping-first weighting: 2m OI 25 points + 5m OI 25 points; 2m/5m premium confirmation 17 points; 15m OI/premium only 8 points combined. Total OI, migration and persistence make up the balance.",
      "The score is normalized over components actually available; missing windows are not treated as zero. Confidence separately reports how much evidence is available.",
      "2m/5m positioning determines the primary strengthening/weakening direction; 15m is context and cannot override a fresh short-term shift.",
      "Scores measure option-chain positioning strength, not the probability of price rejection.",
      "Likely writing/unwinding labels are inferred from OI and premium changes and cannot identify actual trader positions.",
      "Status is recalculated every 15 seconds from the latest cached chain snapshot; new OI information arrives only when the provider chain refreshes.",
      `Provider data quality: ${oi.dataQuality.status.toLowerCase()}${oi.dataQuality.ageMs === null ? "" : ` · ${Math.round(oi.dataQuality.ageMs / 1000)}s old`}.`,
    ],
  };
}
