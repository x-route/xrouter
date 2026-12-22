/**
 * Local metrics — the single source of truth for routing stats.
 *
 * One append-only JSONL ledger (`<configHome>/metrics/events.jsonl`) records
 * every routing fact at the moment it happens:
 *
 *   - `run`  — one circuit run's terminal record (tokens, credits, duration,
 *     which failover candidate served), appended where run records used to
 *     be saved;
 *   - `miss` — a candidate that failed to serve (429/5xx, an SSE error
 *     payload, a connection error), appended at the proxy's failover points.
 *
 * Everything else — totals, the usage profile, per-circuit health, benching —
 * is a derived view. No second state file: a circuit is "benched" iff its
 * trailing events end in enough consecutive misses inside the cooldown
 * window, so a proxy restart cannot forget a misbehaving circuit.
 *
 * Appends are best-effort (never throw on the wire path); reads tolerate a
 * torn final line. The legacy per-run files under `runs/` are imported once,
 * idempotently, and then never written again.
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";

import { loadManifest } from "./manifest.js";
import { xrouterDir } from "./project.js";
import type { RunRecord } from "./types.js";

/** Directory of the legacy per-run files (read-only after import). */
function legacyRunsDir(): string {
  return path.join(xrouterDir(), "runs");
}

/** Directory holding the metrics ledger inside the xrouter config home. */
export function metricsDir(): string {
  return path.join(xrouterDir(), "metrics");
}

/** Path of the event ledger. */
export function eventsPath(): string {
  return path.join(metricsDir(), "events.jsonl");
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** One completed circuit run, with the routing context it was served in. */
export interface RunEvent extends RunRecord {
  type: "run";
  /** Family the run's circuit belonged to (null when unresolvable). */
  family_id: string | null;
  /** Which candidate in the ordered plan served (0 = first choice). */
  served_index: number;
}

/** One candidate that failed to serve before a run existed. */
export interface MissEvent {
  type: "miss";
  at: string;
  circuit_uid: string;
  /** Family the circuit belonged to (null when unresolvable). */
  family_id: string | null;
  /** `http_429` | `http_5xx` | `sse_error` | `connection` | … */
  reason: string;
  request_id: string | null;
}

export type MetricsEvent = RunEvent | MissEvent;

/**
 * Append one event. Best-effort: directory and file are created on demand,
 * and any IO error is swallowed (the debug channel belongs to the caller;
 * the wire path must never throw on a stats failure).
 */
export function appendEvent(event: MetricsEvent): void {
  try {
    fs.mkdirSync(metricsDir(), { recursive: true });
    fs.appendFileSync(eventsPath(), JSON.stringify(event) + "\n");
  } catch {
    // Stats are best-effort — never block routing on them.
  }
}

/** Append one run record as a `run` event. */
export function appendRunRecord(
  record: RunRecord,
  opts: { family_id: string | null; served_index: number },
): void {
  appendEvent({
    type: "run",
    ...record,
    family_id: opts.family_id,
    served_index: opts.served_index,
  });
}

/** Append one `miss` event. */
export function appendMiss(params: {
  circuit_uid: string;
  family_id?: string | null;
  reason: string;
  request_id?: string | null;
}): void {
  appendEvent({
    type: "miss",
    at: new Date().toISOString(),
    circuit_uid: params.circuit_uid,
    family_id: params.family_id ?? null,
    reason: params.reason,
    request_id: params.request_id ?? null,
  });
}

/**
 * Read every event. A torn final line (crash mid-append) or a corrupted
 * line is skipped rather than failing the whole ledger.
 */
export function readEvents(): MetricsEvent[] {
  let raw: string;
  try {
    raw = fs.readFileSync(eventsPath(), "utf8");
  } catch {
    return [];
  }
  const out: MetricsEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      out.push(JSON.parse(trimmed) as MetricsEvent);
    } catch {
      // Skip torn/corrupt lines — fail-open.
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Legacy import (one-time, idempotent)
// ---------------------------------------------------------------------------

/** Resolve a circuit's family from the bundled manifest (null when unknown). */
export function familyOfCircuitFromManifest(circuitUid: string): string | null {
  const manifest = loadManifest();
  for (const family of manifest.families) {
    if (family.circuit_versions.some((c) => c.circuit_uid === circuitUid)) {
      return family.id;
    }
  }
  return null;
}

/**
 * Import legacy per-run files from `runs/` into the ledger. Idempotent:
 * runs already present (by `run_uid`) are skipped, so re-running the
 * import never duplicates. Corrupted files are skipped. The `runs/`
 * directory is left untouched — it stays the user's read-only backup.
 */
export function importLegacyRuns(
  familyOf?: (circuitUid: string) => string | null,
): { imported: number; skipped: number } {
  const dir = legacyRunsDir();
  if (!fs.existsSync(dir)) return { imported: 0, skipped: 0 };

  const resolve = familyOf ?? familyOfCircuitFromManifest;
  const existing = new Set(
    readEvents()
      .filter((e): e is RunEvent => e.type === "run")
      .map((e) => e.run_uid),
  );

  let imported = 0;
  let skipped = 0;
  const files = fs.readdirSync(dir).sort();
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = fs.readFileSync(path.join(dir, file), "utf8");
      const record = JSON.parse(raw) as RunRecord;
      if (!record.run_uid || existing.has(record.run_uid)) {
        skipped += 1;
        continue;
      }
      appendRunRecord(record, {
        family_id: resolve(record.circuit_uid),
        served_index: 0,
      });
      existing.add(record.run_uid);
      imported += 1;
    } catch {
      // Corrupted legacy file — skip it.
    }
  }
  return { imported, skipped };
}

