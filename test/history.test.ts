import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  listRunRecords,
  getRunRecord,
  fetchRunFromApi,
  runsDir,
  runFilePath,
} from "../src/history.js";
import {
  appendRunRecord,
  importLegacyRuns,
  readEvents,
} from "../src/metrics.js";
import type { RunRecord, Credentials, RunCircuitInfo } from "../src/types.js";
import { withTempConfigHome } from "./helpers.js";

function makeRunRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    run_uid: "cr-test123",
    circuit_uid: "c-test",
    circuit_name: "test-circuit",
    owner_username: "alice",
    caller_username: "alice",
    version_uid: "cv-test",
    status: "COMPLETED",
    created_at: "2026-10-21T06:08:11Z",
    completed_at: "2026-10-21T06:08:14Z",
    duration_ms: 3100,
    cost_credits: 0.05,
    input_tokens: 42,
    output_tokens: 128,
    ...overrides,
  };
}

const testCreds: Credentials = {
  access_token: "mw_test",
  refresh_token: "mw_refresh",
  expires_at: 9999999999,
  token_type: "Bearer",
  user_uid: "usr-test",
  api_base: "http://localhost:8080",
};

const testCircuits: Record<string, RunCircuitInfo> = {
  "c-test": {
    circuit_name: "test-circuit",
    owner_username: "alice",
  },
};

// ---------------------------------------------------------------------------
// appendRunRecord / getRunRecord / listRunRecords (ledger-backed)
// ---------------------------------------------------------------------------

test("appendRunRecord: lands a run event in the metrics ledger", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const record = makeRunRecord();
    appendRunRecord(record, { family_id: "f-test", served_index: 0 });
    const events = readEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "run");
    const run = events[0];
    assert.equal(run.run_uid, "cr-test123");
    assert.equal(run.circuit_name, "test-circuit");
    assert.equal(run.cost_credits, 0.05);
    assert.equal(run.family_id, "f-test");
    assert.equal(run.served_index, 0);
  } finally {
    cleanup();
  }
});

test("getRunRecord: returns the record if it exists", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const record = makeRunRecord();
    appendRunRecord(record, { family_id: null, served_index: 0 });
    const fetched = getRunRecord("cr-test123");
    // Same shape as the old per-file records — no ledger envelope fields.
    assert.deepEqual(fetched, record);
  } finally {
    cleanup();
  }
});

test("getRunRecord: returns null if not found", () => {
  const { cleanup } = withTempConfigHome();
  try {
    assert.equal(getRunRecord("cr-nonexistent"), null);
  } finally {
    cleanup();
  }
});

test("listRunRecords: returns all records sorted by created_at desc", () => {
  const { cleanup } = withTempConfigHome();
  try {
    appendRunRecord(makeRunRecord({ run_uid: "cr-1", created_at: "2026-10-20T00:00:00Z" }), { family_id: null, served_index: 0 });
    appendRunRecord(makeRunRecord({ run_uid: "cr-2", created_at: "2026-10-21T00:00:00Z" }), { family_id: null, served_index: 1 });
    appendRunRecord(makeRunRecord({ run_uid: "cr-3", created_at: "2026-10-19T00:00:00Z" }), { family_id: null, served_index: 0 });

    const records = listRunRecords();
    assert.equal(records.length, 3);
    // Sorted by created_at descending.
    assert.equal(records[0].run_uid, "cr-2");
    assert.equal(records[1].run_uid, "cr-1");
    assert.equal(records[2].run_uid, "cr-3");
  } finally {
    cleanup();
  }
});

test("listRunRecords: returns empty array when nothing is recorded", () => {
  const { cleanup } = withTempConfigHome();
  try {
    assert.deepEqual(listRunRecords(), []);
  } finally {
    cleanup();
  }
});

