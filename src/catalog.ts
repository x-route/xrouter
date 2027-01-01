/**
 * Model catalog: resolves the bundled manifest against the ModelWorks API,
 * caches the result, and exposes pricing/latency helpers.
 *
 * @module
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  findPublicSseAdaptor,
  extractCountries,
  getCircuit,
  getPricing,
  getPrimaryVersion,
  getStats,
  getUsername,
  listAdaptors,
  HttpError,
} from "./api.js";
import { getConfigDir } from "./auth.js";
import { printErrorNotice } from "./ui/error.js";
import { loadManifest } from "./manifest.js";
import {
  fetchSnapshot,
  readSnapshotCache,
  snapshotToCatalog,
  writeSnapshotCache,
} from "./snapshot.js";
import type {
  ApiPricing,
  ApiStats,
} from "./api.js";
import type {
  Catalog,
  CatalogCircuit,
  CatalogFamily,
  CircuitPricingInfo,
  CircuitStatsInfo,
  Manifest,
  ModelMeta,
  XrouterConfig,
} from "./types.js";

/** Cache lifetime. Pricing/stats change slowly; 15 minutes keeps `models list` fresh. */
export const CATALOG_TTL_MS = 15 * 60 * 1000;

/** Path to the global catalog cache (`~/.config/xrouter/catalog-cache.json`). */
export function catalogCachePath(): string {
  return path.join(getConfigDir(), "catalog-cache.json");
}

/** Stable fingerprint of the manifest contents. */
export function manifestHash(manifest: Manifest): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(manifest))
    .digest("hex")
    .slice(0, 16);
}

function readCache(): Catalog | null {
  try {
    return JSON.parse(fs.readFileSync(catalogCachePath(), "utf8")) as Catalog;
  } catch {
    return null;
  }
}

function writeCache(catalog: Catalog): void {
  try {
    fs.mkdirSync(path.dirname(catalogCachePath()), { recursive: true });
    fs.writeFileSync(catalogCachePath(), JSON.stringify(catalog, null, 2), {
      mode: 0o600,
    });
  } catch {
    // Cache is an optimization; ignore write failures.
  }
}

export interface LoadCatalogOptions {
  apiBase: string;
  /** Required when the cache is missing or stale. */
  token?: string;
  manifest?: Manifest;
  /** Bypass the cache and re-resolve everything. */
  refresh?: boolean;
  /** Override the clock (tests). */
  now?: Date;
  /**
   * Sink for stale-cache warnings. Defaults to stderr. Called at most
   * once per load, and only when expired data is being served — a
   * silently stale catalog is how the 2026-12 frozen-catalog incident
   * stayed invisible for two weeks.
   */
  warn?: (message: string) => void;
}

/**
 * Snapshot rung of the load chain. Returns the merged Catalog on any
 * snapshot hit (fresh, refetched, or stale-but-recent), or null to fall
 * through to the legacy resolve. XROUTER_CATALOG_MODE=resolve skips it
 * entirely (the degraded path stays exercisable forever).
 */
async function trySnapshot(
  manifest: Manifest,
  apiBase: string,
  opts: LoadCatalogOptions,
  now: Date,
  warn: (message: string) => void,
): Promise<Catalog | null> {
  if (process.env.XROUTER_CATALOG_MODE === "resolve") {
    return null;
  }
  const cache = readSnapshotCache(now);

  if (cache.fresh && !opts.refresh) {
    return snapshotToCatalog(cache.fresh, manifest);
  }

  let fetchResult: import("./snapshot.js").SnapshotFetch;
  try {
    fetchResult = await fetchSnapshot(apiBase, cache.etag);
  } catch (err) {
    fetchResult = { kind: "failed", message: (err as Error).message };
  }

  if (fetchResult.kind === "fetched") {
    writeSnapshotCache(fetchResult.snapshot, fetchResult.etag, now);
    return snapshotToCatalog(fetchResult.snapshot, manifest);
  }
  if (fetchResult.kind === "not-modified") {
    // 304: extend the TTL of the snapshot we already hold. The stale read
    // guarantees a snapshot exists whenever we sent an etag.
    const held = cache.stale ?? cache.fresh;
    if (held) {
      writeSnapshotCache(held, cache.etag, now);
      return snapshotToCatalog(held, manifest);
    }
    return null;
  }
  // not-ready (publisher hasn't run) or failed (network/edge) -> the
  // resolve path is the catalog. A recent stale snapshot beats the
  // ~890-call fan-out, so serve it with an honest warning first.
  if (fetchResult.kind === "failed" && cache.stale) {
    warn(
      `[xrouter] warning: catalog snapshot fetch failed (${fetchResult.message}) — ` +
        `serving the snapshot from ${cache.stale.generated_at}.`,
    );
    return snapshotToCatalog(cache.stale, manifest);
  }
  return null;
}

