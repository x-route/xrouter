/**
 * Tests for model routing and strategies.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { CatalogRouter } from "../src/router.js";
import type { Catalog, CatalogCircuit } from "../src/types.js";

function circuit(overrides: Partial<CatalogCircuit>): CatalogCircuit {
  return {
    circuit_uid: "c-a",
    version_uid: "cv-a",
    version_state: "RUNNING",
    adaptor_uid: "ca-a",
    zero_data_retention: false,
    name: "model-a",
    owner_username: "alice",
    description: "",
    family_id: "family",
    model_id: "family/alice/model-a",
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

function makeCatalog(strategy: "balanced" | "cheapest" | "fastest" | "reliable" = "balanced"): Catalog {
  return {
    version: 1,
    manifest_hash: "test",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      {
        id: "family",
        name: "Family",
        default: true,
        strategy,
        circuits: [
          circuit({
            circuit_uid: "c-cheap",
            adaptor_uid: "ca-cheap",
            model_id: "family/alice/cheap",
            pricing: {
              input_per_token: 0.000001,
              output_per_token: 0.000001,
              cache_read_per_token: null,
            },
            stats: {
              runs: 10,
              errors: 0,
              avg_response_time_ms: 5000,
              avg_tokens_per_sec: 20,
              error_rate: 0.1,
              availability_3d: 99,
              availability_status: "green",
              avg_spend_per_run: 0.1,
            },
          }),
          circuit({
            circuit_uid: "c-fast",
            adaptor_uid: "ca-fast",
            model_id: "family/alice/fast",
            pricing: {
              input_per_token: 0.00001,
              output_per_token: 0.00001,
              cache_read_per_token: null,
            },
            stats: {
              runs: 10,
              errors: 0,
              avg_response_time_ms: 500,
              avg_tokens_per_sec: 200,
              error_rate: 0,
              availability_3d: 100,
              availability_status: "green",
              avg_spend_per_run: 1,
            },
          }),
        ],
      },
    ],
  };
}

test("router: resolves a direct circuit model", async () => {
  const router = new CatalogRouter(makeCatalog());
  const plan = await router.resolve("family/alice/fast");
  assert.ok(plan);
  assert.equal(plan!.targets.length, 1);
  assert.equal(plan!.targets[0].adaptor_uid, "ca-fast");
});

test("router: strips the modelworks/ prefix", async () => {
  const router = new CatalogRouter(makeCatalog());
  const plan = await router.resolve("modelworks/family/alice/fast");
  assert.equal(plan!.targets[0].circuit_uid, "c-fast");
});

test("router: unknown model returns null", async () => {
  const router = new CatalogRouter(makeCatalog());
  assert.equal(await router.resolve("nope"), null);
});

test("router: cheapest strategy orders by price", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"));
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-cheap", "c-fast"],
  );
});

test("router: fastest strategy orders by latency", async () => {
  const router = new CatalogRouter(makeCatalog("fastest"));
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-fast", "c-cheap"],
  );
});

test("router: balanced strategy returns all candidates", async () => {
  const router = new CatalogRouter(makeCatalog("balanced"));
  const plan = await router.resolve("family");
  assert.equal(plan!.targets.length, 2);
});

test("router: circuit breaker demotes a benched circuit to the failover tail", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"));
  router.report("c-cheap", false);
  router.report("c-cheap", false);
  router.report("c-cheap", false);
  const plan = await router.resolve("family");
  // Benched circuits stay as failover candidates — demoted, never removed.
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-fast", "c-cheap"],
  );
});

test("router: success resets the breaker", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"));
  router.report("c-cheap", false);
  router.report("c-cheap", false);
  router.report("c-cheap", false);
  router.report("c-cheap", true);
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-cheap", "c-fast"],
  );
});

test("router: unavailable circuits are excluded", async () => {
  const catalog = makeCatalog("cheapest");
  catalog.families[0].circuits[0].available = false;
  const router = new CatalogRouter(catalog);
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-fast"],
  );
});
test("router: strategy override beats the family strategy", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"), "fastest");
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-fast", "c-cheap"],
  );
});

test("router: default override can be fastest for Auto Route", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"), "fastest");
  const plan = await router.resolve("modelworks/family");
  assert.equal(plan!.targets[0].circuit_uid, "c-fast");
});

// ---------------------------------------------------------------------------
// zdr_only
// ---------------------------------------------------------------------------

function zdrCatalog(): Catalog {
  const catalog = makeCatalog("cheapest");
  catalog.families[0].circuits.push(
    circuit({
      circuit_uid: "c-zdr",
      adaptor_uid: "ca-zdr",
      model_id: "family/alice/zdr",
      zero_data_retention: true,
    }),
  );
  return catalog;
}

test("router: zdr_only drops retaining circuits from a family auto-route", async () => {
  const router = new CatalogRouter(zdrCatalog(), undefined, true);
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-zdr"],
  );
});

test("router: zdr_only off keeps retaining circuits in a family auto-route", async () => {
  const router = new CatalogRouter(zdrCatalog());
  const plan = await router.resolve("family");
  assert.equal(plan!.targets.length, 3);
});

test("router: zdr_only family with no ZDR circuits yields no targets", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"), undefined, true);
  const plan = await router.resolve("family");
  assert.ok(plan);
  assert.equal(plan!.targets.length, 0);
});

test("router: zdr_only pins dead-end on a retaining circuit", async () => {
  const router = new CatalogRouter(zdrCatalog(), undefined, true);
  const plan = await router.resolve("family/alice/fast");
  assert.ok(plan);
  assert.equal(plan!.targets.length, 0);
});

test("router: zdr_only pin still resolves a ZDR circuit", async () => {
  const router = new CatalogRouter(zdrCatalog(), undefined, true);
  const plan = await router.resolve("family/alice/zdr");
  assert.ok(plan);
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-zdr"],
  );
});

test("router: zdr_only false behaves like unset", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"), undefined, false);
  const plan = await router.resolve("family");
  assert.equal(plan!.targets.length, 2);
});

// ---------------------------------------------------------------------------
// usage-optimal routing (`optimal`, profile pricing, validity tiers)
// ---------------------------------------------------------------------------

/**
 * Two price-inverted circuits: `c-in` is cheap on input and expensive on
 * output; `c-out` is the reverse. Which one wins must depend on the usage
 * profile, not on a blind input+output sum.
 */