/** Per-process guard so the import runs once per CLI invocation. */
let importDone = false;

/** Run the legacy import once per process (no-op when already done). */
export function ensureImported(
  familyOf?: (circuitUid: string) => string | null,
): void {
  if (importDone) return;
  importDone = true;
  try {
    importLegacyRuns(familyOf);
  } catch {
    // Import is best-effort — the ledger still works without it.
  }
}

// ---------------------------------------------------------------------------
// Derived views
// ---------------------------------------------------------------------------

/** Aggregate totals over the ledger. */
export interface Totals {
  runs: number;
  misses: number;
  totalCreditsSpent: number;
  totalInputTokens: number;
  totalOutputTokens: number;
}

/** Totals over the given events (defaults to the whole ledger). */
export function totals(events?: MetricsEvent[]): Totals {
  const all = events ?? readEvents();
  const out: Totals = {
    runs: 0,
    misses: 0,
    totalCreditsSpent: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
  };
  for (const event of all) {
    if (event.type === "miss") {
      out.misses += 1;
      continue;
    }
    out.runs += 1;
    out.totalCreditsSpent += event.cost_credits ?? 0;
    out.totalInputTokens += event.input_tokens ?? 0;
    out.totalOutputTokens += event.output_tokens ?? 0;
  }
  return out;
}

/** The user's token usage profile: averages over their newest runs. */
export interface UsageProfile {
  avgInputTokens: number;
  avgOutputTokens: number;
  /** Run events with non-null tokens that fed the averages. */
  samples: number;
}

/**
 * Usage profile over the newest run events with non-null tokens. `null`
 * when there are no usable samples (fresh user).
 */
export function usageProfile(
  events?: MetricsEvent[],
  opts?: { maxSamples?: number },
): UsageProfile | null {
  const all = events ?? readEvents();
  const max = opts?.maxSamples ?? 200;
  const sampled: Array<{ input: number; output: number }> = [];
  for (const event of all) {
    if (event.type !== "run") continue;
    if (event.input_tokens === null || event.output_tokens === null) continue;
    sampled.push({ input: event.input_tokens, output: event.output_tokens });
  }
  // Events are in chronological (append) order — the newest samples win.
  const recent = sampled.slice(-max);
  if (recent.length === 0) return null;
  let input = 0;
  let output = 0;
  for (const sample of recent) {
    input += sample.input;
    output += sample.output;
  }
  return {
    avgInputTokens: Math.round(input / recent.length),
    avgOutputTokens: Math.round(output / recent.length),
    samples: recent.length,
  };
}