/**
 * Load the model catalog, resolving the bundled manifest against the API.
 *
 * Load chain (spec api/spec/2026-12-31-xrouter-snapshot.md): fresh
 * snapshot -> stale snapshot (with warning) -> legacy per-circuit resolve
 * (forced with XROUTER_CATALOG_MODE=resolve) -> stale resolved cache ->
 * error. The snapshot is one conditional public GET that replaces the
 * ~890-call fan-out, so it is always preferred when available.
 *
 * Pass `refresh: true` to force a re-fetch/re-resolve.
 */
export async function loadCatalog(opts: LoadCatalogOptions): Promise<Catalog> {
  const manifest = opts.manifest ?? loadManifest();
  const hash = manifestHash(manifest);
  const now = opts.now ?? new Date();
  const apiBase = opts.apiBase.replace(/\/$/, "");
  const warn =
    opts.warn ?? ((message: string) => process.stderr.write(message + "\n"));

  // Rung 0 — the server-side snapshot (no token, no per-circuit calls).
  const snapshotResult = await trySnapshot(manifest, apiBase, opts, now, warn);
  if (snapshotResult) {
    return snapshotResult;
  }

  const cached = readCache();
  if (
    !opts.refresh &&
    cached &&
    cached.api_base === apiBase &&
    cached.manifest_hash === hash &&
    Date.parse(cached.expires_at) > now.getTime()
  ) {
    return cached;
  }

  if (!opts.token) {
    if (cached && cached.api_base === apiBase && cached.manifest_hash === hash) {
      warn(
        `[xrouter] warning: catalog cache is stale (from ${cached.generated_at}) ` +
          "and no auth token to refresh it — serving cached data. " +
          "Run `xrouter auth login` then `xrouter models list --refresh`.",
      );
      return cached;
    }
    throw new Error("Not logged in. Run `xrouter auth login` first.");
  }

  const diag = { rateLimited: false };
  const resolved = await resolveCatalog(
    apiBase,
    opts.token,
    manifest,
    hash,
    now,
    diag,
  );

  // If every circuit failed to resolve, prefer stale cache when available.
  const anyAvailable = resolved.families.some((f) =>
    f.circuits.some((c) => c.available),
  );
  if (!anyAvailable && diag.rateLimited) {
    // A throttle is "us, not them": name it, say how long it lasts, and
    // fall back to what we already have. Never rendered as a generic
    // connectivity problem — the hint differs (wait, don't debug).
    if (cached && cached.api_base === apiBase) {
      printErrorNotice({
        title: "Rate limited",
        status: 429,
        detail:
          "The platform is throttling requests from this connection, so the " +
          "model list could not be refreshed. Serving the cached catalog " +
          `from ${cached.generated_at} in the meantime — commands keep working.`,
        hints: [
          "Wait a few minutes, then run `xrouter models list --refresh`.",
          "Light CLI use makes no API calls; only refreshes hit the API.",
        ],
      });
      return cached;
    }
    printErrorNotice({
      title: "Rate limited",
      status: 429,
      detail:
        "The platform is throttling requests from this connection, so the " +
        "model list could not be fetched and there is no cached catalog to " +
        "serve. Nothing to route with yet — quit and retry shortly.",
      hints: [
        "Wait a few minutes, then run `xrouter models list --refresh`.",
        "Light CLI use makes no API calls; only refreshes hit the API.",
      ],
    });
    throw new CatalogUnavailableError(
      "model catalog unavailable — rate limited (HTTP 429)",
      true,
    );
  }
  if (!anyAvailable && cached && cached.api_base === apiBase) {
    warn(
      `[xrouter] warning: catalog refresh resolved no usable circuits — ` +
        `serving stale cache from ${cached.generated_at}. ` +
        "Check connectivity/API status, then run `xrouter models list --refresh`.",
    );
    return cached;
  }

  writeCache(resolved);
  return resolved;
}

