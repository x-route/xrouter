/**
 * Tests for session_summary.ts — the exit-time view of the metrics
 * ledger: delta-only derivation, per-circuit rows (runs + misses),
 * failover counting, catalog labels with bare-uid fallback, the
 * wire-tally merge (`≈` fallback when run records carry zero tokens),
 * wallet-debit reconciliation, the table rendering contract, and the
 * optimizer block (#3811).
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveSessionSummary,
  fetchWalletDebitsSince,
  formatDuration,
  formatTokens,
  renderSessionSummary,
} from "../src/session_summary.js";
import type { Catalog } from "../src/types.js";
import type { MetricsEvent, RunEvent, MissEvent } from "../src/metrics.js";
import type { ContextOptimizerSnapshot } from "../src/context/index.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function catalog(): Catalog {
  return {
    version: 1,
    manifest_hash: "test",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      {
        id: "deepseek-v4",
        name: "DeepSeek",
        default: true,
        circuits: [
          {
            circuit_uid: "c-a",
            version_uid: "cv-a",
            version_state: "RUNNING",
            adaptor_uid: "ca-a",
            zero_data_retention: true,
            declared_countries: [],
            detected_countries: [],
            name: "model-a",
            owner_username: "alice",
            description: "",
            family_id: "deepseek-v4",
            model_id: "deepseek-v4/alice/model-a",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: true,
          },
          {
            circuit_uid: "c-b",
            version_uid: "cv-b",
            version_state: "RUNNING",
            adaptor_uid: "ca-b",
            zero_data_retention: true,
            declared_countries: [],
            detected_countries: [],
            name: "model-b",
            owner_username: "bob",
            description: "",
            family_id: "deepseek-v4",
            model_id: "deepseek-v4/bob/model-b",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: true,
          },
        ],
      },
    ],
  } as unknown as Catalog;
}

function runEvent(overrides: Partial<RunEvent>): RunEvent {
  return {
    type: "run",
    run_uid: "cr-1",
    circuit_uid: "c-a",
    circuit_name: "model-a",
    owner_username: "alice",
    caller_username: "alice",
    version_uid: "cv-a",
    status: "COMPLETED",
    created_at: "2026-12-21T00:00:00Z",
    completed_at: "2026-12-21T00:00:04Z",
    duration_ms: 4000,
    cost_credits: 0.5,
    input_tokens: 10_000,
    output_tokens: 2_000,
    family_id: "deepseek-v4",
    served_index: 0,
    ...overrides,
  };
}

function missEvent(overrides: Partial<MissEvent>): MissEvent {
  return {
    type: "miss",
    at: "2026-12-21T00:00:01Z",
    circuit_uid: "c-a",
    family_id: "deepseek-v4",
    reason: "http_429",
    request_id: null,
    ...overrides,
  };
}

function optimizerSnapshot(
  overrides: Partial<ContextOptimizerSnapshot> = {},
): ContextOptimizerSnapshot {
  return {
    name: "router",
    turns: 0,
    agentTokens: 0,
    wireTokens: 0,
    tokensSaved: 0,
    splicedTurns: 0,
    cacheStableTurns: 0,
    cacheBusts: 0,
    oneShotCalls: 0,
    historianRuns: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

test("derive: only the ledger delta counts — events before the mark are ignored", () => {
  const events: MetricsEvent[] = [
    runEvent({ run_uid: "cr-old", circuit_uid: "c-b" }),
    runEvent({ run_uid: "cr-new", input_tokens: 1000, output_tokens: 100, cost_credits: 0.1 }),
  ];
  const summary = deriveSessionSummary(events, 1, 1, catalog());
  assert.equal(summary.runs, 1);
  assert.equal(summary.totalInputTokens, 1000);
  assert.deepEqual(
    summary.circuits.map((c) => c.circuitUid),
    ["c-a"],
  );
});

test("derive: one row per serving circuit; family runs attribute to the child", () => {
  const events: MetricsEvent[] = [
    runEvent({ run_uid: "cr-1", circuit_uid: "c-a" }),
    runEvent({ run_uid: "cr-2", circuit_uid: "c-a" }),
    runEvent({ run_uid: "cr-3", circuit_uid: "c-b", served_index: 1 }),
  ];
  const summary = deriveSessionSummary(events, 0, 3, catalog());
  assert.equal(summary.runs, 3);
  assert.equal(summary.failovers, 1);
  assert.equal(summary.circuits.length, 2);
  // Busiest circuit first.
  assert.equal(summary.circuits[0].circuitUid, "c-a");
  assert.equal(summary.circuits[0].failoversIn, 0);
  assert.equal(summary.circuits[0].estTokens, false);
  assert.equal(summary.circuits[1].circuitUid, "c-b");
  assert.equal(summary.circuits[1].failoversIn, 1);
  assert.equal(summary.circuits[1].avgDurationMs, 4000);
});

test("derive: a miss-only circuit gets a 0-run row with reason counts", () => {
  const events: MetricsEvent[] = [
    runEvent({ run_uid: "cr-1", circuit_uid: "c-a" }),
    missEvent({ circuit_uid: "c-ghost", reason: "http_429" }),
    missEvent({ circuit_uid: "c-ghost", reason: "http_429" }),
    missEvent({ circuit_uid: "c-ghost", reason: "connection" }),
  ];
  const summary = deriveSessionSummary(events, 0, 2, catalog());
  assert.equal(summary.misses, 3);
  const ghost = summary.circuits.find((c) => c.circuitUid === "c-ghost");
  assert.equal(ghost?.runs, 0);
  assert.equal(ghost?.misses, 3);
  assert.equal(ghost?.avgDurationMs, null);
  // Sorted by count descending: http_429 ×2 first.
  assert.deepEqual(ghost?.missReasons, ["http_429 ×2", "connection"]);
});

test("derive: labels come from the catalog, falling back to the bare uid", () => {
  const events: MetricsEvent[] = [
    runEvent({ run_uid: "cr-1", circuit_uid: "c-a" }),
    missEvent({ circuit_uid: "c-unknown" }),
  ];
  const summary = deriveSessionSummary(events, 0, 2, catalog());
  const byUid = new Map(summary.circuits.map((c) => [c.circuitUid, c]));
  assert.equal(byUid.get("c-a")?.label, "deepseek-v4/alice/model-a");
  assert.equal(byUid.get("c-unknown")?.label, "c-unknown");
});

test("derive: totals and session-average duration", () => {
  const events: MetricsEvent[] = [
    runEvent({ run_uid: "cr-1", input_tokens: 800_000, output_tokens: 14_000, cost_credits: 2.31, duration_ms: 4000 }),
    runEvent({ run_uid: "cr-2", input_tokens: 12_000, output_tokens: 500, cost_credits: 0.21, duration_ms: 6000 }),
  ];
  const summary = deriveSessionSummary(events, 0, 2, catalog());
  assert.equal(summary.totalInputTokens, 812_000);
  assert.equal(summary.totalOutputTokens, 14_500);
  assert.ok(Math.abs(summary.totalCredits - 2.52) < 1e-9);
  assert.equal(summary.avgDurationMs, 5000);
  assert.equal(summary.estTokens, false);
  assert.equal(summary.walletBilledCredits, null);
  assert.equal(summary.optimizer, null);
  assert.equal(summary.inputOptimizer, "none");
});

test("derive: empty delta yields an empty summary", () => {
  const summary = deriveSessionSummary([], 0, 0, catalog());
  assert.equal(summary.requests, 0);
  assert.equal(summary.runs, 0);
  assert.equal(summary.circuits.length, 0);
  assert.equal(summary.avgDurationMs, null);
});

test("derive: a zero-token ledger row adopts the wire tally and is marked ≈", () => {
  // The platform's run records can come back with zero tokens (#3811);
  // the proxy counted the actual wire bytes.
  const events: MetricsEvent[] = [
    runEvent({
      run_uid: "cr-1",
      circuit_uid: "c-a",
      input_tokens: 0,
      output_tokens: 0,
      cost_credits: 0,
    }),
  ];
  const summary = deriveSessionSummary(events, 0, 1, catalog(), {
    wireTally: [
      { circuitUid: "c-a", requests: 3, inputTokens: 33_000, outputTokens: 1_400 },
    ],
    walletBilledCredits: 0.121,
    optimizerSnapshot: null,
    inputOptimizer: "none",
  });
  const row = summary.circuits.find((c) => c.circuitUid === "c-a");
  assert.equal(row?.inputTokens, 33_000);
  assert.equal(row?.outputTokens, 1_400);
  assert.equal(row?.runs, 1, "runs stay ledger-exact");
  assert.equal(row?.estTokens, true);
  assert.equal(summary.estTokens, true);
  assert.equal(summary.totalInputTokens, 33_000);
  assert.equal(summary.walletBilledCredits, 0.121);
});

test("render: effort-picker receipts list per-level counts", () => {
  const events: MetricsEvent[] = [];
  const summary = deriveSessionSummary(events, 0, 3, catalog(), {
    wireTally: [],
    walletBilledCredits: null,
    optimizerSnapshot: null,
    inputOptimizer: "none",
    reasoningCounts: { effort: { high: 3, medium: 1 }, other: 2 },
  });
  const text = renderSessionSummary(summary);
  assert.ok(
    text.includes("reasoning effort") && text.includes("high ×3"),
    `receipt line missing:\n${text}`,
  );
  assert.ok(text.includes("medium ×1"));
  assert.ok(text.includes("other keys ×2"));
});

test("render: no reasoning receipts, no line", () => {
  const events: MetricsEvent[] = [];
  const summary = deriveSessionSummary(events, 0, 0, catalog(), {
    wireTally: [],
    walletBilledCredits: null,
    optimizerSnapshot: null,
    inputOptimizer: "none",
  });
  const text = renderSessionSummary(summary);
  assert.ok(!text.includes("reasoning effort"), `unexpected line:\n${text}`);
});

test("derive: a tally-only circuit becomes a row when no run record landed", () => {
  const events: MetricsEvent[] = [];
  const summary = deriveSessionSummary(events, 0, 4, catalog(), {
    wireTally: [
      { circuitUid: "c-b", requests: 4, inputTokens: 2_100, outputTokens: 90 },
    ],
    walletBilledCredits: null,
    optimizerSnapshot: null,
    inputOptimizer: "none",
  });
  const row = summary.circuits.find((c) => c.circuitUid === "c-b");
  assert.equal(row?.runs, 4, "tally requests stand in for runs");
  assert.equal(row?.estTokens, true);
  assert.equal(row?.avgDurationMs, null);
  assert.equal(summary.runs, 0, "the ledger itself is still empty");
});

test("derive: a row with real ledger tokens is never overwritten by the tally", () => {
  const events: MetricsEvent[] = [
    runEvent({ run_uid: "cr-1", input_tokens: 1_000, output_tokens: 200 }),
  ];
  const summary = deriveSessionSummary(events, 0, 1, catalog(), {
    wireTally: [
      { circuitUid: "c-a", requests: 1, inputTokens: 999_999, outputTokens: 9_999 },
    ],
    walletBilledCredits: null,
    optimizerSnapshot: null,
    inputOptimizer: "none",
  });
  const row = summary.circuits.find((c) => c.circuitUid === "c-a");
  assert.equal(row?.inputTokens, 1_000);
  assert.equal(row?.estTokens, false);
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test("render: header, aligned table, totals, and the optimizer-off line", () => {
  const events: MetricsEvent[] = [
    runEvent({ run_uid: "cr-1", circuit_uid: "c-a", input_tokens: 800_000, output_tokens: 14_000, cost_credits: 2.1, duration_ms: 4100 }),
    runEvent({ run_uid: "cr-2", circuit_uid: "c-a", duration_ms: 4300 }),
    runEvent({ run_uid: "cr-3", circuit_uid: "c-b", served_index: 1, cost_credits: 0.21, input_tokens: 32_000, output_tokens: 500, duration_ms: 6000 }),
    missEvent({ circuit_uid: "c-b", reason: "http_429" }),
  ];
  const text = renderSessionSummary(
    deriveSessionSummary(events, 0, 3, catalog()),
  );
  const lines = text.split("\n");
  assert.equal(
    lines[0],
    "[xrouter] session summary — 3 requests routed · 3 runs · 1 miss · 1 failover",
  );

  // Column alignment: the circuit cell and each padded cell start at the
  // same offset on every data row.
  const sep1 = lines.findIndex((l) =>
    l.split("  ").every((seg) => /^─+$/.test(seg)),
  );
  assert.ok(sep1 > 0, "a separator line under the header row");
  const dataA = lines[sep1 + 1];
  assert.ok(dataA.startsWith("deepseek-v4/alice/model-a "), dataA);
  assert.ok(/\s{2}2\s{2}/.test(dataA), "runs cell present: " + dataA);
  assert.ok(dataA.includes("810k in / 16k out"));
  assert.ok(dataA.includes("2.60 cr"));
  assert.ok(dataA.endsWith("4.2s"));

  const dataB = lines[sep1 + 2];
  assert.ok(dataB.startsWith("deepseek-v4/bob/model-b "));
  assert.ok(dataB.includes("1 (+1 failover)"));
  assert.ok(dataB.includes("32k in / 500 out"));

  // Totals: the last table row, followed by the optimizer footer.
  assert.ok(text.includes("totals"), "a totals row exists");
  assert.ok(text.includes("842k in / 16.5k out"));
  assert.ok(text.includes("2.81 cr (local ledger)"), "ledger fallback cost");
  assert.ok(text.includes("avg run 4.8s"));
  assert.ok(
    text.includes(
      "context optimizer   off (xrouter config set context_optimizer router)",
    ),
    "the optimizer block is always shown",
  );
});

test("render: wallet-billed totals replace the ledger fallback", () => {
  const events: MetricsEvent[] = [
    runEvent({ input_tokens: 0, output_tokens: 0, cost_credits: 0 }),
  ];
  const text = renderSessionSummary(
    deriveSessionSummary(events, 0, 1, catalog(), {
      wireTally: [
        { circuitUid: "c-a", requests: 1, inputTokens: 20_000, outputTokens: 300 },
      ],
      walletBilledCredits: 0.0412,
      optimizerSnapshot: null,
      inputOptimizer: "none",
    }),
  );
  assert.ok(text.includes("0.041 cr billed (wallet)"));
  assert.ok(text.includes("≈20k in / ≈300 out"), "estimate markers shown");
});

test("render: the optimizer block reports the process snapshot", () => {
  const events: MetricsEvent[] = [runEvent({ input_tokens: 1_000 })];
  const text = renderSessionSummary(
    deriveSessionSummary(events, 0, 1, catalog(), {
      wireTally: [],
      walletBilledCredits: null,
      optimizerSnapshot: optimizerSnapshot({
        turns: 29,
        agentTokens: 200_000,
        wireTokens: 140_000,
        tokensSaved: 60_000,
        splicedTurns: 6,
        cacheStableTurns: 27,
        cacheBusts: 2,
        oneShotCalls: 31,
        historianRuns: 1,
      }),
      inputOptimizer: "none",
    }),
  );
  assert.ok(text.includes("router active · 29 turns"));
  assert.ok(text.includes("200k→140k wire (30% saved)"));
  assert.ok(text.includes("27 cache-stable / 2 busts"));
  assert.ok(text.includes("6 spliced"));
  assert.ok(text.includes("31 one-shot calls filtered"));
  assert.ok(text.includes("1 historian run"));
});

test("render: llmtrim active adds its own line", () => {
  const text = renderSessionSummary(
    deriveSessionSummary([runEvent({})], 0, 1, catalog(), {
      wireTally: [],
      walletBilledCredits: null,
      optimizerSnapshot: null,
      inputOptimizer: "llmtrim",
    }),
  );
  assert.ok(text.includes("input optimizer     llmtrim active"));
  assert.ok(text.includes("context optimizer   off"));
});

test("render: miss-only circuit renders a 0-runs line with reasons", () => {
  const events: MetricsEvent[] = [
    missEvent({ circuit_uid: "c-ghost", reason: "connection" }),
    missEvent({ circuit_uid: "c-ghost", reason: "connection" }),
  ];
  const text = renderSessionSummary(
    deriveSessionSummary(events, 0, 1, catalog()),
  );
  assert.match(text, /c-ghost\s{2,}0\s/);
  assert.match(text, /2 misses \(connection ×2\)/);
});

test("render: aborted requests show in the header without a run row", () => {
  const events: MetricsEvent[] = [];
  const text = renderSessionSummary(
    deriveSessionSummary(events, 0, 1, catalog()),
  );
  const lines = text.split("\n");
  assert.equal(
    lines[0],
    "[xrouter] session summary — 1 request routed · 0 runs · 0 misses",
  );
  // No circuit table, but the optimizer footer still shows (with a
  // blank line above it, per the footnote style).
  assert.equal(lines.length, 3);
  assert.equal(lines[1], "");
  assert.ok(lines[2].includes("context optimizer   off"));
});

test("render: empty session is the one-liner", () => {
  const text = renderSessionSummary(
    deriveSessionSummary([], 0, 0, catalog()),
  );
  assert.equal(text, "[xrouter] session summary — no requests routed");
});

// ---------------------------------------------------------------------------
// Wallet reconciliation
// ---------------------------------------------------------------------------

/** Mock the wallet API for one fetchWalletDebitsSince call. */
function mockWallet(pages: unknown[][]): { cleanup: () => void; urls: string[] } {
  const original = globalThis.fetch;
  const urls: string[] = [];
  let call = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    const body = pages[Math.min(call, pages.length - 1)];
    call += 1;
    return new Response(
      // The platform envelope: `{ payload, meta }` — apiGetEnvelope reads payload.
      JSON.stringify({ payload: body, status: "success" }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;
  return {
    cleanup: () => {
      globalThis.fetch = original;
    },
    urls,
  };
}

test("wallet: sums run debits created since launch and stops at old pages", async () => {
  // A FULL page (PAGE=100) whose oldest entries predate the launch
  // instant ends the scan — the wallet is newest-first, so later pages
  // can only be older still. Only the two session debits count; the
  // top-up (no run uid) and the old debits do not.
  const fullPage = [
    { credits: "0.021", circuit_run_uid: "r-new-1", created_at: "2026-12-21T00:05:00Z" },
    { credits: "0.013", circuit_run_uid: "r-new-2", created_at: "2026-12-21T00:04:30Z" },
    { credits: "50", transaction_type: "top_up", created_at: "2026-12-21T00:04:00Z" },
  ];
  for (let i = 0; i < 97; i += 1) {
    fullPage.push({
      credits: "0.4",
      circuit_run_uid: `r-old-${i}`,
      created_at: "2026-12-21T00:01:00Z",
    });
  }
  const mock = mockWallet([fullPage]);
  try {
    const billed = await fetchWalletDebitsSince(
      "https://api.test",
      "tok",
      "2026-12-21T00:04:15Z",
    );
    assert.ok(Math.abs((billed ?? 0) - 0.034) < 1e-9, `billed=${billed}`);
    assert.equal(mock.urls.length, 1, "the scan stops on the page whose tail predates launch");
  } finally {
    mock.cleanup();
  }
});

test("wallet: errors or no matches yield null (renderer falls back)", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as typeof fetch;
  try {
    const billed = await fetchWalletDebitsSince(
      "https://api.test",
      "tok",
      "2026-12-21T00:00:00Z",
    );
    assert.equal(billed, null);
  } finally {
    globalThis.fetch = original;
  }
});

// ---------------------------------------------------------------------------
// Unit formatters
// ---------------------------------------------------------------------------

test("formatTokens: human units", () => {
  assert.equal(formatTokens(940), "940");
  assert.equal(formatTokens(14_000), "14k");
  assert.equal(formatTokens(16_500), "16.5k");
  assert.equal(formatTokens(1_200_000), "1.2M");
});

test("formatDuration: seconds and minutes", () => {
  assert.equal(formatDuration(4200), "4.2s");
  assert.equal(formatDuration(90_000), "1.5m");
});
