/**
 * xrouter-snapshot client: one conditional GET replaces the per-circuit
 * resolve fan-out.
 *
 * Server side (spec `api/spec/2026-12-31-xrouter-snapshot.md`), the
 * `aihub-agents-xrouter-snapshot` CronJob resolves every llmsync-owned
 * circuit in-cluster (~900 API calls, no edge limiter) and publishes the
 * full catalog to `GET /api/xrouter/catalog` — public, ETag'd, 304 on
 * revalidation. This module fetches and caches it; `catalog.ts` merges it
 * over the bundled manifest's curated facts.
 *
 * Cache shape: a dedicated sidecar (not the resolved-catalog cache) so
 * the snapshot and the legacy resolve never overwrite each other:
 *
 *   ~/.config/xrouter/snapshot.json
 *     { etag, fetched_at, expires_at, snapshot }
 *
 * Load chain (see loadCatalog): fresh snapshot → stale snapshot (warn) →
 * legacy per-circuit resolve (XROUTER_CATALOG_MODE=resolve forces it) →
 * bundled manifest → error.
 */

import * as fs from "fs";
import * as path from "path";

import { getConfigDir } from "./auth.js";

import type {
  Catalog,
  CatalogFamily,
  Manifest,
  ManifestCircuit,
  ManifestFamily,
} from "./types.js";

/** Same freshness window as the resolved catalog. */
export const SNAPSHOT_TTL_MS = 15 * 60 * 1000;
/** Serve a cached snapshot no older than this before falling to resolve. */
export const SNAPSHOT_STALE_LIMIT_MS = 24 * 60 * 60 * 1000;

export interface SnapshotCircuit {
  circuit_uid: string;
  version_uid: string;
  version_state: string;
  /** RFC3339; set on DEPRECATED tombstone rows (kept 30 days so a dead
   * pinned default can say *when* it died). null while RUNNING. */
  deprecated_at: string | null;
  adaptor_uid: string | null;
  available: boolean;
  zdr_verified: boolean;
  /** From the circuit's declared inputs (effort params bridged by llmsync). */
  reasoning: boolean;
  declared_countries: string[];
  detected_countries: string[];
  name: string;
  owner_username: string;
  description: string;
  family_id: string;
  model_id: string;
  pricing: {
    input_per_token: number;
    output_per_token: number;
    cache_read_per_token: number | null;
  } | null;
  stats: {
    runs: number;
    errors: number;
    avg_response_time_ms: number | null;
    avg_tokens_per_sec: number | null;
    error_rate: number | null;
    availability_3d: number | null;
    availability_status: string | null;
    avg_spend_per_run: number | null;
  } | null;
}

export interface SnapshotFamilyBlock {
  id: string;
  name: string;
  description?: string;
  circuits: SnapshotCircuit[];
}

export interface Snapshot {
  version: number;
  source: string;
  generated_at: string;
  expires_at: string;
  counts: { families: number; circuits: number; excluded_rehosts: number };
  excluded_report: string[];
  families: SnapshotFamilyBlock[];
}

interface SnapshotCacheFile {
  etag: string | null;
  fetched_at: string;
  expires_at: string;
  snapshot: Snapshot;
}

export function snapshotCachePath(): string {
  // getConfigDir (XDG_CONFIG_HOME-aware) — the same resolution as every
  // other cache path; a bespoke HOME join would bypass test isolation.
  return path.join(getConfigDir(), "snapshot.json");
}

export function readSnapshotCache(now: Date): {
  etag: string | null;
  fresh: Snapshot | null;
  stale: Snapshot | null;
} {
  let file: SnapshotCacheFile;
  try {
    file = JSON.parse(
      fs.readFileSync(snapshotCachePath(), "utf8"),
    ) as SnapshotCacheFile;
  } catch {
    return { etag: null, fresh: null, stale: null };
  }
  const snapshot = validateSnapshot(file.snapshot);
  if (!snapshot) {
    return { etag: null, fresh: null, stale: null };
  }
  const fresh =
    Date.parse(file.expires_at) > now.getTime() ? snapshot : null;
  const stale =
    !fresh &&
    now.getTime() - Date.parse(file.fetched_at) < SNAPSHOT_STALE_LIMIT_MS
      ? snapshot
      : null;
  return { etag: file.etag, fresh, stale };
}

export function writeSnapshotCache(
  snapshot: Snapshot,
  etag: string | null,
  now: Date,
): void {
  try {
    const file = snapshotCachePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body: SnapshotCacheFile = {
      etag,
      fetched_at: now.toISOString(),
      expires_at: new Date(now.getTime() + SNAPSHOT_TTL_MS).toISOString(),
      snapshot,
    };
    fs.writeFileSync(file, JSON.stringify(body, null, 2), { mode: 0o600 });
  } catch {
    // Cache is an optimization; ignore write failures.
  }
}

export type SnapshotFetch =
  | { kind: "fetched"; snapshot: Snapshot; etag: string | null }
  | { kind: "not-modified" }
  | { kind: "not-ready" }
  | { kind: "failed"; message: string };

/**
 * One conditional GET. No token — the endpoint is public by design; the
 * ETag makes the hourly publisher cost ~100 bytes per client per hour.
 */
