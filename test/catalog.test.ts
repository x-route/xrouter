/**
 * Tests for catalog resolution and caching.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import {
  catalogCachePath,
  creditsPerMillion,
  familyZdrStatus,
  findCatalogCircuit,
  formatCreditsPerMillion,
  formatUsdPerMillion,
  CatalogUnavailableError,
  loadCatalog,
  resolveDefaultModel,
  usdPerMillion,
} from "../src/catalog.js";
import { extractCountries, findPublicSseAdaptor } from "../src/api.js";
import type {
  Catalog,
  CatalogCircuit,
  Manifest,
  XrouterConfig,
} from "../src/types.js";
import { mockFetch, withTempConfigHome, type MockResponse } from "./helpers.js";

const API = "https://api.test";

function makeManifest(): Manifest {
  return {
    version: 1,
    families: [
      {
        id: "test-model",
        name: "Test Model",
        vendor: "Test",
        default: true,
        meta: { context: 1000, output: 100 },
        circuit_versions: [{ circuit_uid: "c-test" }],
      },
    ],
  };
}

function envelope(payload: unknown) {
  return { status: "success", status_code: 200, payload };
}

function routes() {
  return {
    "GET /api/circuits/c-test": {
      json: envelope({
        uid: "c-test",
        name: "test-circuit",
        user_uid: "usr-test",
        description: "A test circuit",
        is_private: false,
        is_protected: true,
        zero_data_retention: true,
      }),
    },
    "GET /api/circuits/c-test/primary": {
      json: envelope({
        uid: "cv-test",
        circuit_uid: "c-test",
        state: "RUNNING",
        updated_at: "2026-01-01T00:00:00Z",
      }),
    },
    "GET /api/users/usr-test": {
      json: envelope({ uid: "usr-test", username: "alice" }),
    },
    "GET /api/circuit-adaptors/by-circuit-version/cv-test": {
      json: envelope([
        {
          uid: "ca-test",
          circuit_version_uid: "cv-test",
          adapter_type: "OPEN_AI_SSE",
          user_uid: null,
          user_token_uid: null,
        },
      ]),
    },
    "GET /api/circuit-versions/cv-test/circuit-pricing": {
      json: envelope({
        min_cost_per_input_token: 0.000001,
        min_cost_per_output_token: 0.000002,
        max_cost_per_input_token: 0.000001,
        max_cost_per_output_token: 0.000002,
        pricing_entries: [{ cost_per_input_cache_token: 0.0000001 }],
      }),
    },
    "GET /api/circuit-versions/cv-test/stats": {
      json: envelope({
        runs: 10,
        errors: 1,
        avg_response_time: 1234,
        error_rate: 0.1,
        avg_tokens_per_sec: 42,
        avg_spend_per_run: 0.5,
        avg_cache_hit_rate: 0,
        availability_3d: 99,
        availability_status: "green",
      }),
    },
  };
}

test("loadCatalog: resolves manifest circuits into a catalog", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });

    assert.equal(catalog.api_base, API);
    assert.equal(catalog.families.length, 1);
    const circuit = catalog.families[0].circuits[0];
    assert.equal(familyZdrStatus(catalog.families[0]), "all");
    assert.equal(circuit.circuit_uid, "c-test");
    assert.equal(circuit.version_uid, "cv-test");
    assert.equal(circuit.version_state, "RUNNING");
    assert.equal(circuit.adaptor_uid, "ca-test");
    assert.equal(circuit.name, "test-circuit");
    assert.equal(circuit.owner_username, "alice");
    assert.equal(circuit.model_id, "test-model/alice/test-circuit");
    assert.equal(circuit.available, true);
    assert.equal(circuit.zero_data_retention, true);
    assert.equal(circuit.pricing?.input_per_token, 0.000001);
    assert.equal(circuit.pricing?.cache_read_per_token, 0.0000001);
    assert.equal(circuit.stats?.avg_response_time_ms, 1234);
    assert.equal(circuit.stats?.availability_status, "green");
    assert.ok(fs.existsSync(catalogCachePath()));
  } finally {
    mock.cleanup();
    cleanup();
  }
});


test("loadCatalog: platform 429 with a cache serves it and names the throttle", async () => {
  const { cleanup } = withTempConfigHome();
  const good = mockFetch(routes());
  try {
    // Prime the cache with a healthy resolve.
    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
  } finally {
    good.cleanup();
  }

  // Every API call answers 429 — the per-IP throttle shape.
  const throttled = mockFetch(throttledRoutes());
  const stderrWrites: string[] = [];
  const savedWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: unknown }).write = ((
    chunk: string | Uint8Array,
  ) => {
    stderrWrites.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  stderrWrites.length = 0;
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-02T00:00:00Z"),
      refresh: true,
    });
    // The rate-limit branch serves the stale cache instead of throwing:
    // the primed catalog comes back whole.
    assert.equal(catalog.families.length, 1);
    assert.equal(catalog.families[0].circuits[0].available, true);
    assert.equal(circuitGenerationIs(catalog), "2026-01-01T00:00:00.000Z");
  } finally {
    (process.stderr as unknown as { write: unknown }).write = savedWrite;
    throttled.cleanup();
    cleanup();
    assert.ok(
      stderrWrites.some((text) => text.includes("Rate limited (HTTP 429)")),
      "rate-limit notice printed",
    );
    assert.equal(stderrWrites.filter((t) => t.includes("Rate limited")).length, 1);
  }
});

/** Every known resolve route answering the per-IP throttle shape. */
function throttledRoutes() {
  const fourTwoNine = { status: 429, json: { message: "Too Many Requests" } };
  const keys = [
    "GET /api/circuits/c-test",
    "GET /api/circuits/c-test/primary",
    "GET /api/circuit-adaptors/by-circuit-version/cv-test",
    "GET /api/circuit-versions/cv-test/circuit-pricing",
    "GET /api/circuit-versions/cv-test/stats",
    "GET /api/circuits/attributes",
    "GET /api/users/usr-test",
  ];
  return Object.fromEntries(keys.map((k) => [k, fourTwoNine]));
}