/**
 * Every catalog-dependent entry point (models list/search/describe, the
 * init wizard, config set default_circuit) failed to resolve a usable
 * catalog AND we had nothing cached to fall back on — the notice has
 * already been printed; callers exit non-zero without re-printing it.
 */
export class CatalogUnavailableError extends Error {
  readonly rateLimited: boolean;
  constructor(message: string, rateLimited: boolean) {
    super(message);
    this.name = "CatalogUnavailableError";
    this.rateLimited = rateLimited;
  }
}

interface ResolveDiagnostics {
  rateLimited: boolean;
}

async function resolveCatalog(
  apiBase: string,
  token: string,
  manifest: Manifest,
  hash: string,
  now: Date,
  diag: ResolveDiagnostics,
): Promise<Catalog> {
  const usernameCache = new Map<string, Promise<string>>();

  const resolveUsername = (userUid: string): Promise<string> => {
    let pending = usernameCache.get(userUid);
    if (!pending) {
      pending = withRetry(() => getUsername(apiBase, token, userUid)).catch(
        () => "unknown",
      );
      usernameCache.set(userUid, pending);
    }
    return pending;
  };

  const families: CatalogFamily[] = await mapLimit(
    manifest.families,
    4,
    async (family) => {
      const circuits = await mapLimit(
        family.circuit_versions,
        4,
        async (entry): Promise<CatalogCircuit> => {
          const enabled = entry.enabled !== false;
          const weight = entry.weight ?? 1;
          try {
            const [circuit, version] = await Promise.all([
              withRetry(() => getCircuit(apiBase, token, entry.circuit_uid)),
              withRetry(() =>
                getPrimaryVersion(apiBase, token, entry.circuit_uid),
              ),
            ]);
            if (!version) {
              throw new Error("no primary (RUNNING) version");
            }

            const [adaptors, pricing, stats, owner] = await Promise.all([
              withRetry(() => listAdaptors(apiBase, token, version.uid)),
              withRetry(() => getPricing(apiBase, token, version.uid)).catch(
                () => null,
              ),
              withRetry(() => getStats(apiBase, token, version.uid)).catch(
                () => null,
              ),
              resolveUsername(circuit.user_uid),
            ]);

            const adaptorUid = findPublicSseAdaptor(adaptors);
            const modelId = `${family.id}/${owner}/${circuit.name}`;
            const countries = extractCountries(version.detected_countries);

            return {
              circuit_uid: circuit.uid,
              version_uid: version.uid,
              version_state: version.state,
              adaptor_uid: adaptorUid,
              zero_data_retention: circuit.zero_data_retention ?? false,
              declared_countries: countries.declared,
              detected_countries: countries.detected,
              name: circuit.name,
              owner_username: owner,
              description: circuit.description ?? "",
              family_id: family.id,
              model_id: modelId,
              weight,
              enabled,
              pricing: pricing ? pricingInfo(pricing) : null,
              stats: stats ? statsInfo(stats) : null,
              available: adaptorUid !== null,
              error: adaptorUid ? undefined : "no public OPEN_AI_SSE adaptor",
            };
          } catch (err) {
            // Surface throttles instead of folding them into a generic
            // "no usable circuits" — a 429 is an "us, not them" signal
            // and gets its own notice further up.
            if (err instanceof HttpError && err.status === 429) {
              diag.rateLimited = true;
            }
            return {
              circuit_uid: entry.circuit_uid,
              version_uid: "",
              version_state: "",
              adaptor_uid: null,
              zero_data_retention: false,
              declared_countries: [],
              detected_countries: [],
              name: entry.circuit_uid,
              owner_username: "",
              description: "",
              family_id: family.id,
              model_id: `${family.id}/${entry.circuit_uid}`,
              weight,
              enabled,
              pricing: null,
              stats: null,
              available: false,
              error: (err as Error).message,
            };
          }
        },
      );

      return {
        id: family.id,
        name: family.name,
        vendor: family.vendor,
        description: family.description,
        default: family.default,
        strategy: family.strategy,
        meta: family.meta,
        circuits,
      };
    },
  );

  return {
    version: manifest.version,
    manifest_hash: hash,
    api_base: apiBase,
    generated_at: now.toISOString(),
    expires_at: new Date(now.getTime() + CATALOG_TTL_MS).toISOString(),
    families,
  };
}