export async function fetchSnapshot(
  apiBase: string,
  etag: string | null,
): Promise<SnapshotFetch> {
  const base = apiBase.replace(/\/$/, "");
  let response: Response;
  try {
    // apiBase is the bare host (api.ts paths carry their own /api prefix).
    response = await fetch(`${base}/api/xrouter/catalog`, {
      headers: etag ? { "if-none-match": etag } : {},
    });
  } catch (err) {
    return { kind: "failed", message: (err as Error).message };
  }
  if (response.status === 304) {
    return { kind: "not-modified" };
  }
  if (response.status === 404) {
    return { kind: "not-ready" };
  }
  if (!response.ok) {
    return {
      kind: "failed",
      message: `HTTP ${response.status} from /xrouter/catalog`,
    };
  }
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch (err) {
    return { kind: "failed", message: `invalid JSON: ${(err as Error).message}` };
  }
  const snapshot = validateSnapshot(body);
  if (!snapshot) {
    return { kind: "failed", message: "snapshot failed shape validation" };
  }
  return { kind: "fetched", snapshot, etag: response.headers.get("etag") };
}

function validateSnapshot(value: unknown): Snapshot | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const candidate = value as Partial<Snapshot>;
  if (candidate.version !== 1 || !Array.isArray(candidate.families)) {
    return null;
  }
  for (const family of candidate.families) {
    if (
      typeof family !== "object" ||
      family === null ||
      typeof family.id !== "string" ||
      !Array.isArray(family.circuits)
    ) {
      return null;
    }
  }
  return candidate as Snapshot;
}

// ---------------------------------------------------------------------------
// Merge: snapshot rows + bundled manifest's curated facts -> Catalog
// ---------------------------------------------------------------------------

/**
 * Merge the snapshot over the manifest. The snapshot is the source of
 * truth for liveness, pricing, stats, ZDR and deprecation; the manifest
 * contributes what the platform sweep can't: human curation per family
 * (display names, vendor, descriptions, routing defaults, model params)
 * and any manual per-circuit enable/weight flags.
 *
 * Grouping follows the manifest crosswalk: the snapshot derives family
 * ids from circuit slugs (dash-form: `glm-5-3`), the curated manifest
 * keeps human ids with dots (`glm-5.3`). A circuit the manifest claims
 * lands in its MANIFEST family — so `xrouter models set glm-5.3` and
 * every saved default keep working across the snapshot cutover;
 * unclaimed circuits stay in their slug-derived family.
 */
export function snapshotToCatalog(
  snapshot: Snapshot,
  manifest: Manifest,
): Catalog {
  // Tier 1: circuit_uid -> curated family (first claim wins; a circuit
  // listed under two manifest families would be a manifest bug).
  const curatedOf = new Map<string, ManifestFamily>();
  for (const family of manifest.families) {
    for (const circuit of family.circuit_versions) {
      if (!curatedOf.has(circuit.circuit_uid)) {
        curatedOf.set(circuit.circuit_uid, family);
      }
    }
  }
  // Tier 2: dot/dash-insensitive family-id match. The snapshot derives ids
  // from circuit slugs (`glm-5-3`), the curated manifest from readme
  // titles (`glm-5.3`) — and the manifest is a MIX of both spellings
  // (deepseek-v4.1-flash vs glm-4-5). An unclaimed snapshot family whose
  // normalized id matches a curated family is the same model family; fold
  // it in. Genuinely novel families stay unclaimed.
  const normalizeId = (id: string) => id.toLowerCase().replace(/[.\-]/g, "");
  const curatedByNorm = new Map<string, ManifestFamily>();
  for (const family of manifest.families) {
    const key = normalizeId(family.id);
    if (!curatedByNorm.has(key)) curatedByNorm.set(key, family);
  }

  const merged = new Map<string, CatalogFamily>();
  const order: string[] = [];
  for (const block of snapshot.families) {
    for (const row of block.circuits) {
      const curated =
        curatedOf.get(row.circuit_uid) ??
        curatedByNorm.get(normalizeId(block.id));
      const id = curated?.id ?? block.id;
      let family = merged.get(id);
      if (!family) {
        family = {
          id,
          name: curated?.name ?? block.name ?? id,
          vendor: curated?.vendor,
          description: curated?.description ?? block.description,
          default: curated?.default,
          strategy: curated?.strategy,
          meta: curated?.meta,
          circuits: [],
        };
        merged.set(id, family);
        order.push(id);
      }
      const curatedCircuit = curated?.circuit_versions.find(
        (c: ManifestCircuit) => c.circuit_uid === row.circuit_uid,
      );
      family.circuits.push({
        circuit_uid: row.circuit_uid,
        version_uid: row.version_uid,
        version_state: row.version_state,
        deprecated_at: row.deprecated_at,
        adaptor_uid: row.adaptor_uid,
        zdr_verified: row.zdr_verified,
        zero_data_retention: row.zdr_verified,
        reasoning: row.reasoning === true,
        declared_countries: row.declared_countries ?? [],
        detected_countries: row.detected_countries ?? [],
        name: row.name,
        owner_username: row.owner_username,
        description: row.description,
        family_id: id,
        model_id: row.model_id,
        weight: curatedCircuit?.weight ?? 1,
        enabled: curatedCircuit ? curatedCircuit.enabled !== false : true,
        pricing: row.pricing,
        stats: row.stats,
        available: row.available,
        error:
          row.version_state === "DEPRECATED"
            ? `deprecated ${row.deprecated_at ?? ""}`.trim()
            : undefined,
      });
    }
  }

  return {
    version: 1,
    manifest_hash: `snapshot:${snapshot.generated_at}`,
    api_base: snapshot.source,
    generated_at: snapshot.generated_at,
    expires_at: snapshot.expires_at,
    families: order.map((id) => merged.get(id)!),
  };
}
