/**
 * Session summary — the derived, session-scoped view of the metrics
 * ledger, printed once to stderr when the agent exits.
 *
 * Everything durable comes from the ledger delta (events appended after
 * a start mark captured at launch): one line per serving circuit uid,
 * labeled with the circuit's `model_id` (`family/owner/name`). The only
 * non-ledger input is the proxy's ephemeral routed-request counter, which
 * counts attempts (including aborted ones) that never became ledger
 * facts. No new persistent state anywhere.
 *
 * @module
 */

import type { Catalog } from "./types.js";
import type { MetricsEvent, RunEvent, MissEvent } from "./metrics.js";

/** One circuit's row in the summary (runs and misses combined). */
export interface SessionCircuitRow {
  circuitUid: string;
  /** `family/owner/name` from the catalog, else the bare uid. */
  label: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  credits: number;
  /** Mean duration over completed runs; null when the circuit never served. */
  avgDurationMs: number | null;
  /** Runs where this circuit picked up after another candidate failed. */
  failoversIn: number;
  misses: number;
  /** Formatted reasons with counts, e.g. `"http_429 ×2"`. */
  missReasons: string[];
}

/** The whole session summary (derived; never persisted). */
export interface SessionSummary {
  /** Routed chat-completion attempts (ephemeral proxy counter). */
  requests: number;
  runs: number;
  misses: number;
  /** Runs served by a failover candidate (`served_index > 0`). */
  failovers: number;
  circuits: SessionCircuitRow[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCredits: number;
  avgDurationMs: number | null;
}

/**
 * Derive the summary from the ledger delta: events at or after
 * `startMark` (the count captured at session launch, after the legacy
 * import). Events before the mark belong to earlier sessions and are
 * ignored.
 */
export function deriveSessionSummary(
  events: MetricsEvent[],
  startMark: number,
  requests: number,
  catalog: Catalog,
): SessionSummary {
  const labelOf = (uid: string): string => {
    const circuit = catalog.families
      .flatMap((f) => f.circuits)
      .find((c) => c.circuit_uid === uid);
    return circuit?.model_id ?? uid;
  };

  const rows = new Map<
    string,
    SessionCircuitRow & { durationSum: number }
  >();
  const rowOf = (uid: string): SessionCircuitRow & { durationSum: number } => {
    let row = rows.get(uid);
    if (!row) {
      row = {
        circuitUid: uid,
        label: labelOf(uid),
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        credits: 0,
        avgDurationMs: null,
        failoversIn: 0,
        misses: 0,
        missReasons: [],
        durationSum: 0,
      };
      rows.set(uid, row);
    }
    return row;
  };

  let runs = 0;
  let misses = 0;
  let failovers = 0;
  const missCounts = new Map<string, Map<string, number>>();

  for (const event of events.slice(startMark)) {
    if (event.type === "run") {
      const run = event as RunEvent;
      runs++;
      const row = rowOf(run.circuit_uid);
      row.runs++;
      row.inputTokens += run.input_tokens ?? 0;
      row.outputTokens += run.output_tokens ?? 0;
      row.credits += run.cost_credits ?? 0;
      row.durationSum += run.duration_ms ?? 0;
      if (run.served_index > 0) {
        failovers++;
        row.failoversIn++;
      }
    } else {
      const miss = event as MissEvent;
      misses++;
      const row = rowOf(miss.circuit_uid);
      row.misses++;
      let byReason = missCounts.get(miss.circuit_uid);
      if (!byReason) {
        byReason = new Map();
        missCounts.set(miss.circuit_uid, byReason);
      }
      byReason.set(miss.reason, (byReason.get(miss.reason) ?? 0) + 1);
    }
  }

  const circuits = [...rows.values()].map((row) => {
    const byReason = missCounts.get(row.circuitUid);
    const missReasons = byReason
      ? [...byReason.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([reason, count]) =>
            count > 1 ? `${reason} ×${count}` : reason,
          )
      : [];
    const { durationSum, ...rest } = row;
    return {
      ...rest,
      missReasons,
      avgDurationMs: row.runs > 0 ? durationSum / row.runs : null,
    };
  });
  // Busiest circuits first; deterministically ordered for stable output.
  circuits.sort(
    (a, b) =>
      b.runs - a.runs ||
      b.misses - a.misses ||
      a.circuitUid.localeCompare(b.circuitUid),
  );

  const runEvents = events
    .slice(startMark)
    .filter((e): e is RunEvent => e.type === "run");
  const totalDuration = runEvents.reduce(
    (sum, e) => sum + (e.duration_ms ?? 0),
    0,
  );
  const totalInput = runEvents.reduce((sum, e) => sum + (e.input_tokens ?? 0), 0);
  const totalOutput = runEvents.reduce(
    (sum, e) => sum + (e.output_tokens ?? 0),
    0,
  );
  const totalCredits = runEvents.reduce(
    (sum, e) => sum + (e.cost_credits ?? 0),
    0,
  );

  return {
    requests,
    runs,
    misses,
    failovers,
    circuits,
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    totalCredits,
    avgDurationMs: runs > 0 ? totalDuration / runs : null,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Format a token count in human units (812k, 1.2M, 940). */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${round1(tokens / 1_000_000)}M`;
  }
  if (tokens >= 1_000) {
    return `${round1(tokens / 1_000)}k`;
  }
  return String(tokens);
}

/** Format a duration in seconds (4.2s, 1.4m). */
export function formatDuration(ms: number): string {
  if (ms >= 60_000) {
    return `${round1(ms / 60_000)}m`;
  }
  return `${round1(ms / 1_000)}s`;
}

function round1(value: number): string {
  return (Math.round(value * 10) / 10).toString();
}

/** Render the summary as text (one line per circuit), or null when empty. */
export function renderSessionSummary(summary: SessionSummary): string {
  if (summary.requests === 0 && summary.runs === 0 && summary.misses === 0) {
    return "[xrouter] session summary — no requests routed";
  }

  const lines: string[] = [
    `[xrouter] session summary — ${summary.requests} ${plural(summary.requests, "request", "requests")} routed · ${summary.runs} ${plural(summary.runs, "run", "runs")} · ${summary.misses} ${plural(summary.misses, "miss", "misses")}`,
  ];

  for (const row of summary.circuits) {
    const parts: string[] = [`${row.label} (${row.circuitUid})`];
    if (row.runs > 0) {
      parts.push(
        `${row.runs} ${plural(row.runs, "run", "runs")}`,
        `${formatTokens(row.inputTokens)} in / ${formatTokens(row.outputTokens)} out`,
        `${row.credits.toFixed(2)} cr`,
      );
      if (row.avgDurationMs !== null) {
        parts.push(`avg ${formatDuration(row.avgDurationMs)}`);
      }
      if (row.failoversIn > 0) {
        parts.push(
          `${row.failoversIn} ${plural(row.failoversIn, "failover", "failovers")} picked up`,
        );
      }
      if (row.misses > 0) {
        parts.push(
          `${row.misses} ${plural(row.misses, "miss", "misses")} (${row.missReasons.join(", ")})`,
        );
      }
    } else {
      // A circuit that only ever missed, never served.
      parts.push(
        "0 runs",
        `${row.misses} ${plural(row.misses, "miss", "misses")} (${row.missReasons.join(", ")})`,
      );
    }
    lines.push(`  ${parts.join(" · ")}`);
  }

  if (summary.runs > 0) {
    const totals: string[] = [
      `totals: ${formatTokens(summary.totalInputTokens)} in / ${formatTokens(summary.totalOutputTokens)} out`,
      `${summary.totalCredits.toFixed(2)} credits (local ledger)`,
    ];
    if (summary.avgDurationMs !== null) {
      totals.push(`avg run ${formatDuration(summary.avgDurationMs)}`);
    }
    lines.push(`  ${totals.join(" · ")}`);
  }

  return lines.join("\n");
}

/** "1 run" vs "2 runs", "1 miss" vs "2 misses". */
function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}
