import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, beforeEach, test } from "node:test";

import {
  fetchSnapshot,
  readSnapshotCache,
  snapshotCachePath,
  snapshotToCatalog,
  writeSnapshotCache,
  type Snapshot,
} from "../src/snapshot.js";
import { browseVisibleCircuits, loadCatalog } from "../src/catalog.js";
import { mockFetch, withTempConfigHome, type MockResponse } from "./helpers.js";
import type { Manifest } from "../src/types.js";

const API = "https://api.test";
const FAMILY_ROUTES_KEY = "GET /api/xrouter/catalog";

function snapshotBody(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    version: 1,
    source: "modelworks-llmsync",
    generated_at: "2026-12-31T01:30:00Z",
    expires_at: "2027-01-02T01:30:00Z",
    counts: { families: 1, circuits: 2, excluded_rehosts: 1 },
    excluded_report: ["claude-sonnet-5.6 (c-x) — closed-weight rehost"],
    families: [
      {
        id: "glm-5-3",
        name: "glm-5-3",
        circuits: [
          {
            circuit_uid: "c-a",
            version_uid: "cv-a",
            version_state: "RUNNING",
            deprecated_at: null,
            adaptor_uid: "ca-a",
            available: true,
            zdr_verified: true,
            reasoning: true,
            declared_countries: [],
            detected_countries: ["US"],
            name: "glm-5-3-novita",
            owner_username: "novita",
            description: "glm run",
            family_id: "glm-5-3",
            model_id: "glm-5-3/novita/glm-5-3-novita",
            pricing: {
              input_per_token: 1e-6,
              output_per_token: 2e-6,
              cache_read_per_token: 1e-7,
            },
            stats: null,
          },
          {
            circuit_uid: "c-dead",
            version_uid: "cv-dead",
            version_state: "DEPRECATED",
            deprecated_at: "2026-12-31T02:14:00Z",
            adaptor_uid: null,
            available: false,
            zdr_verified: false,
            reasoning: false,
            declared_countries: [],
            detected_countries: [],
            name: "glm-5-3-old",
            owner_username: "novita",
            description: "retired",
            family_id: "glm-5-3",
            model_id: "glm-5-3/novita/glm-5-3-old",
            pricing: null,
            stats: null,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function manifest(): Manifest {
  return {
    version: 1,
    families: [
      {
        id: "glm-5-3",
        name: "GLM 5.3",
        vendor: "z-ai",
        default: true,
        circuit_versions: [{ circuit_uid: "c-a", weight: 3 }],
      },
    ],
  };
}

let configCleanup: (() => void) | null = null;

beforeEach(() => {
  const { cleanup } = withTempConfigHome();
  configCleanup = cleanup;
});

afterEach(() => {
  configCleanup?.();
  configCleanup = null;
  delete process.env.XROUTER_CATALOG_MODE;
});

// ---------------------------------------------------------------------------
// Merge
// ---------------------------------------------------------------------------

test("snapshotToCatalog: merges rows and carries curated manifest facts", () => {
  const merged = snapshotToCatalog(snapshotBody(), manifest());
  assert.equal(merged.families.length, 1);
  const family = merged.families[0];
  assert.equal(family.id, "glm-5-3");

  const running = family.circuits.find((c) => c.circuit_uid === "c-a")!;
  assert.equal(running.available, true);
  assert.equal(running.zdr_verified, true);
  // Reasoning flag flows from the circuit's declared inputs (effort
  // stepper support), verbatim.
  assert.equal(running.reasoning, true);
  assert.equal(running.pricing?.input_per_token, 1e-6);
  assert.equal(running.detected_countries[0], "US");
  // Curated weight from the manifest survives the sweep:
  assert.equal(running.weight, 3);

  // The tombstone row: kept, honest, dated — this is how a dead pinned
  // default gets to say *when* it died.
  const dead = family.circuits.find((c) => c.circuit_uid === "c-dead")!;
  assert.equal(dead.available, false);
  assert.equal(dead.version_state, "DEPRECATED");
  assert.equal(dead.deprecated_at, "2026-12-31T02:14:00Z");
  assert.ok(dead.error?.includes("deprecated"));
});

test("snapshotToCatalog: tier-2 dot/dash fold merges unclaimed slug families", () => {
  // `deepseek-v4-1-flash` (slug) has no per-circuit claim, but the curated
  // `deepseek-v4.1-flash` (readme title) normalizes identically — same
  // model family, one entry in the catalog.
  const curated: Manifest = {
    version: 1,
    families: [
      {
        id: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        circuit_versions: [],
      },
    ],
  };
  const merged = snapshotToCatalog(snapshotBody(), curated);
  // The glm-5-3 snapshot block (no claims, no normalized curated match)
  // stays unclaimed; a deepseek block would fold — assert via a crafted body.
  const body = snapshotBody();
  body.families = [
    {
      id: "deepseek-v4-1-flash",
      name: "deepseek-v4-1-flash",
      circuits: [body.families[0].circuits[0]],
    },
  ];
  const folded = snapshotToCatalog(body, curated);
  assert.equal(folded.families.length, 1);
  assert.equal(folded.families[0].id, "deepseek-v4.1-flash");
  assert.equal(folded.families[0].name, "DeepSeek V4.1 Flash");
});

test("snapshotToCatalog: manifest crosswalk reclaims slug-derived family ids", () => {
  // Snapshot family ids come from slugs (`glm-5-3`); the curated manifest
  // says the circuits belong to `glm-5.3`. Saved defaults like
  // `xrouter models set glm-5.3` must survive the cutover.
  const curated: Manifest = {
    version: 1,
    families: [
      {
        id: "glm-5.3",
        name: "GLM 5.3",
        vendor: "z-ai",
        circuit_versions: [{ circuit_uid: "c-a", weight: 2 }],
      },
    ],
  };
  const merged = snapshotToCatalog(snapshotBody(), curated);
  // The tombstone row has no per-circuit claim, but its block id
  // `glm-5-3` normalizes to the curated `glm-5.3` — tier 2 folds it into
  // the same family. One family, both rows.
  assert.equal(merged.families.length, 1);
  const family0 = merged.families.find((f) => f.id === "glm-5.3")!;
  assert.equal(family0.circuits.length, 2);
  assert.equal(family0.name, "GLM 5.3");
  const claimedRow = family0.circuits.find((c) => c.circuit_uid === "c-a")!;
  assert.equal(claimedRow.weight, 2); // the tier-1 claim's curated weight
  const tombstone = family0.circuits.find((c) => c.circuit_uid === "c-dead")!;
  assert.equal(tombstone.family_id, "glm-5.3"); // folded, family_id follows

});

test("snapshotToCatalog: snapshot families absent from the manifest still appear", () => {
  const curated: Manifest = { version: 1, families: [] }; // nothing curated
  const merged = snapshotToCatalog(snapshotBody(), curated);
  assert.equal(merged.families.length, 1);
  assert.equal(merged.families[0].id, "glm-5-3");
  assert.equal(merged.families[0].circuits[0].enabled, true);
  assert.equal(merged.families[0].circuits[0].weight, 1);
});

// ---------------------------------------------------------------------------
// Cache freshness
// ---------------------------------------------------------------------------

test("readSnapshotCache: fresh, stale, and too-old classification", () => {
  const now = new Date("2026-12-31T12:00:00Z");
  writeSnapshotCache(snapshotBody(), '"etag-1"', new Date("2026-12-31T11:50:00Z"));
  let cache = readSnapshotCache(now);
  assert.ok(cache.fresh, "10 min old is fresh");
  assert.equal(cache.etag, '"etag-1"');
  assert.equal(cache.stale, null);

  writeSnapshotCache(snapshotBody(), '"etag-1"', new Date("2026-12-31T08:00:00Z"));
  cache = readSnapshotCache(now);
  assert.equal(cache.fresh, null);
  assert.ok(cache.stale, "4 h old is stale-but-serveable");

  writeSnapshotCache(snapshotBody(), '"etag-1"', new Date("2026-12-29T00:00:00Z"));
  cache = readSnapshotCache(now);
  assert.equal(cache.fresh, null);
  assert.equal(cache.stale, null, "2 days old exceeds the stale limit");
  // Too old to serve, but the etag stays reusable for a conditional refetch.
  assert.equal(cache.etag, '"etag-1"');
});

// ---------------------------------------------------------------------------
// The load chain
// ---------------------------------------------------------------------------

test("loadCatalog: a snapshot hit replaces the resolve fan-out entirely", async () => {
  const response: MockResponse = {
    json: snapshotBody(),
    headers: { etag: '"snap-1"' },
  };
  const mock = mockFetch({ [FAMILY_ROUTES_KEY]: response });
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: manifest(),
      now: new Date("2026-12-31T12:00:00Z"),
    });
    // Zero per-circuit resolve calls happened — only the snapshot GET.
    assert.equal(mock.calls.length, 1);
    assert.ok(catalog.manifest_hash.startsWith("snapshot:"));
    assert.equal(catalog.families[0].circuits.length, 2);
    assert.ok(fs.existsSync(snapshotCachePath()));
  } finally {
    mock.cleanup();
  }
});

test("loadCatalog: 304 extends the held snapshot's ttl", async () => {
  writeSnapshotCache(snapshotBody(), '"snap-1"', new Date("2026-12-31T11:00:00Z"));
  const mock = mockFetch({ [FAMILY_ROUTES_KEY]: { status: 304 } });
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: manifest(),
      now: new Date("2026-12-31T12:00:00Z"), // cache was stale
    });
    assert.ok(catalog.manifest_hash.startsWith("snapshot:"));
    // The TTL was renewed in the cache file.
    const renewed = readSnapshotCache(new Date("2026-12-31T12:05:00Z"));
    assert.ok(renewed.fresh, "serveable as fresh after the 304");
    assert.equal(renewed.etag, '"snap-1"');
  } finally {
    mock.cleanup();
  }
});