function pricingInfo(p: ApiPricing): CircuitPricingInfo {
  const entry = p.pricing_entries?.[0];
  return {
    input_per_token: numberOr(p.min_cost_per_input_token, 0),
    output_per_token: numberOr(p.min_cost_per_output_token, 0),
    cache_read_per_token:
      entry?.cost_per_input_cache_token !== undefined
        ? numberOr(entry.cost_per_input_cache_token, 0)
        : null,
  };
}

function statsInfo(s: ApiStats): CircuitStatsInfo {
  return {
    runs: numberOr(s.runs, 0),
    errors: numberOr(s.errors, 0),
    avg_response_time_ms: nullableNumber(s.avg_response_time),
    avg_tokens_per_sec: nullableNumber(s.avg_tokens_per_sec),
    error_rate: nullableNumber(s.error_rate),
    availability_3d: nullableNumber(s.availability_3d),
    availability_status: s.availability_status ?? null,
    avg_spend_per_run: nullableNumber(s.avg_spend_per_run),
  };
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Retry a transient API call a few times with a short backoff. */
async function withRetry<T>(
  fn: () => Promise<T>,
  attempts = 3,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      // A 429 means the platform is throttling this IP — retrying within
      // the same second is pointless hammering; surface it immediately so
      // callers can show the rate-limit notice and stop.
      if (err instanceof HttpError && err.status === 429) {
        throw err;
      }
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 150 * (i + 1)));
      }
    }
  }
  throw lastError;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

export function allCircuits(catalog: Catalog): CatalogCircuit[] {
  return catalog.families.flatMap((f) => f.circuits);
}

export function findCatalogCircuit(
  catalog: Catalog,
  circuitUid: string,
): CatalogCircuit | null {
  for (const family of catalog.families) {
    const found = family.circuits.find((c) => c.circuit_uid === circuitUid);
    if (found) return found;
  }
  return null;
}

export function findCatalogFamily(
  catalog: Catalog,
  familyId: string,
): CatalogFamily | null {
  return catalog.families.find((f) => f.id === familyId) ?? null;
}

/**
 * Resolve the model OpenCode should use for this project.
 *
 * - `default_circuit` set to a circuit UID that's available → that
 *   circuit's model id (pin, no auto-route).
 * - `default_circuit` set to a family id → that family's router
 *   (auto-route with failover, even when it's not the default family).
 * - otherwise → the manifest's default family router.
 */
export function resolveDefaultModel(
  config: XrouterConfig,
  catalog: Catalog,
): string {
  if (config.default_circuit) {
    const circuit = findCatalogCircuit(catalog, config.default_circuit);
    if (circuit?.available && circuit.enabled) {
      return circuit.model_id;
    }
    // Not a circuit UID — a family id pins that family's router.
    const family = findCatalogFamily(catalog, config.default_circuit);
    if (family) {
      return family.id;
    }
  }
  const family =
    catalog.families.find((f) => f.default) ?? catalog.families[0];
  return family.id;
}

