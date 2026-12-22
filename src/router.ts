/**
 * Model router: resolves OpenCode model keys to ordered circuit targets.
 *
 * Ordering is validity-first: catalog-usable circuits are partitioned into
 * a healthy tier (not benched locally, not platform-flagged) and a degraded
 * tier kept as failover candidates, and each tier is sorted by the strategy.
 * `optimal` — the Auto Route default — sorts by expected cost for the
 * user's actual token usage profile (see `expectedCost`), so a cheap-input
 * circuit wins for input-heavy users and a cheap-output one for
 * output-heavy users.
 *
 * Benching is backed by the metrics ledger (durable across restarts) plus an
 * in-process consecutive-failure counter for immediate reaction. Misses are
 * recorded through the `onMiss` hook so the ledger stays the single source
 * of truth.
 *
 * @module
 */

import type {
  Catalog,
  CatalogCircuit,
  CatalogFamily,
  ProxyRoutePlan,
  ProxyRouteTarget,
  ProxyRouter,
  RoutingStrategy,
} from "./types.js";
import type { UsageProfile } from "./metrics.js";

/** Optional wiring for the metrics-backed router behaviors. */
export interface RouterDeps {
  /** Usage profile for pricing; `null`/absent = no history yet. */
  profile?: UsageProfile | null;
  /** Ledger-derived bench check (adds cross-restart durability). */
  isBenched?: (circuitUid: string) => boolean;
  /** Records a miss to the metrics ledger. */
  onMiss?: (circuitUid: string, reason: string) => void;
  /**
   * Soft preference (default `true`): rank zero-data-retention circuits
   * above retaining ones within each validity tier. Retaining circuits
   * stay as failover — distinct from the hard `zdr_only` filter.
   */
  preferZdr?: boolean;
  /**
   * Soft preference (default `"any"`): rank circuits hosted in this
   * country (ISO alpha-2) above the rest. Declared (`provider.regions`)
   * matches outrank public-IP GeoIP matches; non-matches stay as
   * failover.
   */
  preferredCountry?: string;
}

/** Hint describing the request being routed. */
export interface RouteHint {
  /** Approximate input tokens of the request body (bytes/4). */
  approxInputTokens: number;
}

interface BreakerState {
  failures: number;
  openUntil: number;
}

const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

/** Fallback average input size (tokens) when no profile and no hint exist. */
const DEFAULT_AVG_INPUT = 20_000;

/** Fallback output/input ratio when no profile exists. */
const DEFAULT_OUTPUT_RATIO = 0.25;

/** Error rate at or above which a circuit is treated as platform-unhealthy. */
const PLATFORM_ERROR_RATE_MAX = 0.5;

/** Routes family/circuit model keys to circuit adaptor targets. */
export class CatalogRouter implements ProxyRouter {
  private readonly catalog: Catalog;
  private readonly strategyOverride?: RoutingStrategy;
  private readonly zdrOnly: boolean;
  private readonly deps: RouterDeps;
  private readonly breakers = new Map<string, BreakerState>();
  private readonly roundRobin = new Map<string, number>();

  constructor(
    catalog: Catalog,
    strategyOverride?: RoutingStrategy,
    zdrOnly?: boolean,
    deps?: RouterDeps,
  ) {
    this.catalog = catalog;
    this.strategyOverride = strategyOverride;
    this.zdrOnly = zdrOnly ?? false;
    this.deps = deps ?? {};
  }