function flipCatalog(): Catalog {
  const catalog = makeCatalog();
  catalog.families[0].strategy = undefined;
  catalog.families[0].circuits = [
    circuit({
      circuit_uid: "c-in",
      adaptor_uid: "ca-in",
      model_id: "family/alice/in",
      pricing: {
        input_per_token: 0.000001,
        output_per_token: 0.00001,
        cache_read_per_token: null,
      },
    }),
    circuit({
      circuit_uid: "c-out",
      adaptor_uid: "ca-out",
      model_id: "family/alice/out",
      pricing: {
        input_per_token: 0.00001,
        output_per_token: 0.000001,
        cache_read_per_token: null,
      },
    }),
  ];
  return catalog;
}

test("router: family without a strategy defaults to optimal", async () => {
  const router = new CatalogRouter(flipCatalog());
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-in", "c-out"],
  );
});

test("router: optimal prices an input-heavy profile correctly", async () => {
  const router = new CatalogRouter(flipCatalog(), undefined, undefined, {
    profile: { avgInputTokens: 80_000, avgOutputTokens: 2_000, samples: 10 },
  });
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-in", "c-out"],
  );
});

test("router: optimal prices an output-heavy profile correctly", async () => {
  const router = new CatalogRouter(flipCatalog(), undefined, undefined, {
    profile: { avgInputTokens: 5_000, avgOutputTokens: 50_000, samples: 10 },
  });
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-out", "c-in"],
  );
});

test("router: the request-size hint drives pricing past the profile", async () => {
  const router = new CatalogRouter(flipCatalog(), undefined, undefined, {
    // Output-heavy profile alone would pick c-out…
    profile: { avgInputTokens: 5_000, avgOutputTokens: 50_000, samples: 10 },
  });
  // …but a huge actual input makes the cheap-input circuit win.
  const plan = await router.resolve("family", { approxInputTokens: 1_000_000 });
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-in", "c-out"],
  );
});

test("router: report(false) records the miss reason via onMiss", () => {
  const misses: Array<{ uid: string; reason: string }> = [];
  const router = new CatalogRouter(makeCatalog("cheapest"), undefined, undefined, {
    onMiss: (uid, reason) => misses.push({ uid, reason }),
  });
  router.report("c-cheap", false, "http_429");
  router.report("c-cheap", false, "sse_error");
  router.report("c-cheap", true);
  assert.deepEqual(misses, [
    { uid: "c-cheap", reason: "http_429" },
    { uid: "c-cheap", reason: "sse_error" },
  ]);
});

test("router: ledger-backed bench demotes but keeps the circuit", async () => {
  const router = new CatalogRouter(flipCatalog(), undefined, undefined, {
    isBenched: (uid) => uid === "c-in",
  });
  const plan = await router.resolve("family");
  assert.deepEqual(
    plan!.targets.map((t) => t.circuit_uid),
    ["c-out", "c-in"],
  );
});

test("router: platform-flagged circuits drop to the failover tail", async () => {
  const catalog = flipCatalog();
  catalog.families[0].circuits.push(
    circuit({
      circuit_uid: "c-red",
      adaptor_uid: "ca-red",
      model_id: "family/alice/red",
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
  );
  const router = new CatalogRouter(catalog);
  const plan = await router.resolve("family");
  const order = plan!.targets.map((t) => t.circuit_uid);
  // Cheapest of the healthy tier first; the red circuit is last but present.
  assert.deepEqual(order, ["c-in", "c-out", "c-red"]);
});

test("router: targets carry the circuit version state", async () => {
  const router = new CatalogRouter(makeCatalog("cheapest"));
  const plan = await router.resolve("family");
  assert.equal(plan!.targets[0].version_state, "RUNNING");
});