function circuitGenerationIs(catalog: Catalog): string {
  return catalog.generated_at;
}

test("loadCatalog: platform 429 with no cache shows the notice and throws", async () => {
  const { cleanup } = withTempConfigHome();
  const throttled = mockFetch(throttledRoutes());
  const stderrWrites: string[] = [];
  const savedWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: unknown }).write = ((
    chunk: string | Uint8Array,
  ) => {
    stderrWrites.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    assert.fail("expected CatalogUnavailableError");
  } catch (err) {
    assert.ok(err instanceof CatalogUnavailableError, String(err));
    assert.equal((err as CatalogUnavailableError).rateLimited, true);
  } finally {
    (process.stderr as unknown as { write: unknown }).write = savedWrite;
    throttled.cleanup();
    cleanup();
  }
  assert.ok(
    stderrWrites.some((text) => text.includes("Rate limited (HTTP 429)")),
    "notice printed before the throw",
  );
  assert.ok(
    stderrWrites.some((text) => text.includes("no cached catalog to serve")),
    "fatal-branch detail wording",
  );
});

test("loadCatalog: uses cache on second call", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    const first = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const callsAfterFirst = mock.calls.length;

    const second = await loadCatalog({
      apiBase: API,
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:05:00Z"),
    });

    assert.equal(second.generated_at, first.generated_at);
    assert.equal(mock.calls.length, callsAfterFirst, "cache should avoid API calls");
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("loadCatalog: refresh bypasses cache", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const callsAfterFirst = mock.calls.length;

    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      refresh: true,
      now: new Date("2026-01-01T00:05:00Z"),
    });

    assert.ok(mock.calls.length > callsAfterFirst);
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("loadCatalog: unavailable circuit is recorded without throwing", async () => {
  const { cleanup } = withTempConfigHome();
  const broken = routes();
  broken["GET /api/circuits/c-test/primary"] = {
    json: envelope(null),
  };
  const mock = mockFetch(broken);
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const circuit = findCatalogCircuit(catalog, "c-test");
    assert.ok(circuit);
    assert.equal(circuit!.available, false);
    assert.match(circuit!.error ?? "", /no primary/);
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("pricing conversions", () => {
  assert.equal(creditsPerMillion(0.000001), 1);
  assert.equal(usdPerMillion(0.000001), 0.01);
});

test("formatUsdPerMillion: readable USD prices", () => {
  // 30 credits per 1M tokens = $0.30 per 1M.
  assert.equal(formatUsdPerMillion(0.00003), "$0.30");
  assert.equal(formatUsdPerMillion(0.000006), "$0.06");
  assert.equal(formatUsdPerMillion(0.000012), "$0.12");
  assert.equal(formatUsdPerMillion(0.0000075), "$0.075");
  assert.equal(formatUsdPerMillion(0.00014), "$1.40");
  assert.equal(formatUsdPerMillion(0), "free");
});

test("formatCreditsPerMillion: readable credit prices", () => {
  assert.equal(formatCreditsPerMillion(0.000006), "6 Cr");
  assert.equal(formatCreditsPerMillion(0.00003), "30 Cr");
  assert.equal(formatCreditsPerMillion(0.00014), "140 Cr");
  assert.equal(formatCreditsPerMillion(0.0000015), "1.5 Cr");
  assert.equal(formatCreditsPerMillion(0.00000075), "0.75 Cr");
  assert.equal(formatCreditsPerMillion(0.000000075), "0.075 Cr");
  assert.equal(formatCreditsPerMillion(0), "free");
});

// ---------------------------------------------------------------------------
// resolveDefaultModel
// ---------------------------------------------------------------------------

function resolveCircuit(
  familyId: string,
  uid: string,
  available: boolean,
): CatalogCircuit {
  return {
    circuit_uid: uid,
    version_uid: `cv-${uid}`,
    version_state: "RUNNING",
    adaptor_uid: null,
    zero_data_retention: true,
    declared_countries: [],
    detected_countries: [],
    name: uid.replace(/^c-/, ""),
    owner_username: "alice",
    description: "",
    family_id: familyId,
    model_id: `${familyId}/alice/${uid.replace(/^c-/, "")}`,
    weight: 1,
    enabled: true,
    pricing: null,
    stats: null,
    available,
  };
}

function resolveTestCatalog(): Catalog {
  return {
    version: 1,
    manifest_hash: "hash",
    api_base: API,
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      {
        id: "gpt-x",
        name: "GPT X",
        default: true,
        circuits: [resolveCircuit("gpt-x", "c-gpt", true)],
      },
      {
        id: "glm-5.3",
        name: "GLM 5.3",
        circuits: [resolveCircuit("glm-5.3", "c-glm", true)],
      },
      {
        id: "dead",
        name: "Dead",
        circuits: [resolveCircuit("dead", "c-dead", false)],
      },
    ],
  };
}

function configWith(defaultCircuit?: string): XrouterConfig {
  return { version: 1, default_circuit: defaultCircuit };
}

test("resolveDefaultModel: unset falls back to the manifest default family", () => {
  assert.equal(
    resolveDefaultModel(configWith(undefined), resolveTestCatalog()),
    "gpt-x",
  );
  // Explicitly cleared behaves like unset.
  assert.equal(
    resolveDefaultModel(configWith(), resolveTestCatalog()),
    "gpt-x",
  );
});

test("resolveDefaultModel: an available circuit UID pins that circuit", () => {
  assert.equal(
    resolveDefaultModel(configWith("c-glm"), resolveTestCatalog()),
    "glm-5.3/alice/glm",
  );
});

test("resolveDefaultModel: a family id auto-routes that family", () => {
  // Even when it is not the manifest's default family.
  assert.equal(
    resolveDefaultModel(configWith("glm-5.3"), resolveTestCatalog()),
    "glm-5.3",
  );
});

test("resolveDefaultModel: unavailable circuit or unknown id falls back to the default family", () => {
  // Breaker-tripped circuit: fall through rather than fail.
  assert.equal(
    resolveDefaultModel(configWith("c-dead"), resolveTestCatalog()),
    "gpt-x",
  );
  // Neither a circuit UID nor a family id.
  assert.equal(
    resolveDefaultModel(configWith("nope"), resolveTestCatalog()),
    "gpt-x",
  );
});
// ---------------------------------------------------------------------------
// Country mapping from the primary-version payload
// ---------------------------------------------------------------------------

test("extractCountries: declared vs detected split, dedupe, null-safe", () => {
  const result = extractCountries([
    { country_code: "DE", hostname: "a", region_provided: true },
    { country_code: "DE", hostname: "b", region_provided: true },
    { country_code: "US", hostname: "c", region_provided: false },
    { country_code: null, hostname: "d", region_provided: false },
    { country_code: "US", hostname: "e", region_provided: false },
  ]);
  assert.deepEqual(result.declared, ["DE"]);
  assert.deepEqual(result.detected, ["US"]);
  // Missing / malformed payloads fail open to two empty sets.
  assert.deepEqual(extractCountries(null), { declared: [], detected: [] });
  assert.deepEqual(extractCountries(undefined), { declared: [], detected: [] });
  assert.deepEqual(extractCountries("nope" as never), { declared: [], detected: [] });
});

// ---------------------------------------------------------------------------
// Public SSE adaptor selection
// ---------------------------------------------------------------------------

test("findPublicSseAdaptor: accepts an absent user_uid (post-payload-change shape)", () => {
  // The platform's public adaptor DTO stopped serializing `user_uid`;
  // the absent field means "system-created" and must still match.
  const adaptors = [
    { uid: "ca-sse", circuit_version_uid: "cv", adapter_type: "OPEN_AI_SSE" },
  ] as never;
  assert.equal(findPublicSseAdaptor(adaptors), "ca-sse");
});

test("findPublicSseAdaptor: null matches, real users don't, type must be SSE", () => {
  const adaptors = [
    { uid: "ca-public", circuit_version_uid: "cv", adapter_type: "OPEN_AI_SSE", user_uid: null, user_token_uid: null },
    { uid: "ca-private", circuit_version_uid: "cv", adapter_type: "OPEN_AI_SSE", user_uid: "usr-x", user_token_uid: null },
    { uid: "ca-http", circuit_version_uid: "cv", adapter_type: "MODELWORKS_HTTP", user_uid: null, user_token_uid: null },
  ];
  assert.equal(findPublicSseAdaptor(adaptors), "ca-public");
  assert.equal(findPublicSseAdaptor([]), null);
});

// ---------------------------------------------------------------------------
// Stale-cache warnings (the frozen-catalog lesson: never serve expired
// data silently)
// ---------------------------------------------------------------------------

test("loadCatalog: warns when a tokenless load serves the stale cache", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const warnings: string[] = [];
    const served = await loadCatalog({
      apiBase: API,
      // No token: the stale cache is the only option.
      manifest: makeManifest(),
      now: new Date("2026-01-01T05:00:00Z"),
      warn: (msg) => warnings.push(msg),
    });
    assert.ok(served);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /stale/);
    assert.match(warnings[0], /auth login/);
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("loadCatalog: warns when refresh resolves nothing usable and stale cache is served", async () => {
  const { cleanup } = withTempConfigHome();
  // Seed a good cache first.
  const good = mockFetch(routes());
  try {
    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
  } finally {
    good.cleanup();
  }
  // Now every circuit fails to resolve (all primary endpoints 500).
  const broken: Record<string, MockResponse> = { ...routes() };
  for (const key of Object.keys(broken)) {
    if (key.includes("/primary")) {
      broken[key] = { status: 500, body: "upstream down" };
    }
  }
  const mock = mockFetch(broken);
  try {
    const warnings: string[] = [];
    const served = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T05:00:00Z"),
      warn: (msg) => warnings.push(msg),
    });
    assert.ok(served);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /no usable circuits/);
    assert.match(warnings[0], /stale cache/);
  } finally {
    mock.cleanup();
    cleanup();
  }
});

test("loadCatalog: fresh cache serves silently", async () => {
  const { cleanup } = withTempConfigHome();
  const mock = mockFetch(routes());
  try {
    await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:00:00Z"),
    });
    const warnings: string[] = [];
    await loadCatalog({
      apiBase: API,
      manifest: makeManifest(),
      now: new Date("2026-01-01T00:05:00Z"),
      warn: (msg) => warnings.push(msg),
    });
    assert.deepEqual(warnings, []);
  } finally {
    mock.cleanup();
    cleanup();
  }
});