  async resolve(
    model: string,
    hint?: RouteHint,
  ): Promise<ProxyRoutePlan | null> {
    const key = model.replace(/^modelworks\//, "");

    const family = this.catalog.families.find((f) => f.id === key);
    if (family) {
      const strategy = this.strategyOverride ?? family.strategy ?? "optimal";
      const targets = this.orderFamily(family, strategy, hint).map(toTarget);
      return { model: key, targets };
    }

    for (const fam of this.catalog.families) {
      const circuit = fam.circuits.find((c) => c.model_id === key);
      if (circuit) {
        const usable =
          circuit.available &&
          circuit.enabled &&
          circuit.adaptor_uid &&
          (!this.zdrOnly || circuit.zero_data_retention);
        return {
          model: key,
          targets: usable ? [toTarget(circuit)] : [],
        };
      }
    }

    return null;
  }

  report(circuitUid: string, ok: boolean, reason?: string): void {
    if (ok) {
      this.breakers.delete(circuitUid);
      return;
    }
    this.deps.onMiss?.(circuitUid, reason ?? "unknown");

    const state = this.breakers.get(circuitUid) ?? { failures: 0, openUntil: 0 };
    state.failures += 1;
    if (state.failures >= BREAKER_THRESHOLD) {
      state.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
    }
    this.breakers.set(circuitUid, state);
  }

  private isBenched(circuitUid: string): boolean {
    // In-process breaker reacts immediately; the ledger-derived check adds
    // durability across restarts. Either one benches.
    if (this.deps.isBenched?.(circuitUid)) return true;
    const state = this.breakers.get(circuitUid);
    if (!state) return false;
    if (state.openUntil > Date.now()) return true;
    if (state.openUntil !== 0) {
      // Cooldown elapsed: give it another chance.
      this.breakers.delete(circuitUid);
    }
    return false;
  }

  private orderFamily(
    family: CatalogFamily,
    strategy: RoutingStrategy,
    hint?: RouteHint,
  ): CatalogCircuit[] {
    const usable = family.circuits.filter(
      (c) =>
        c.available &&
        c.enabled &&
        c.adaptor_uid !== null &&
        (!this.zdrOnly || c.zero_data_retention),
    );
    if (usable.length === 0) return [];

    // Validity-first tiers: healthy candidates, then everything usable as
    // the failover tail. Nothing is ever hard-removed. Within each tier,
    // preference groups (country, then ZDR) rank before the strategy sort.
    const healthy = usable.filter(
      (c) => !this.isBenched(c.circuit_uid) && platformHealthy(c),
    );
    const degraded = usable.filter((c) => !healthy.includes(c));

    return [
      ...this.orderPartition(healthy, family, strategy, hint),
      ...this.orderPartition(degraded, family, strategy, hint),
    ];
  }

  /**
   * Rank one validity tier by preference groups, then strategy within each
   * group: (declared-country match) < (GeoIP-detected match) < (no match),
   * and ZDR < retaining when `preferZdr` — an explicit country outranks the
   * ZDR preference. All deterministic, so consecutive requests stay pinned
   * to the same circuit (cache-preserving).
   */
  private orderPartition(
    candidates: CatalogCircuit[],
    family: CatalogFamily,
    strategy: RoutingStrategy,
    hint?: RouteHint,
  ): CatalogCircuit[] {
    if (candidates.length === 0) return [];
    const groups = this.preferenceGroups(candidates);
    return groups.flatMap((group) =>
      this.sortByStrategy(group, family, strategy, hint),
    );
  }

  /** Split candidates into ranked preference groups (best group first). */
  private preferenceGroups(candidates: CatalogCircuit[]): CatalogCircuit[][] {
    const preferZdr = this.deps.preferZdr ?? true;
    const country =
      this.deps.preferredCountry?.trim().toUpperCase() || "ANY";
    const keyOf = (c: CatalogCircuit): [number, number] => [
      countryTierOf(c, country),
      preferZdr && !c.zero_data_retention ? 1 : 0,
    ];
    const sorted = [...candidates].sort((a, b) => {
      const ka = keyOf(a);
      const kb = keyOf(b);
      return ka[0] - kb[0] || ka[1] - kb[1];
    });
    const groups: CatalogCircuit[][] = [];
    for (const circuit of sorted) {
      const key = keyOf(circuit);
      const last = groups[groups.length - 1];
      const lastKey = last ? keyOf(last[0]) : null;
      if (lastKey && lastKey[0] === key[0] && lastKey[1] === key[1]) {
        last.push(circuit);
      } else {
        groups.push([circuit]);
      }
    }
    return groups;
  }

  private sortByStrategy(
    candidates: CatalogCircuit[],
    family: CatalogFamily,
    strategy: RoutingStrategy,
    hint?: RouteHint,
  ): CatalogCircuit[] {
    if (candidates.length === 0) return [];
    switch (strategy) {
      case "cheapest":
      case "optimal":
        return [...candidates].sort((a, b) =>
          byExpectedCost(a, this.deps.profile, hint) -
          byExpectedCost(b, this.deps.profile, hint),
        );
      case "fastest":
        return [...candidates].sort(byLatency);
      case "reliable":
        return [...candidates].sort(byReliability);
      case "weighted":
        return weightedShuffle(candidates);
      case "random":
        return shuffle(candidates);
      case "round-robin":
        return this.rotate(family.id, candidates);
      case "balanced":
      default:
        return [...candidates].sort(
          (a, b) =>
            balancedScore(a, candidates, this.deps.profile, hint) -
            balancedScore(b, candidates, this.deps.profile, hint),
        );
    }
  }

  private rotate(
    familyId: string,
    candidates: CatalogCircuit[],
  ): CatalogCircuit[] {
    const current = this.roundRobin.get(familyId) ?? 0;
    const start = current % candidates.length;
    this.roundRobin.set(familyId, current + 1);
    return [...candidates.slice(start), ...candidates.slice(0, start)];
  }
}

function toTarget(c: CatalogCircuit): ProxyRouteTarget {
  return {
    circuit_uid: c.circuit_uid,
    version_uid: c.version_uid,
    adaptor_uid: c.adaptor_uid!,
    model_id: c.model_id,
    version_state: c.version_state,
  };
}

/**
 * Expected cost of serving a request on this circuit, priced against the
 * user's usage profile: `in_price × est. input + out_price × est. output`.
 * Input is the request's own size when known, else the profile average;
 * output is the profile's historical average, else a ratio of the input.
 * Unpriced circuits sort last but remain failover candidates.
 *
 * Exported for the offline advisor's judge selection (same ranking the
 * router uses).
 */
export function expectedCost(
  circuit: CatalogCircuit,
  profile: UsageProfile | null | undefined,
  approxInputTokens?: number,
): number {
  if (!circuit.pricing) return Number.POSITIVE_INFINITY;
  const inputTokens =
    approxInputTokens ?? profile?.avgInputTokens ?? DEFAULT_AVG_INPUT;
  const outputTokens =
    profile?.avgOutputTokens ?? Math.round(inputTokens * DEFAULT_OUTPUT_RATIO);
  return (
    circuit.pricing.input_per_token * inputTokens +
    circuit.pricing.output_per_token * outputTokens
  );
}

function byExpectedCost(
  circuit: CatalogCircuit,
  profile: UsageProfile | null | undefined,
  hint?: RouteHint,
): number {
  return expectedCost(circuit, profile, hint?.approxInputTokens);
}

/** Country preference tier: 0 = declared match, 1 = GeoIP-detected match, 2 = none. */
function countryTierOf(circuit: CatalogCircuit, preferred: string): number {
  if (!preferred || preferred === "ANY") return 0;
  if (circuit.declared_countries.includes(preferred)) return 0;
  if (circuit.detected_countries.includes(preferred)) return 1;
  return 2;
}

/** Platform health from catalog stats: red or a high error rate degrades.
 * Exported for the offline advisor's judge selection. */
export function platformHealthy(circuit: CatalogCircuit): boolean {
  const stats = circuit.stats;
  if (!stats) return true;
  if (stats.availability_status === "red") return false;
  if (stats.error_rate !== null && stats.error_rate >= PLATFORM_ERROR_RATE_MAX) {
    return false;
  }
  return true;
}

function latencyOf(c: CatalogCircuit): number {
  return c.stats?.avg_response_time_ms ?? Number.POSITIVE_INFINITY;
}

function byLatency(a: CatalogCircuit, b: CatalogCircuit): number {
  const diff = latencyOf(a) - latencyOf(b);
  if (diff !== 0) return diff;
  return (b.stats?.avg_tokens_per_sec ?? 0) - (a.stats?.avg_tokens_per_sec ?? 0);
}

function byReliability(a: CatalogCircuit, b: CatalogCircuit): number {
  const aGreen = a.stats?.availability_status === "green" ? 0 : 1;
  const bGreen = b.stats?.availability_status === "green" ? 0 : 1;
  if (aGreen !== bGreen) return aGreen - bGreen;
  const aErr = a.stats?.error_rate ?? 1;
  const bErr = b.stats?.error_rate ?? 1;
  if (aErr !== bErr) return aErr - bErr;
  // Tiebreak on price.
  return (
    (a.pricing?.input_per_token ?? Infinity) +
    (a.pricing?.output_per_token ?? Infinity) -
    ((b.pricing?.input_per_token ?? Infinity) +
      (b.pricing?.output_per_token ?? Infinity))
  );
}

function normalize(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 1;
  if (max <= min) return 0;
  return (value - min) / (max - min);
}

/** Lower is better. Weighted blend of price, latency, and reliability. */
function balancedScore(
  circuit: CatalogCircuit,
  candidates: CatalogCircuit[],
  profile: UsageProfile | null | undefined,
  hint?: RouteHint,
): number {
  const prices = candidates
    .map((c) => expectedCost(c, profile, hint?.approxInputTokens))
    .filter(Number.isFinite);
  const latencies = candidates.map(latencyOf).filter(Number.isFinite);
  const errors = candidates.map((c) => c.stats?.error_rate ?? 1);

  const price = normalize(
    expectedCost(circuit, profile, hint?.approxInputTokens),
    Math.min(...prices, 0),
    Math.max(...prices, 0),
  );
  const latency = normalize(
    latencyOf(circuit),
    Math.min(...latencies, 0),
    Math.max(...latencies, 0),
  );
  const reliability = normalize(
    circuit.stats?.error_rate ?? 1,
    Math.min(...errors, 0),
    Math.max(...errors, 0),
  );

  return price * 0.4 + latency * 0.4 + reliability * 0.2;
}

function shuffle<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function weightedShuffle(items: CatalogCircuit[]): CatalogCircuit[] {
  const remaining = [...items];
  const result: CatalogCircuit[] = [];
  while (remaining.length > 0) {
    const total = remaining.reduce((sum, c) => sum + Math.max(0, c.weight), 0);
    if (total <= 0) {
      result.push(...shuffle(remaining));
      break;
    }
    let pick = Math.random() * total;
    let index = 0;
    for (; index < remaining.length; index++) {
      pick -= Math.max(0, remaining[index].weight);
      if (pick <= 0) break;
    }
    result.push(...remaining.splice(Math.min(index, remaining.length - 1), 1));
  }
  return result;
}
