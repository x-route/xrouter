/**
 * Tests for metrics.ts — the event ledger: appends, torn-tail reads,
 * derived views (totals, usage profile, circuit health, benching), and
 * the idempotent legacy import.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import {
  appendMiss,
  appendRunRecord,
  circuitHealth,
  eventsPath,
  healthSnapshot,
  importLegacyRuns,
  isBenched,
  metricsDir,
  perCircuit,
  readEvents,
  totals,
  usageProfile,
  type MetricsEvent,
  type RunEvent,
} from "../src/metrics.js";
import type { RunRecord } from "../src/types.js";
import { withTempConfigHome } from "./helpers.js";

function makeRunRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    run_uid: "cr-test",
    circuit_uid: "c-test",
    circuit_name: "test-circuit",
    owner_username: "alice",
    caller_username: "alice",
    version_uid: "cv-test",
    status: "COMPLETED",
    created_at: "2026-12-21T00:00:00Z",
    completed_at: "2026-12-21T00:00:03Z",
    duration_ms: 3000,
    cost_credits: 0.05,
    input_tokens: 1000,
    output_tokens: 200,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Ledger mechanics
// ---------------------------------------------------------------------------

test("ledger: appends produce valid JSONL and read back round-trip", () => {
  const { cleanup } = withTempConfigHome();
  try {
    appendRunRecord(makeRunRecord(), { family_id: "f-a", served_index: 0 });
    appendMiss({ circuit_uid: "c-x", family_id: "f-a", reason: "http_429" });
    const events = readEvents();
    assert.equal(events.length, 2);
    assert.equal(events[0].type, "run");
    assert.equal(events[1].type, "miss");
    const miss = events[1];
    assert.equal(miss.circuit_uid, "c-x");
    assert.equal(miss.reason, "http_429");
    assert.equal(miss.family_id, "f-a");
    // Ledger file lives under <configHome>/metrics/events.jsonl.
    assert.ok(fs.existsSync(eventsPath()));
    assert.ok(eventsPath().startsWith(metricsDir()));
  } finally {
    cleanup();
  }
});

test("ledger: torn final line and empty lines are tolerated", () => {
  const { cleanup } = withTempConfigHome();
  try {
    appendRunRecord(makeRunRecord(), { family_id: null, served_index: 0 });
    fs.appendFileSync(eventsPath(), '{"type":"miss","at":"x'); // torn tail
    fs.appendFileSync(eventsPath(), "\n\n"); // blank lines
    const events = readEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "run");
  } finally {
    cleanup();
  }
});

test("ledger: missing file reads as empty", () => {
  const { cleanup } = withTempConfigHome();
  try {
    assert.deepEqual(readEvents(), []);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Totals + usage profile
// ---------------------------------------------------------------------------

test("totals: counts runs, misses, credits, and tokens", () => {
  const { cleanup } = withTempConfigHome();
  try {
    appendRunRecord(
      makeRunRecord({ cost_credits: 0.5, input_tokens: 100, output_tokens: 20 }),
      { family_id: "f-a", served_index: 0 },
    );
    appendRunRecord(
      makeRunRecord({
        run_uid: "cr-2",
        cost_credits: null,
        input_tokens: null,
        output_tokens: null,
      }),
      { family_id: "f-a", served_index: 2 },
    );
    appendMiss({ circuit_uid: "c-x", reason: "connection" });
    appendMiss({ circuit_uid: "c-y", reason: "http_5xx" });
    const summary = totals();
    assert.equal(summary.runs, 2);
    assert.equal(summary.misses, 2);
    assert.equal(summary.totalCreditsSpent, 0.5);
    assert.equal(summary.totalInputTokens, 100);
    assert.equal(summary.totalOutputTokens, 20);
  } finally {
    cleanup();
  }
});

test("usageProfile: null tokens are skipped, newest samples win the cap", () => {
  const { cleanup } = withTempConfigHome();
  try {
    // 3 usable old runs, 2 unusable, 2 usable new runs; cap at 5.
    for (let i = 0; i < 3; i++) {
      appendRunRecord(
        makeRunRecord({
          run_uid: `cr-old-${i}`,
          created_at: `2026-12-10T00:00:0${i}Z`,
          input_tokens: 1000,
          output_tokens: 1000,
        }),
        { family_id: null, served_index: 0 },
      );
    }
    appendRunRecord(
      makeRunRecord({
        run_uid: "cr-null",
        created_at: "2026-12-15T00:00:00Z",
        input_tokens: null,
        output_tokens: null,
      }),
      { family_id: null, served_index: 0 },
    );
    for (let i = 0; i < 2; i++) {
      appendRunRecord(
        makeRunRecord({
          run_uid: `cr-new-${i}`,
          created_at: `2026-12-20T00:00:0${i}Z`,
          input_tokens: 100,
          output_tokens: 10,
        }),
        { family_id: null, served_index: 0 },
      );
    }
    const profile = usageProfile(undefined, { maxSamples: 4 });
    assert.ok(profile);
    // Usable samples in append order: [old0, old1, old2, new0, new1]
    // (the null-token run is skipped). The newest 4 are kept:
    // [old1, old2, new0, new1].
    assert.equal(profile.samples, 4);
    assert.equal(
      profile.avgInputTokens,
      Math.round((1000 + 1000 + 100 + 100) / 4),
    );
    assert.equal(
      profile.avgOutputTokens,
      Math.round((1000 + 1000 + 10 + 10) / 4),
    );
  } finally {
    cleanup();
  }
});

test("usageProfile: empty ledger returns null", () => {
  const { cleanup } = withTempConfigHome();
  try {
    assert.equal(usageProfile(), null);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Circuit health + derived benching
// ---------------------------------------------------------------------------

test("bench: three consecutive recent misses bench a circuit, durably", () => {
  const { cleanup } = withTempConfigHome();
  try {
    for (let i = 0; i < 3; i++) {
      appendMiss({ circuit_uid: "c-flaky", reason: "http_5xx" });
    }
    // Every isBenched call re-reads the ledger — a "fresh instance" over
    // the same config home derives the same bench.
    assert.equal(isBenched("c-flaky"), true);
    assert.equal(isBenched("c-other"), false);
    const health = circuitHealth("c-flaky");
    assert.equal(health.consecutiveMisses, 3);
    assert.equal(health.totalMisses, 3);
  } finally {
    cleanup();
  }
});

test("bench: a success in the tail clears the bench", () => {
  const { cleanup } = withTempConfigHome();
  try {
    for (let i = 0; i < 3; i++) {
      appendMiss({ circuit_uid: "c-flaky", reason: "http_429" });
    }
    appendRunRecord(makeRunRecord({ circuit_uid: "c-flaky" }), {
      family_id: null,
      served_index: 0,
    });
    assert.equal(isBenched("c-flaky"), false);
    assert.equal(circuitHealth("c-flaky").consecutiveMisses, 0);
  } finally {
    cleanup();
  }
});

test("bench: stale misses outside the cooldown do not bench", () => {
  // Derived purely from event data — no ledger files needed.
  const events: MetricsEvent[] = [
    {
      type: "miss",
      at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      circuit_uid: "c-old",
      family_id: null,
      reason: "http_5xx",
      request_id: null,
    },
  ];
  for (let i = 0; i < 2; i++) {
    events.push({
      type: "miss",
      at: new Date(Date.now() - 9 * 60 * 1000).toISOString(),
      circuit_uid: "c-old",
      family_id: null,
      reason: "http_5xx",
      request_id: null,
    });
  }
  assert.equal(isBenched("c-old", events), false);
});

test("healthSnapshot + perCircuit: roll up every circuit in the ledger", () => {
  const { cleanup } = withTempConfigHome();
  try {
    appendRunRecord(
      makeRunRecord({ circuit_uid: "c-a", run_uid: "cr-a1" }),
      { family_id: "f-a", served_index: 0 },
    );
    appendRunRecord(
      makeRunRecord({ circuit_uid: "c-a", run_uid: "cr-a2" }),
      { family_id: "f-a", served_index: 0 },
    );
    appendMiss({ circuit_uid: "c-b", family_id: "f-b", reason: "sse_error" });

    const snapshot = healthSnapshot();
    assert.equal(snapshot["c-a"].totalRuns, 2);
    assert.equal(snapshot["c-b"].totalMisses, 1);

    const rows = perCircuit();
    assert.equal(rows.length, 2);
    const busiest = rows[0];
    assert.equal(busiest.circuit_uid, "c-a");
    assert.equal(busiest.runs, 2);
    const rowB = rows.find((r) => r.circuit_uid === "c-b");
    assert.equal(rowB?.misses, 1);
    assert.equal(rowB?.family_id, "f-b");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// run_uid helpers for ledger-built events
// ---------------------------------------------------------------------------

test("metrics module: RunEvent carries the full run record", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const record = makeRunRecord();
    appendRunRecord(record, { family_id: "f-z", served_index: 3 });
    const event = readEvents()[0] as RunEvent;
    assert.equal(event.circuit_name, record.circuit_name);
    assert.equal(event.owner_username, record.owner_username);
    assert.equal(event.version_uid, record.version_uid);
    assert.equal(event.served_index, 3);
    assert.equal(event.family_id, "f-z");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Legacy import (fixture-based; see history.test.ts for read parity)
// ---------------------------------------------------------------------------

test("importLegacyRuns: no runs/ dir is a no-op", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const result = importLegacyRuns();
    assert.equal(result.imported, 0);
    assert.equal(result.skipped, 0);
  } finally {
    cleanup();
  }
});