test("loadCatalog: failed fetch serves a recent stale snapshot with a warning", async () => {
  writeSnapshotCache(snapshotBody(), '"snap-1"', new Date("2026-12-31T08:00:00Z"));
  const mock = mockFetch({}); // no routes -> fetch throws "no route"
  try {
    const warnings: string[] = [];
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: manifest(),
      now: new Date("2026-12-31T12:00:00Z"),
      warn: (m) => warnings.push(m),
    });
    assert.ok(catalog.manifest_hash.startsWith("snapshot:"));
    assert.ok(warnings.some((w) => w.includes("snapshot fetch failed")));
  } finally {
    mock.cleanup();
  }
});

test("loadCatalog: fresh snapshot cache serves with ZERO fetch calls", async () => {
  writeSnapshotCache(snapshotBody(), '"snap-1"', new Date("2026-12-31T11:50:00Z"));
  const mock = mockFetch({}); // any fetch would throw
  try {
    const catalog = await loadCatalog({
      apiBase: API,
      token: "token",
      manifest: manifest(),
      now: new Date("2026-12-31T12:00:00Z"),
    });
    assert.ok(catalog.manifest_hash.startsWith("snapshot:"));
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.cleanup();
  }
});

test("loadCatalog: XROUTER_CATALOG_MODE=resolve skips a fresh snapshot (needs login)", async () => {
  process.env.XROUTER_CATALOG_MODE = "resolve";
  writeSnapshotCache(snapshotBody(), '"snap-1"', new Date("2026-12-31T11:50:00Z"));
  const mock = mockFetch({}); // nothing may be fetched; no token -> resolve demands login
  try {
    await loadCatalog({
      apiBase: API,
      manifest: manifest(),
      now: new Date("2026-12-31T12:00:00Z"),
    });
    assert.fail("expected the logged-out throw");
  } catch (err) {
    assert.match((err as Error).message, /Not logged in/);
  } finally {
    mock.cleanup();
  }
});

