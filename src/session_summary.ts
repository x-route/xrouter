/**
 * Session summary — the derived, session-scoped view of the metrics
 * ledger, printed once to stderr as a fixed-width table when the agent
 * exits.
 *
 * Everything durable comes from the ledger delta (events appended after
 * a start mark captured at launch): one row per serving circuit uid,
 * labeled with the circuit's `model_id` (`family/owner/name`). Three
 * ephemeral inputs ride alongside (#3811):
 *
 * - the proxy's wire tally — per-circuit requests plus approximate
 *   in/out tokens counted on the actual wire bytes (the platform's run
 *   records can carry zero tokens; the bytes were still forwarded),
 * - the wallet-debit delta since launch — the session's true billed
 *   cost, because every billed run lands in the wallet even when the
 *   run record's cost field does not,
 * - the context optimizer's process snapshot — turns, splices, cache
 *   stability, filtered one-shot calls, historian runs.
 *
 * Rows derived from the ledger are exact; tally-derived numbers carry
 * `≈`. No new persistent state anywhere.
 *
 * @module
 */

import type { Catalog, InputOptimizerName } from "./types.js";
import type { MetricsEvent, RunEvent, MissEvent } from "./metrics.js";
import type { ContextOptimizerSnapshot } from "./context/index.js";
import { getWalletTransactions } from "./api.js";
import type { ApiWalletTransaction } from "./api.js";

/** One circuit's row in the summary (runs and misses combined). */
export interface SessionCircuitRow {
  circuitUid: string;
  /** `family/owner/name` from the catalog, else the bare uid. */
  label: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  /** Whether the token numbers are wire-byte estimates (`≈`). */
  estTokens: boolean;
  credits: number;
  /** Mean duration over completed runs; null when the circuit never served. */
  avgDurationMs: number | null;
  /** Runs where this circuit picked up after another candidate failed. */
  failoversIn: number;
  misses: number;
  /** Formatted reasons with counts, e.g. `"http_429 ×2"`. */
  missReasons: string[];
}

