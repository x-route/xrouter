/**
 * buildOpenCodeConfig reasoning flags: circuits that declare an effort
 * param (snapshot `reasoning: true`) must mark their opencode model
 * entries so the effort stepper (low/medium/high) appears, in BOTH
 * config generations — V2's flat `reasoning: boolean` and V1's nested
 * `capabilities.reasoning.supported`. Non-reasoning circuits stay
 * unmarked: never a fabricated capability claim.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildOpenCodeConfig } from "../src/agents/opencode.js";
import type { Catalog } from "../src/types.js";

function catalogWith(reasoning: boolean): Catalog {
  return {
    version: 1,
    manifest_hash: "hash",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-03T00:00:00Z",
    families: [
      {
        id: "glm-5.3",
        name: "GLM 5.3",
        vendor: "z-ai",
        default: true,
        meta: {},
        circuits: [
          {
            circuit_uid: "c-reasons",
            version_uid: "cv-1",
            version_state: "RUNNING",
            adaptor_uid: "ca-1",
            zdr_verified: false,
            reasoning,
            declared_countries: [],
            detected_countries: [],
            name: "glm",
            owner_username: "novita",
            description: "",
            family_id: "glm-5.3",
            model_id: "glm-5-3/novita/glm",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: true,
          },
          {
            circuit_uid: "c-plain",
            version_uid: "cv-2",
            version_state: "RUNNING",
            adaptor_uid: "ca-2",
            zdr_verified: false,
            reasoning: false,
            declared_countries: [],
            detected_countries: [],
            name: "glm-plain",
            owner_username: "together",
            description: "",
            family_id: "glm-5.3",
            model_id: "glm-5-3/together/glm-plain",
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

test("opencode config: reasoning circuit marks both generations' flags", () => {
  const cfg = buildOpenCodeConfig(catalogWith(true), 1234, "glm-5.3");
  const models = (cfg.providers?.["modelworks"]?.models ?? {});
  const pinned = models["glm-5-3/novita/glm"];

  // V2 flat flag — opencode2's SDK reads this; the effort stepper only
  // appears when set.
  assert.equal(pinned?.reasoning, true);
  // And the picker's levels come from V2's models.dev-v2 shape
  // (capabilities.reasoning.effort) — the reasoning flag alone never
  // mints a picker entry.
  assert.deepEqual(pinned?.capabilities?.reasoning, {
    supported: true,
    effort: ["low", "medium", "high"],
  });
  // V1 nested shape (opencode) stays in step.
  assert.equal(pinned?.capabilities?.reasoning?.supported, true);

  // The plain member of the same family stays unmarked.
  const plain = models["glm-5-3/together/glm-plain"];
  assert.equal(plain?.reasoning, false);
  assert.deepEqual(plain?.capabilities?.reasoning, { supported: false });
  assert.equal(plain?.capabilities?.reasoning?.supported, false);
});

test("opencode config: family router row claims reasoning iff a member does", () => {
  const cfg = buildOpenCodeConfig(catalogWith(true), 1234, "glm-5.3");
  const routerRow = ((cfg.providers?.["modelworks"]?.models ?? {}))["glm-5.3"];
  assert.equal(routerRow?.reasoning, true);
  assert.deepEqual(routerRow?.capabilities?.reasoning, {
    supported: true,
    effort: ["low", "medium", "high"],
  });
});

test("opencode config: family with no reasoning member claims nothing", () => {
  const cfg = buildOpenCodeConfig(catalogWith(false), 1234, "glm-5.3");
  const models = (cfg.providers?.["modelworks"]?.models ?? {});
  assert.equal(models["glm-5.3"]?.reasoning, false);
  assert.equal(models["glm-5-3/novita/glm"]?.reasoning, false);
});