test("legacy runs/ files import once into the ledger, history reads them identically", () => {
  const { cleanup } = withTempConfigHome();
  try {
    // Hand-write the legacy per-file format.
    fs.mkdirSync(runsDir(), { recursive: true });
    const legacy = makeRunRecord();
    fs.writeFileSync(
      runFilePath(legacy.run_uid),
      JSON.stringify(legacy, null, 2) + "\n",
    );

    const first = importLegacyRuns();
    assert.equal(first.imported, 1);
    // Idempotent: a second import skips the already-present run.
    const second = importLegacyRuns();
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 1);

    // History reads the imported run with the legacy shape.
    assert.deepEqual(getRunRecord("cr-test123"), legacy);
    assert.equal(listRunRecords().length, 1);
  } finally {
    cleanup();
  }
});

test("legacy import: corrupted files are skipped, runs/ untouched", () => {
  const { cleanup } = withTempConfigHome();
  try {
    fs.mkdirSync(runsDir(), { recursive: true });
    fs.writeFileSync(runFilePath("cr-good"), JSON.stringify(makeRunRecord({ run_uid: "cr-good" })) + "\n");
    fs.writeFileSync(runFilePath("cr-bad"), "{not json");
    const result = importLegacyRuns();
    assert.equal(result.imported, 1);
    assert.ok(fs.existsSync(runFilePath("cr-bad")));
    assert.equal(getRunRecord("cr-good")?.run_uid, "cr-good");
    assert.equal(getRunRecord("cr-bad"), null);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// fetchRunFromApi
// ---------------------------------------------------------------------------

test("fetchRunFromApi: fetches and maps a completed run", async () => {
  const { cleanup } = withTempConfigHome();
  try {
    const mockRun = {
      uid: "cr-abc",
      circuit_uid: "c-test",
      circuit_version_uid: "cv-test",
      user_uid: "usr-test",
      state: "COMPLETED",
      created_at: "2026-10-21T06:08:11Z",
      ended_at: "2026-10-21T06:08:14Z",
      result_blob: {
        billing_entries: [
          {
            cost: 0.05,
            total_input_tokens: 42,
            total_output_tokens: 128,
          },
        ],
        performance_reports: {
          chat_completion_response: {
            time_taken: 3100,
          },
        },
      },
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      assert.equal(new URL(url).pathname, "/api/circuit-runs/cr-abc");
      return new Response(JSON.stringify({ payload: mockRun }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const record = await fetchRunFromApi(
        "cr-abc",
        testCreds,
        testCircuits,
        "alice",
      );
      assert.ok(record);
      assert.equal(record.run_uid, "cr-abc");
      assert.equal(record.circuit_name, "test-circuit");
      assert.equal(record.owner_username, "alice");
      assert.equal(record.caller_username, "alice");
      assert.equal(record.status, "COMPLETED");
      assert.equal(record.cost_credits, 0.05);
      assert.equal(record.input_tokens, 42);
      assert.equal(record.output_tokens, 128);
      assert.equal(record.duration_ms, 3100);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    cleanup();
  }
});

test("fetchRunFromApi: retries when run is not terminal", async () => {
  const { cleanup } = withTempConfigHome();
  try {
    let callCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      callCount++;
      const state = callCount < 3 ? "PROVISIONED" : "COMPLETED";
      return new Response(
        JSON.stringify({
          payload: {
            uid: "cr-abc",
            circuit_uid: "c-test",
            circuit_version_uid: "cv-test",
            state,
            created_at: "2026-10-21T06:08:11Z",
            ended_at: "2026-10-21T06:08:14Z",
            result_blob: null,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const record = await fetchRunFromApi(
        "cr-abc",
        testCreds,
        testCircuits,
        "alice",
      );
      assert.ok(record);
      assert.equal(record.status, "COMPLETED");
      assert.ok(callCount >= 3, "should have retried at least 3 times");
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    cleanup();
  }
});

test("fetchRunFromApi: returns null on API error", async () => {
  const { cleanup } = withTempConfigHome();
  try {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    try {
      const record = await fetchRunFromApi(
        "cr-abc",
        testCreds,
        testCircuits,
        "alice",
      );
      assert.equal(record, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    cleanup();
  }
});