// ---------------------------------------------------------------------------
// fetchSnapshot contract
// ---------------------------------------------------------------------------

test("fetchSnapshot: 304 / 404 / failure mapping", async () => {
  const mock = mockFetch({
    [FAMILY_ROUTES_KEY]: (req) =>
      req.headers.get("if-none-match") === '"snap-1"'
        ? { status: 304 }
        : { status: 200, json: snapshotBody(), headers: { etag: '"snap-2"' } },
  });
  try {
    const hit = await fetchSnapshot(API, null);
    assert.equal(hit.kind, "fetched");
    const again = await fetchSnapshot(API, '"snap-1"');
    assert.equal(again.kind, "not-modified");
  } finally {
    mock.cleanup();
  }

  const mock404 = mockFetch({ [FAMILY_ROUTES_KEY]: { status: 404 } });
  try {
    const result = await fetchSnapshot(API, null);
    assert.deepEqual(result, { kind: "not-ready" });
  } finally {
    mock404.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Browse-view tombstone filtering
// ---------------------------------------------------------------------------

test("browseVisibleCircuits: hides deprecated tombstones unless asked", () => {
  const merged = snapshotToCatalog(snapshotBody(), manifest());
  const family = merged.families[0];
  // Default: shopping surface shows only routable members.
  const visible = browseVisibleCircuits(family.circuits);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].circuit_uid, "c-a");
  // --show-deprecated opts back in — the dated tombstone returns.
  const all = browseVisibleCircuits(family.circuits, true);
  assert.equal(all.length, 2);
  assert.equal(all.find((c) => c.circuit_uid === "c-dead")?.version_state, "DEPRECATED");
  // A family whose only member is a tombstone renders nothing (the view
  // layer drops the empty family).
  const onlyTomb = family.circuits.filter((c) => c.circuit_uid === "c-dead");
  assert.equal(browseVisibleCircuits(onlyTomb).length, 0);
});