/** One circuit's wire tally as counted by the proxy (#3811). */
export interface WireTallyRow {
  circuitUid: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** The ephemeral, per-process inputs alongside the ledger delta. */
export interface SessionSummaryExtras {
  /** The proxy's per-circuit wire tally (approx tokens from bytes/4). */
  wireTally: WireTallyRow[];
  /** Debits summed from the wallet since launch; null when unavailable. */
  walletBilledCredits: number | null;
  /** Process snapshot of the router context optimizer; null when off. */
  optimizerSnapshot: ContextOptimizerSnapshot | null;
  /** The configured input optimizer (shown when the context one is off). */
  inputOptimizer: InputOptimizerName | "none";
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
  /** Whether the totals carry `≈` (tally-derived) token numbers. */
  estTokens: boolean;
  totalCredits: number;
  /** True session cost from wallet debits; null when unavailable. */
  walletBilledCredits: number | null;
  avgDurationMs: number | null;
  optimizer: SessionSummaryExtras["optimizerSnapshot"];
  inputOptimizer: InputOptimizerName | "none";
}

// ---------------------------------------------------------------------------
// Wallet reconciliation
// ---------------------------------------------------------------------------

/**
 * Sum this session's wallet debit transactions (created at or after the
 * launch instant). Bounded: the wallet is newest-first, so a page whose
 * oldest transaction predates the session is the end of the scan.
 * Returns null when nothing matched (or the wallet errored) so the
 * renderer can fall back to the ledger total.
 */
export async function fetchWalletDebitsSince(
  apiBase: string,
  token: string,
  sinceIso: string,
): Promise<number | null> {
  const PAGE = 100;
  const MAX_PAGES = 3;
  let billed = 0;
  let matched = 0;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    let transactions: ApiWalletTransaction[];
    try {
      const result = await getWalletTransactions(apiBase, token, {
        page,
        limit: PAGE,
      });
      transactions = result.transactions;
    } catch {
      break;
    }
    if (transactions.length === 0) break;
    for (const tx of transactions) {
      if (!tx.circuit_run_uid) continue;
      if (tx.created_at && tx.created_at < sinceIso) continue;
      billed += Math.abs(Number(tx.credits ?? 0));
      matched += 1;
    }
    const oldest = transactions[transactions.length - 1];
    if (transactions.length < PAGE) break;
    if (oldest?.created_at && oldest.created_at < sinceIso) break;
  }
  return matched > 0 ? billed : null;
}

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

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
  extras?: SessionSummaryExtras,
): SessionSummary {
  const labelOf = (uid: string): string => {
    const circuit = catalog.families
      .flatMap((f) => f.circuits)
      .find((c) => c.circuit_uid === uid);
    return circuit?.model_id ?? uid;
  };

  const rows = new Map<
    string,
    SessionCircuitRow & { durationSum: number; ledgerRuns: number }
  >();
  const rowOf = (
    uid: string,
  ): SessionCircuitRow & { durationSum: number; ledgerRuns: number } => {
    let row = rows.get(uid);
    if (!row) {
      row = {
        circuitUid: uid,
        label: labelOf(uid),
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
        estTokens: false,
        credits: 0,
        avgDurationMs: null,
        failoversIn: 0,
        misses: 0,
        missReasons: [],
        durationSum: 0,
        ledgerRuns: 0,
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
      row.ledgerRuns++;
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

  // Wire-tally merge (#3811): the proxy counted the actual bytes.
  // - a ledger row with zero tokens adopts the tally (mark `≈`): the
  //   runs were real, and the bytes are the best token truth we have;
  // - a tally-only circuit (its run records never landed) becomes a
  //   row of its own with `≈` tokens and tally-request "runs".
  let anyEst = false;
  if (extras?.wireTally) {
    for (const tally of extras.wireTally) {
      const row = rows.get(tally.circuitUid);
      if (row) {
        if (
          row.inputTokens === 0 &&
          row.outputTokens === 0 &&
          (tally.inputTokens > 0 || tally.outputTokens > 0)
        ) {
          row.inputTokens = tally.inputTokens;
          row.outputTokens = tally.outputTokens;
          row.estTokens = true;
          anyEst = true;
        }
      } else if (tally.requests > 0 || tally.inputTokens > 0) {
        const fresh = rowOf(tally.circuitUid);
        fresh.runs = tally.requests;
        fresh.inputTokens = tally.inputTokens;
        fresh.outputTokens = tally.outputTokens;
        fresh.estTokens = true;
        anyEst = true;
      }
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
    const { durationSum, ledgerRuns, ...rest } = row;
    void durationSum;
    return {
      ...rest,
      missReasons,
      // Duration truth exists only for ledger runs; a tally-only row has
      // no durations at all (none — not zero).
      avgDurationMs: ledgerRuns > 0 ? durationSum / ledgerRuns : null,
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
  const totalInput = circuits.reduce((sum, r) => sum + r.inputTokens, 0);
  const totalOutput = circuits.reduce((sum, r) => sum + r.outputTokens, 0);
  const totalCredits = circuits.reduce((sum, r) => sum + r.credits, 0);

  return {
    requests,
    runs,
    misses,
    failovers,
    circuits,
    totalInputTokens: totalInput,
    totalOutputTokens: totalOutput,
    estTokens: anyEst,
    totalCredits,
    walletBilledCredits: extras?.walletBilledCredits ?? null,
    avgDurationMs: runs > 0 ? totalDuration / runs : null,
    optimizer: extras?.optimizerSnapshot ?? null,
    inputOptimizer: extras?.inputOptimizer ?? "none",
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

/** "1 run" vs "2 runs", "1 miss" vs "2 misses". */
function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

/** Render one padded table row; `pad` aligns every cell but the last. */
function tableRow(cells: Array<[string, "left" | "right"]>): string {
  // Caller computes widths and passes pre-padded cells; this helper
  // strips trailing whitespace for clean piped output.
  return cells.map(([c]) => c).join("  ").replace(/\s+$/, "");
}

/**
 * Render the summary as a fixed-width table, or null when empty.
 * Ledger rows are exact; tally-derived cells carry `≈`.
 */
export function renderSessionSummary(summary: SessionSummary): string {
  if (summary.requests === 0 && summary.runs === 0 && summary.misses === 0) {
    return "[xrouter] session summary — no requests routed";
  }

  const lines: string[] = [];

  const headerParts = [
    `${summary.requests} ${plural(summary.requests, "request", "requests")} routed`,
    `${summary.runs} ${plural(summary.runs, "run", "runs")}`,
    `${summary.misses} ${plural(summary.misses, "miss", "misses")}`,
  ];
  if (summary.failovers > 0) {
    headerParts.push(
      `${summary.failovers} ${plural(summary.failovers, "failover", "failovers")}`,
    );
  }
  lines.push(`[xrouter] session summary — ${headerParts.join(" · ")}`);

  // Table: Circuit | Runs | Tokens in/out | Cost | Avg — with ⇥ widths
  // computed from the rendered cells themselves (no terminal queries;
  // piped stderr stays diffable).
  type Cols = {
    circuit: string;
    runs: string;
    tokens: string;
    cost: string;
    avg: string;
  };
  const body: Cols[] = summary.circuits.map((row) => {
    const est = row.estTokens ? "≈" : "";
    const tokens =
      row.runs > 0
        ? `${est}${formatTokens(row.inputTokens)} in / ${est}${formatTokens(row.outputTokens)} out`
        : "—";
    return {
      circuit: row.label,
      runs:
        row.runs > 0
          ? `${row.runs}${row.failoversIn > 0 ? ` (+${row.failoversIn} failover)` : ""}`
          : "0",
      tokens,
      cost:
        row.runs > 0
          ? row.credits > 0
            ? `${row.credits.toFixed(2)} cr`
            : "—"
          : "—",
      avg:
        row.avgDurationMs !== null
          ? formatDuration(row.avgDurationMs)
          : "—",
    };
  });

  if (body.length > 0) {
    const header: Cols = {
      circuit: "Circuit",
      runs: "Runs",
      tokens: "Tokens (in/out)",
      cost: "Cost",
      avg: "Avg",
    };
    const widths = (key: keyof Cols): number =>
      Math.max(header[key].length, ...body.map((r) => r[key].length));
    const wCircuit = widths("circuit");
    const wRuns = widths("runs");
    const wTokens = widths("tokens");
    const wCost = widths("cost");

    const pad = (s: string, w: number): string =>
      s.length >= w ? s : s + " ".repeat(w - s.length);
    const rpad = (s: string, w: number): string =>
      s.length >= w ? s : " ".repeat(w - s.length) + s;

    lines.push("");
    lines.push(
      tableRow([
        [pad(header.circuit, wCircuit), "left"],
        [rpad(header.runs, wRuns), "right"],
        [rpad(header.tokens, wTokens), "right"],
        [rpad(header.cost, wCost), "right"],
        [header.avg, "left"],
      ]),
    );
    lines.push(
      [wCircuit, wRuns, wTokens, wCost]
        .map((w) => "─".repeat(w))
        .join("  "),
    );
    for (let i = 0; i < body.length; i += 1) {
      const row = body[i];
      const source = summary.circuits[i];
      lines.push(
        tableRow([
          [pad(row.circuit, wCircuit), "left"],
          [rpad(row.runs, wRuns), "right"],
          [rpad(row.tokens, wTokens), "right"],
          [rpad(row.cost, wCost), "right"],
          [row.avg, "left"],
        ]),
      );
      if (source.runs === 0 && source.misses > 0) {
        lines.push(
          `  ${source.misses} ${plural(source.misses, "miss", "misses")} (${source.missReasons.join(", ")})`,
        );
      }
    }

    // Totals.
    const est = summary.estTokens ? "≈" : "";
    const totalsTokens = `${est}${formatTokens(summary.totalInputTokens)} in / ${est}${formatTokens(summary.totalOutputTokens)} out`;
    const totalsCost =
      summary.walletBilledCredits !== null
        ? `${summary.walletBilledCredits.toFixed(3)} cr billed (wallet)`
        : `${summary.totalCredits.toFixed(2)} cr (local ledger)`;
    lines.push(
      [wCircuit, wRuns, wTokens, wCost]
        .map((w) => "─".repeat(w))
        .join("  "),
    );
    const totalsCells: Array<[string, "left" | "right"]> = [
      [pad("totals", wCircuit), "left"],
      [rpad(String(summary.runs), wRuns), "right"],
      [rpad(totalsTokens, wTokens), "right"],
      [rpad(totalsCost, wCost), "right"],
    ];
    if (summary.avgDurationMs !== null) {
      totalsCells.push([`avg run ${formatDuration(summary.avgDurationMs)}`, "left"]);
    }
    lines.push(tableRow(totalsCells));
  }

  // The optimizer block — always shown, so the feature stays discoverable.
  lines.push("");
  if (summary.optimizer) {
    const o = summary.optimizer;
    const tokensSaved = Math.max(0, o.agentTokens - o.wireTokens);
    const savedPct =
      o.agentTokens > 0
        ? ` (${((tokensSaved / o.agentTokens) * 100).toFixed(0)}% saved)`
        : "";
    lines.push(
      `  context optimizer   ${o.name} active · ${o.turns} ${plural(o.turns, "turn", "turns")}` +
        (o.agentTokens > 0 || o.wireTokens > 0
          ? ` · ${formatTokens(o.agentTokens)}→${formatTokens(o.wireTokens)} wire${savedPct}`
          : ""),
    );
    const detail: string[] = [];
    if (o.turns > 0) {
      detail.push(`${o.cacheStableTurns} cache-stable / ${o.cacheBusts} bust${o.cacheBusts === 1 ? "" : "s"}`);
    }
    if (o.splicedTurns > 0) detail.push(`${o.splicedTurns} spliced`);
    if (o.oneShotCalls > 0) {
      detail.push(`${o.oneShotCalls} one-shot ${plural(o.oneShotCalls, "call", "calls")} filtered`);
    }
    if (o.historianRuns > 0) {
      detail.push(`${o.historianRuns} historian ${plural(o.historianRuns, "run", "runs")}`);
    }
    if (detail.length > 0) {
      lines.push(`                      ${detail.join(" · ")}`);
    }
  } else if (summary.inputOptimizer === "llmtrim") {
    lines.push("  input optimizer     llmtrim active");
    lines.push("  context optimizer   off (xrouter config set context_optimizer router)");
  } else {
    lines.push("  context optimizer   off (xrouter config set context_optimizer router)");
  }

  return lines.join("\n");
}
