/**
 * Tests for optimize.ts — the offline AI advisor: judge selection, the
 * structured-output call, SSE/JSON collection, and the validation gauntlet
 * (enum, catalog membership, prefer_zdr, preferred_country).
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildAdvisorPayload,
  buildPrompt,
  collectCompletion,
  extractJson,
  runOptimize,
  selectJudge,
  validateSuggestion,
  type AdvisorContext,
} from "../src/optimize.js";
import type { Catalog, CatalogCircuit } from "../src/types.js";
import type { MetricsEvent, RunEvent } from "../src/metrics.js";
import type { RunRecord } from "../src/types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function circuit(overrides: Partial<CatalogCircuit>): CatalogCircuit {
  return {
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
    pricing: {
      input_per_token: 0.000001,
      output_per_token: 0.000002,
      cache_read_per_token: null,
    },
    stats: {
      runs: 10,
      errors: 0,
      avg_response_time_ms: 1000,
      avg_tokens_per_sec: 50,
      error_rate: 0,
      availability_3d: 100,
      availability_status: "green",
      avg_spend_per_run: 0.1,
    },
    available: true,
    ...overrides,
  };
}

function makeCatalog(): Catalog {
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
          circuit({
            circuit_uid: "c-cheap",
            adaptor_uid: "ca-cheap",
            model_id: "deepseek-v4/alice/cheap",
            zero_data_retention: true,
            declared_countries: ["DE"],
            pricing: {
              input_per_token: 0.000001,
              output_per_token: 0.000001,
              cache_read_per_token: null,
            },
          }),
          circuit({
            circuit_uid: "c-exp",
            adaptor_uid: "ca-exp",
            model_id: "deepseek-v4/alice/exp",
            zero_data_retention: false,
            detected_countries: ["US"],
            pricing: {
              input_per_token: 0.00001,
              output_per_token: 0.00001,
              cache_read_per_token: null,
            },
          }),
          circuit({
            circuit_uid: "c-red",
            adaptor_uid: "ca-red",
            model_id: "deepseek-v4/alice/red",
            pricing: {
              input_per_token: 0.0000001,
              output_per_token: 0.0000001,
              cache_read_per_token: null,
            },
            stats: {
              runs: 10,
              errors: 9,
              avg_response_time_ms: 100,
              avg_tokens_per_sec: 500,
              error_rate: 0.9,
              availability_3d: 40,
              availability_status: "red",
              avg_spend_per_run: 0.01,
            },
          }),
        ],
      },
      {
        id: "gpt-x",
        name: "GPT X",
        circuits: [
          circuit({
            circuit_uid: "c-gpt",
            adaptor_uid: "ca-gpt",
            family_id: "gpt-x",
            model_id: "gpt-x/alice/gpt",
          }),
        ],
      },
    ],
  };
}

function makeRunEvent(
  circuitUid: string,
  familyId: string,
  overrides: Partial<RunRecord> = {},
): RunEvent {
  return {
    type: "run",
    run_uid: `cr-${circuitUid}`,
    circuit_uid: circuitUid,
    circuit_name: "x",
    owner_username: "alice",
    caller_username: "alice",
    version_uid: "cv-x",
    status: "COMPLETED",
    created_at: "2026-12-21T00:00:00Z",
    completed_at: "2026-12-21T00:00:03Z",
    duration_ms: 3000,
    cost_credits: 0.05,
    input_tokens: 1000,
    output_tokens: 200,
    family_id: familyId,
    served_index: 0,
    ...overrides,
  };
}

function makeContext(
  overrides: Partial<AdvisorContext> = {},
): AdvisorContext {
  return {
    catalog: makeCatalog(),
    token: "tok",
    apiBase: "https://api.test",
    current: {
      routing_strategy: "optimal",
      default_circuit: "",
      prefer_zdr: true,
      preferred_country: "any",
    },
    events: [],
    ...overrides,
  };
}

/** Build an SSE Response whose completion text is `content`. */
function sseResponse(content: string): Response {
  const parts = [`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`, "data: [DONE]", ""];
  return new Response(parts.join("\n\n"), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function jsonResponse(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

// ---------------------------------------------------------------------------
// Judge selection
// ---------------------------------------------------------------------------

test("selectJudge: cheapest healthy member of the most-used family", () => {
  const events: MetricsEvent[] = [
    makeRunEvent("c-gpt", "gpt-x"),
    makeRunEvent("c-gpt", "gpt-x"),
  ];
  const judge = selectJudge(makeCatalog(), events, null);
  assert.equal(judge?.circuit_uid, "c-gpt");
});

test("selectJudge: no usage falls back to the default family, red circuits skipped", () => {
  const judge = selectJudge(makeCatalog(), [], null);
  assert.equal(judge?.circuit_uid, "c-cheap");
});

test("selectJudge: benched circuits are skipped", () => {
  // Three consecutive recent misses bench c-cheap.
  const now = new Date().toISOString();
  const misses: MetricsEvent[] = [
    { type: "miss", at: now, circuit_uid: "c-cheap", family_id: "deepseek-v4", reason: "http_5xx", request_id: null },
    { type: "miss", at: now, circuit_uid: "c-cheap", family_id: "deepseek-v4", reason: "http_5xx", request_id: null },
    { type: "miss", at: now, circuit_uid: "c-cheap", family_id: "deepseek-v4", reason: "http_5xx", request_id: null },
  ];
  const judge = selectJudge(makeCatalog(), misses, null);
  assert.equal(judge?.circuit_uid, "c-exp");
});

// ---------------------------------------------------------------------------
// Payload + prompt
// ---------------------------------------------------------------------------

test("buildAdvisorPayload: carries config, profile, and per-circuit rows", () => {
  const events: MetricsEvent[] = [makeRunEvent("c-gpt", "gpt-x")];
  const payload = buildAdvisorPayload(makeCatalog(), events, {
    routing_strategy: "optimal",
    default_circuit: "",
    prefer_zdr: true,
    preferred_country: "DE",
  });
  assert.equal(
    (payload.current_config as Record<string, unknown> | undefined)
      ?.preferred_country,
    "DE",
  );
  const rows = payload.candidate_circuits as Array<Record<string, unknown>>;
  const cheap = rows.find((r) => r.circuit_uid === "c-cheap");
  assert.deepEqual(cheap?.declared_countries, ["DE"]);
  assert.equal(cheap?.zdr, true);
  // Degraded (red) circuits stay in the candidate list — they are real
  // failover candidates, and the judge sees their error rate.
  const red = rows.find((r) => r.circuit_uid === "c-red");
  assert.equal(red?.error_rate, 0.9);
});

test("buildPrompt: asks for strict JSON and names the rules", () => {
  const prompt = buildPrompt({ current_config: {} });
  assert.match(prompt, /strict JSON/);
  assert.match(prompt, /prefer_zdr/);
  assert.match(prompt, /preferred_country/);
});

// ---------------------------------------------------------------------------
// SSE / JSON collection + JSON extraction
// ---------------------------------------------------------------------------

function sseChunk(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`;
}

test("collectCompletion: assembles SSE deltas and plain JSON bodies", () => {
  const sse = [
    sseChunk('{"suggested'),
    sseChunk('_routing_strategy": "optimal"}'),
    "data: [DONE]",
    "",
  ].join("\n");
  assert.equal(
    collectCompletion(sse, true),
    '{"suggested_routing_strategy": "optimal"}',
  );
  assert.equal(
    collectCompletion('{"choices":[{"message":{"content":"hi"}}]}', false),
    "hi",
  );
});

test("extractJson: tolerates fences and surrounding prose", () => {
  assert.deepEqual(
    extractJson('```json\n{"a":1}\n```'),
    { a: 1 },
  );
  assert.deepEqual(extractJson('Sure!\nHere: {"a": 1} hope it helps'), { a: 1 });
  assert.equal(extractJson("no json here"), null);
  assert.equal(extractJson("{broken"), null);
});

// ---------------------------------------------------------------------------
// runOptimize end-to-end (fetch injected)
// ---------------------------------------------------------------------------

test("runOptimize: valid SSE suggestion round-trips", async () => {
  let seenUrl = "";
  const ctx = makeContext({
    fetchImpl: (async (url: RequestInfo | URL) => {
      seenUrl = String(url);
      return sseResponse(
        '{"suggested_routing_strategy": "cheapest", "suggested_default_circuit": "c-cheap", "rationale": "You are input-heavy; c-cheap is cheapest."}',
      );
    }) as typeof fetch,
  });
  const result = await runOptimize(ctx);
  assert.equal(result.error, null);
  assert.equal(result.strategy, "cheapest");
  assert.equal(result.circuitUid, "c-cheap");
  assert.match(result.rationale ?? "", /input-heavy/);
  // The call went to the judge circuit's adaptor.
  assert.match(seenUrl, /\/api\/circuit-adaptors\/ca-cheap\//);
});

test("runOptimize: fenced JSON body parses; pinned judge honored", async () => {
  const ctx = makeContext({
    fetchImpl: (async () =>
      jsonResponse(
        '```json\n{"suggested_routing_strategy": "fastest", "suggested_default_circuit": null, "rationale": "Keep it."}\n```',
      )) as typeof fetch,
  });
  const result = await runOptimize(ctx, { judgeUid: "c-exp" });
  assert.equal(result.error, null);
  assert.equal(result.judgeUid, "c-exp");
  assert.equal(result.strategy, "fastest");
  assert.equal(result.circuitUid, null);
});

test("runOptimize: malformed judge output refuses and errors", async () => {
  const ctx = makeContext({
    fetchImpl: (async () => sseResponse("I think you should just use the cheapest one!")) as typeof fetch,
  });
  const result = await runOptimize(ctx);
  assert.match(result.error ?? "", /not valid JSON/);
  assert.equal(result.strategy, null);
});

test("runOptimize: judge failure (non-200) errors out", async () => {
  const ctx = makeContext({
    fetchImpl: (async () =>
      new Response("boom", { status: 500 })) as typeof fetch,
  });
  const result = await runOptimize(ctx);
  assert.match(result.error ?? "", /HTTP 500/);
});

test("runOptimize: connection failure errors out", async () => {
  const ctx = makeContext({
    fetchImpl: (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch,
  });
  const result = await runOptimize(ctx);
  assert.match(result.error ?? "", /ECONNREFUSED/);
});

test("runOptimize: unknown pinned judge errors; no judge at all errors", async () => {
  const bad = await runOptimize(makeContext(), { judgeUid: "c-nope" });
  assert.match(bad.error ?? "", /not found/);

  const empty = makeCatalog();
  for (const family of empty.families) {
    for (const c of family.circuits) c.available = false;
  }
  const none = await runOptimize(makeContext({ catalog: empty }));
  assert.match(none.error ?? "", /No healthy circuit/);
});

// ---------------------------------------------------------------------------
// Validation gauntlet
// ---------------------------------------------------------------------------

const CURRENT = {
  routing_strategy: "optimal",
  default_circuit: "",
  prefer_zdr: true,
  preferred_country: "any",
};

function gauntlet(parsed: Record<string, unknown>, current = CURRENT) {
  return validateSuggestion(parsed, makeCatalog(), current, "c-cheap");
}

test("gauntlet: out-of-enum strategy refused, valid one accepted", () => {
  const bad = gauntlet({ suggested_routing_strategy: "turbo" });
  assert.equal(bad.strategy, null);
  assert.match(bad.refusals[0], /not a valid routing strategy/);

  const same = gauntlet({ suggested_routing_strategy: "optimal" });
  assert.equal(same.strategy, null);
  assert.match(same.refusals[0], /already/);

  const good = gauntlet({ suggested_routing_strategy: "cheapest" });
  assert.equal(good.strategy, "cheapest");
  assert.equal(good.refusals.length, 0);
});

test("gauntlet: unknown circuit refused; known one accepted", () => {
  const bad = gauntlet({ suggested_default_circuit: "c-ghost" });
  assert.equal(bad.circuitUid, null);
  assert.match(bad.refusals[0], /not in the catalog/);

  const good = gauntlet({ suggested_default_circuit: "c-cheap" });
  assert.equal(good.circuitUid, "c-cheap");
});

test("gauntlet: prefer_zdr refuses a retaining circuit", () => {
  const result = gauntlet({ suggested_default_circuit: "c-exp" });
  assert.equal(result.circuitUid, null);
  assert.match(result.refusals[0], /prefer_zdr is on/);
});

test("gauntlet: preferred_country refuses a non-matching circuit", () => {
  // c-gpt is ZDR (passes prefer_zdr) but hosted outside DE.
  const result = gauntlet(
    { suggested_default_circuit: "c-gpt" },
    { ...CURRENT, preferred_country: "DE" },
  );
  assert.equal(result.circuitUid, null);
  assert.match(result.refusals[0], /not hosted in 'DE'/);

  // Declared match passes; detected match passes too (with zdr relaxed).
  const declared = gauntlet(
    { suggested_default_circuit: "c-cheap" },
    { ...CURRENT, preferred_country: "DE" },
  );
  assert.equal(declared.circuitUid, "c-cheap");
  const detected = gauntlet(
    { suggested_default_circuit: "c-exp" },
    { ...CURRENT, preferred_country: "US", prefer_zdr: false },
  );
  assert.equal(detected.circuitUid, "c-exp");
});

test("gauntlet: unroutable circuit refused", () => {
  const catalog = makeCatalog();
  catalog.families[0].circuits[0].available = false;
  const result = validateSuggestion(
    { suggested_default_circuit: "c-cheap" },
    catalog,
    CURRENT,
    "c-cheap",
  );
  assert.equal(result.circuitUid, null);
  assert.match(result.refusals[0], /not currently routable/);
});