/**
 * Browse-view filter: DEPRECATED circuits live in the catalog as dated
 * tombstone rows (kept for the dead-default re-pick), but the shopping
 * surfaces (`models list`/`search`) show only what you can route to.
 * `--show-deprecated` opts back in; `models describe` never filters.
 */
export function browseVisibleCircuits(
  circuits: CatalogFamily["circuits"],
  showDeprecated = false,
): CatalogFamily["circuits"] {
  if (showDeprecated) return circuits;
  return circuits.filter((c) => c.version_state !== "DEPRECATED");
}

/** Display name for a circuit model inside its family provider section. */
export function circuitDisplayName(circuit: {
  owner_username: string;
  name: string;
}): string {
  return `${circuit.owner_username}/${circuit.name}`;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** Credits per token → credits per 1M tokens. */
export function creditsPerMillion(perToken: number): number {
  return perToken * 1_000_000;
}

/** Credits per token → USD per 1M tokens (1 credit = $0.01). */
export function usdPerMillion(perToken: number): number {
  const usd = creditsPerMillion(perToken) * 0.01;
  // Trim float noise (e.g. 0.05999999999999999 → 0.06).
  return Math.round(usd * 1e12) / 1e12;
}

/**
 * Format a credits-per-token price as credits per 1M tokens.
 *
 * Whole numbers stay compact (`6`, `120`); fractional prices keep two
 * decimals (`1.40`, `0.15`) or more when needed (`0.075`).
 */
export function formatCreditsPerMillion(perToken: number): string {
  // Normalize float noise from the API (e.g. 5.999999999999999 → 6).
  const value =
    Math.round(creditsPerMillion(perToken) * 1_000_000) / 1_000_000;
  if (value === 0) return "free";
  const roundedToCents = Math.round(value * 100) / 100;
  const digits =
    Math.abs(value - roundedToCents) < 1e-9
      ? Number.isInteger(value)
        ? 0
        : 2
      : value < 0.01
        ? 4
        : 3;
  const fixed = value.toFixed(digits);
  const trimmed = fixed.includes(".")
    ? fixed.replace(/0+$/, "").replace(/\.$/, "")
    : fixed;
  return `${trimmed} Cr`;
}

/**
 * Format a credits-per-token price as USD per 1M tokens.
 *
 * Uses two decimals when exact, and more precision for sub-cent prices
 * so values like $0.075 don't get rounded away.
 */
export function formatUsdPerMillion(perToken: number): string {
  const usd = usdPerMillion(perToken);
  if (usd === 0) return "free";
  const roundedToCents = Math.round(usd * 100) / 100;
  const digits =
    Math.abs(usd - roundedToCents) < 1e-9 ? 2 : usd < 0.01 ? 4 : 3;
  return `$${usd.toFixed(digits)}`;
}

/** Format latency in milliseconds as seconds. */
export function formatLatency(ms: number | null): string {
  if (ms === null) return "—";
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Format tokens/sec. */
export function formatSpeed(tps: number | null): string {
  if (tps === null) return "—";
  return `${Math.round(tps)} tok/s`;
}

/**
 * Human-readable single-circuit description for `xrouter models describe`.
 *
 * Returns null when the circuit UID is not in the catalog.
 */
export function formatCircuitDescription(
  catalog: Catalog,
  circuitUid: string,
  defaultCircuit?: string,
): string | null {
  for (const family of catalog.families) {
    const circuit = family.circuits.find(
      (c) => c.circuit_uid === circuitUid,
    );
    if (!circuit) continue;

    const pricing = circuit.pricing
      ? `${formatCreditsPerMillion(circuit.pricing.input_per_token)} input / ${formatCreditsPerMillion(circuit.pricing.output_per_token)} output per 1M tokens`
      : "—";

    const stats = circuit.stats
      ? [
          `${circuit.stats.runs} runs`,
          `${formatLatency(circuit.stats.avg_response_time_ms)} avg latency`,
          formatSpeed(circuit.stats.avg_tokens_per_sec),
          circuit.stats.availability_3d !== null
            ? `${circuit.stats.availability_3d}% availability`
            : null,
        ]
          .filter(Boolean)
          .join(", ")
      : "—";

    const primary = circuit.version_uid
      ? `${circuit.version_uid} (${circuit.version_state || "unknown"})`
      : "—";

    const lines = [
      `Family ${family.name} (${family.id})`,
      `Circuit ${circuit.owner_username}/${circuit.name}`,
      `Circuit Uid ${circuit.circuit_uid}`,
      `Model modelworks/${circuit.model_id}`,
      `Auto Route modelworks/${family.id}`,
      `Primary ${primary}`,
      `ZDR ${circuit.zero_data_retention ? "yes" : "no"}`,
      `Pricing ${pricing}`,
      `Stats ${stats}`,
      `Description ${circuit.description || "—"}`,
    ];

    if (defaultCircuit === circuit.circuit_uid) {
      lines.push("Default yes (default_circuit)");
    }
    if (!circuit.available) {
      lines.push(`Status unavailable (${circuit.error ?? "unknown"})`);
    }

    return lines.join("\n");
  }
  return null;
}

/** Cheapest input/output pricing across a family's available circuits. */
export function familyPriceFloor(
  family: CatalogFamily,
): { input: number; output: number } | null {
  const priced = family.circuits.filter(
    (c) => c.available && c.enabled && c.pricing,
  );
  if (priced.length === 0) return null;
  return {
    input: Math.min(...priced.map((c) => c.pricing!.input_per_token)),
    output: Math.min(...priced.map((c) => c.pricing!.output_per_token)),
  };
}

/** Fastest observed latency across a family's available circuits. */
export function familyFastestLatency(family: CatalogFamily): number | null {
  const values = family.circuits
    .filter((c) => c.available && c.enabled)
    .map((c) => c.stats?.avg_response_time_ms)
    .filter((v): v is number => v !== null && v !== undefined);
  return values.length > 0 ? Math.min(...values) : null;
}

/** Fastest observed generation speed across a family's available circuits. */
export function familyFastestSpeed(family: CatalogFamily): number | null {
  const values = family.circuits
    .filter((c) => c.available && c.enabled)
    .map((c) => c.stats?.avg_tokens_per_sec)
    .filter((v): v is number => v !== null && v !== undefined);
  return values.length > 0 ? Math.max(...values) : null;
}

/** ZDR coverage across a family's routable circuits. */
export function familyZdrStatus(
  family: CatalogFamily,
): "all" | "some" | "none" {
  const usable = family.circuits.filter((c) => c.available && c.enabled);
  if (usable.length === 0) return "none";
  const zdr = usable.filter((c) => c.zero_data_retention).length;
  if (zdr === 0) return "none";
  return zdr === usable.length ? "all" : "some";
}

/** Build the OpenCode `limit`/`capabilities` fields from family metadata. */
export function modelMetaFields(meta?: ModelMeta): {
  limit?: { context?: number; input?: number; output?: number };
  capabilities?: {
    tools?: boolean;
    temperature?: boolean;
    reasoning?: { supported: boolean };
    input?: string[];
    output?: string[];
  };
} {
  if (!meta) return {};
  const fields: ReturnType<typeof modelMetaFields> = {};
  if (meta.context || meta.input || meta.output) {
    fields.limit = {
      context: meta.context,
      input: meta.input,
      output: meta.output,
    };
  }
  const capabilities: NonNullable<
    ReturnType<typeof modelMetaFields>["capabilities"]
  > = {};
  if (meta.tool_call !== undefined) capabilities.tools = meta.tool_call;
  if (meta.temperature !== undefined) {
    capabilities.temperature = meta.temperature;
  }
  if (meta.reasoning !== undefined) {
    capabilities.reasoning = { supported: meta.reasoning };
  }
  if (meta.modalities?.input) capabilities.input = meta.modalities.input;
  if (meta.modalities?.output) capabilities.output = meta.modalities.output;
  if (Object.keys(capabilities).length > 0) fields.capabilities = capabilities;
  return fields;
}