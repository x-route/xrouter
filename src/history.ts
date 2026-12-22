/**
 * Run history — the ledger-backed view of past circuit runs.
 *
 * Run records are appended to the metrics ledger (`metrics/events.jsonl`)
 * after each circuit request completes; the run uid (from the
 * `X-Circuit-Run-Uid` response header) is used to fetch the full record
 * from the API first. The legacy per-run files under `runs/` are imported
 * once into the ledger and never written again.
 *
 * @module
 */

import path from "node:path";

import type { Credentials, RunRecord, RunCircuitInfo } from "./types.js";
import { xrouterDir } from "./project.js";
import { ensureImported, readEvents, type RunEvent } from "./metrics.js";

/** Path to the `runs/` directory in the xrouter config home (legacy). */
export function runsDir(): string {
  return path.join(xrouterDir(), "runs");
}

/** Path of a single legacy run file. */
export function runFilePath(runUid: string): string {
  return path.join(runsDir(), `${runUid}.json`);
}

/**
 * Fetch a circuit run record from the API and map it to a `RunRecord`.
 *
 * Retries up to 3 times with a 500ms delay if the run hasn't reached a
 * terminal state (COMPLETED/EXCEPTION/FAILED) — the engine might not
 * have finalized the DB record the instant the stream ends.
 */
export async function fetchRunFromApi(
  runUid: string,
  credentials: Credentials,
  circuits: Record<string, RunCircuitInfo>,
  callerUsername: string,
): Promise<RunRecord | null> {
  const base = credentials.api_base;
  const token = credentials.access_token;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${base}/api/circuit-runs/${runUid}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        if (attempt < 2) {
          await sleep(500);
          continue;
        }
        return null;
      }

      const body = (await res.json()) as { payload?: Record<string, unknown> };
      const run = body.payload;
      if (!run) return null;

      const state = (run.state as string) ?? "UNKNOWN";
      const terminal = ["COMPLETED", "Completed", "EXCEPTION", "FAILED"];
      if (!terminal.includes(state) && attempt < 2) {
        await sleep(500);
        continue;
      }

      const circuitUid = (run.circuit_uid as string) ?? "";
      const versionUid = (run.circuit_version_uid as string) ?? "";
      const createdAt = (run.created_at as string) ?? "";
      const endedAt = (run.ended_at as string) ?? "";

      // Parse result_blob for cost/tokens/duration.
      const resultBlob = run.result_blob as Record<string, unknown> | null;
      let costCredits: number | null = null;
      let inputTokens: number | null = null;
      let outputTokens: number | null = null;
      let durationMs: number | null = null;

      if (resultBlob) {
        const billingEntries = resultBlob.billing_entries as Array<Record<string, unknown>> | undefined;
        if (billingEntries && billingEntries.length > 0) {
          costCredits = (billingEntries[0].cost as number) ?? null;
          inputTokens = (billingEntries[0].total_input_tokens as number) ?? null;
          outputTokens = (billingEntries[0].total_output_tokens as number) ?? null;
        }
        const perfReports = resultBlob.performance_reports as Record<string, Record<string, unknown>> | undefined;
        if (perfReports) {
          // Take the first performance report's time_taken.
          const firstKey = Object.keys(perfReports)[0];
          if (firstKey) {
            durationMs = (perfReports[firstKey].time_taken as number) ?? null;
          }
        }
      }

      // Resolve circuit_name and owner_username from the catalog.
      const circuitInfo = circuits[circuitUid];
      const circuitName = circuitInfo?.circuit_name ?? circuitUid;
      const ownerUsername = circuitInfo?.owner_username ?? "";

      return {
        run_uid: runUid,
        circuit_uid: circuitUid,
        circuit_name: circuitName,
        owner_username: ownerUsername,
        caller_username: callerUsername,
        version_uid: versionUid,
        status: state,
        created_at: createdAt,
        completed_at: endedAt,
        duration_ms: durationMs,
        cost_credits: costCredits,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
      };
    } catch {
      if (attempt < 2) {
        await sleep(500);
        continue;
      }
      return null;
    }
  }

  return null;
}

/**
 * List all run records, sorted by `created_at` descending.
 *
 * Reads `run` events from the metrics ledger (importing the legacy
 * `runs/*.json` files once, first). Returns an empty array when nothing
 * has been recorded yet.
 */
export function listRunRecords(): RunRecord[] {
  ensureImported();
  return readEvents()
    .filter((e): e is RunEvent => e.type === "run")
    .map(eventToRecord)
    .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
}

/** Strip the ledger envelope fields from a run event. */
function eventToRecord(event: RunEvent): RunRecord {
  return {
    run_uid: event.run_uid,
    circuit_uid: event.circuit_uid,
    circuit_name: event.circuit_name,
    owner_username: event.owner_username,
    caller_username: event.caller_username,
    version_uid: event.version_uid,
    status: event.status,
    created_at: event.created_at,
    completed_at: event.completed_at,
    duration_ms: event.duration_ms,
    cost_credits: event.cost_credits,
    input_tokens: event.input_tokens,
    output_tokens: event.output_tokens,
  };
}

/** Get a single run record by UID, or `null` if not found. */
export function getRunRecord(runUid: string): RunRecord | null {
  ensureImported();
  const event = readEvents().find(
    (e) => e.type === "run" && e.run_uid === runUid,
  );
  return event ? eventToRecord(event as RunEvent) : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
