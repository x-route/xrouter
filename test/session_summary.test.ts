/**
 * Tests for session_summary.ts — the exit-time view of the metrics
 * ledger: delta-only derivation, per-circuit rows (runs + misses),
 * failover counting, catalog labels with bare-uid fallback, totals,
 * and the one-line-per-circuit rendering.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveSessionSummary,
  formatDuration,
  formatTokens,
  renderSessionSummary,
} from "../src/session_summary.js";
import type { Catalog } from "../src/types.js";
import type { MetricsEvent, RunEvent, MissEvent } from "../src/metrics.js";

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
});

test("derive: empty delta yields an empty summary", () => {
  const summary = deriveSessionSummary([], 0, 0, catalog());
  assert.equal(summary.requests, 0);
  assert.equal(summary.runs, 0);
  assert.equal(summary.circuits.length, 0);
  assert.equal(summary.avgDurationMs, null);
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test("render: one line per circuit with human units, then totals", () => {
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
    "[xrouter] session summary — 3 requests routed · 3 runs · 1 miss",
  );
  assert.equal(
    lines[1],
    "  deepseek-v4/alice/model-a (c-a) · 2 runs · 810k in / 16k out · 2.60 cr · avg 4.2s",
  );
  assert.equal(
    lines[2],
    "  deepseek-v4/bob/model-b (c-b) · 1 run · 32k in / 500 out · 0.21 cr · avg 6s · 1 failover picked up · 1 miss (http_429)",
  );
  assert.equal(
    lines[3],
    "  totals: 842k in / 16.5k out · 2.81 credits (local ledger) · avg run 4.8s",
  );
});

test("render: miss-only circuit renders a 0-runs line", () => {
  const events: MetricsEvent[] = [
    missEvent({ circuit_uid: "c-ghost", reason: "connection" }),
    missEvent({ circuit_uid: "c-ghost", reason: "connection" }),
  ];
  const text = renderSessionSummary(
    deriveSessionSummary(events, 0, 1, catalog()),
  );
  assert.match(text, /c-ghost \(c-ghost\) · 0 runs · 2 misses \(connection ×2\)/);
});

test("render: aborted requests show in the header without a run row", () => {
  const events: MetricsEvent[] = [];
  const text = renderSessionSummary(
    deriveSessionSummary(events, 0, 1, catalog()),
  );
  assert.equal(
    text.split("\n")[0],
    "[xrouter] session summary — 1 request routed · 0 runs · 0 misses",
  );
  // No circuit rows, no totals line.
  assert.equal(text.split("\n").length, 1);
});

test("render: empty session is the one-liner", () => {
  const text = renderSessionSummary(
    deriveSessionSummary([], 0, 0, catalog()),
  );
  assert.equal(text, "[xrouter] session summary — no requests routed");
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