/** Local health of one circuit, derived from its event tail. */
export interface CircuitHealth {
  /** Misses in a row at the tail of this circuit's events. */
  consecutiveMisses: number;
  totalMisses: number;
  totalRuns: number;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
}

/** Per-circuit health derived from the ledger. */
export function circuitHealth(
  circuitUid: string,
  events?: MetricsEvent[],
): CircuitHealth {
  const all = events ?? readEvents();
  const health: CircuitHealth = {
    consecutiveMisses: 0,
    totalMisses: 0,
    totalRuns: 0,
    lastFailureAt: null,
    lastSuccessAt: null,
  };
  for (const event of all) {
    if (event.type === "run") {
      if (event.circuit_uid !== circuitUid) continue;
      health.totalRuns += 1;
      health.lastSuccessAt = event.created_at;
      health.consecutiveMisses = 0;
    } else {
      if (event.circuit_uid !== circuitUid) continue;
      health.totalMisses += 1;
      health.lastFailureAt = event.at;
      health.consecutiveMisses += 1;
    }
  }
  return health;
}

/** Consecutive misses that open the bench, and how long the bench lasts. */
export const BENCH_THRESHOLD = 3;
export const BENCH_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Whether a circuit is benched: purely derived — the trailing events end
 * with at least {@link BENCH_THRESHOLD} consecutive misses and the newest
 * miss is inside the cooldown window. The ledger is the only state, so
 * every process (and restart) derives the same answer.
 */
export function isBenched(circuitUid: string, events?: MetricsEvent[]): boolean {
  const health = circuitHealth(circuitUid, events);
  if (health.consecutiveMisses < BENCH_THRESHOLD) return false;
  if (health.lastFailureAt === null) return false;
  return Date.now() - Date.parse(health.lastFailureAt) < BENCH_COOLDOWN_MS;
}

/** Health for every circuit that appears in the ledger. */
export function healthSnapshot(
  events?: MetricsEvent[],
): Record<string, CircuitHealth> {
  const all = events ?? readEvents();
  const uids = new Set(all.map((e) => e.circuit_uid));
  const out: Record<string, CircuitHealth> = {};
  for (const uid of uids) {
    out[uid] = circuitHealth(uid, all);
  }
  return out;
}

/** One row of the per-circuit metrics table. */
export interface CircuitMetricsRow {
  circuit_uid: string;
  family_id: string | null;
  runs: number;
  misses: number;
  benched: boolean;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
}

/** Per-circuit rollup derived from the ledger, busiest first. */
export function perCircuit(events?: MetricsEvent[]): CircuitMetricsRow[] {
  const all = events ?? readEvents();
  const rows = new Map<string, CircuitMetricsRow>();
  for (const event of all) {
    let row = rows.get(event.circuit_uid);
    if (!row) {
      row = {
        circuit_uid: event.circuit_uid,
        family_id: null,
        runs: 0,
        misses: 0,
        benched: false,
        lastFailureAt: null,
        lastSuccessAt: null,
      };
      rows.set(event.circuit_uid, row);
    }
    row.family_id = event.family_id ?? row.family_id;
    if (event.type === "run") {
      row.runs += 1;
      row.lastSuccessAt = event.created_at;
    } else {
      row.misses += 1;
      row.lastFailureAt = event.at;
    }
  }
  const out = [...rows.values()];
  for (const row of out) {
    row.benched = isBenched(row.circuit_uid, all);
  }
  return out.sort(
    (a, b) => b.runs + b.misses - (a.runs + a.misses),
  );
}
