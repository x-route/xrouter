/**
 * Tests for config_keys.ts and the hardened read path in project.ts:
 * per-key validation, unknown-key did-you-mean, normalizeConfig, and
 * the write→read→unset round-trip against a temp config home.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  CONFIG_KEYS,
  CONFIG_KEY_NAMES,
  normalizeConfig,
  REMOVED_CONFIG_KEYS,
  removedKeyError,
  unknownKeyError,
  validateConfigValue,
} from "../src/config_keys.js";
import { configPath, readConfig, writeConfig } from "../src/project.js";
import type { XrouterConfig } from "../src/types.js";
import { withTempConfigHome, withXrouterConfigHome } from "./helpers.js";

// ---------------------------------------------------------------------------
// validateConfigValue
// ---------------------------------------------------------------------------

test("validateConfigValue: unknown key → did-you-mean + pointer to list", () => {
  const err = validateConfigValue("routing_stratgy", "fastest");
  assert.ok(err);
  assert.match(err, /Unknown config key 'routing_stratgy'/);
  assert.match(err, /Did you mean 'routing_strategy'/);
  assert.match(err, /Run `xrouter config list`/);
});

test("validateConfigValue: version is read-only", () => {
  const err = validateConfigValue("version", "2");
  assert.ok(err);
  assert.match(err, /read-only/);
});

test("validateConfigValue: routing_strategy accepts all enum values", () => {
  for (const value of ["optimal", "balanced", "cheapest", "fastest", "reliable", "weighted", "random", "round-robin"]) {
    assert.equal(validateConfigValue("routing_strategy", value), null);
  }
});

test("validateConfigValue: routing_strategy typo → did-you-mean", () => {
  const err = validateConfigValue("routing_strategy", "fast");
  assert.ok(err);
  assert.match(err, /not a valid routing strategy/);
  assert.match(err, /Did you mean 'fastest'/);
  assert.match(err, /Valid values: optimal, balanced, cheapest, fastest/);
});

test("validateConfigValue: removed context-management keys are refused with the removal notice", () => {
  for (const key of REMOVED_CONFIG_KEYS) {
    const err = validateConfigValue(key, "whatever");
    assert.ok(err, `${key} must be refused`);
    assert.match(err, new RegExp(`'${key}' was removed from xrouter`));
    assert.match(err, /context management now belongs to/);
  }
});

test("validateConfigValue: removed keys are no longer known keys", () => {
  for (const key of REMOVED_CONFIG_KEYS) {
    assert.equal(CONFIG_KEY_NAMES.includes(key), false);
  }
});

test("validateConfigValue: context typo is now a plain unknown key (no did-you-mean)", () => {
  const err = validateConfigValue("context_optimizerr", "router");
  assert.ok(err);
  assert.match(err, /Unknown config key 'context_optimizerr'/);
  assert.doesNotMatch(err, /Did you mean/);
});

test("removedKeyError names the key and the migration path", () => {
  const err = removedKeyError("historian_model");
  assert.match(err, /'historian_model' was removed from xrouter/);
  assert.match(err, /delete the key from config\.json/);
});

test("validateConfigValue: default_agent and default_circuit pass schema validation", () => {
  // Structurally valid keys; the live checks (agent registry, catalog)
  // happen in the CLI layer, so the schema accepts any string here.
  assert.equal(validateConfigValue("default_agent", "opencode"), null);
  assert.equal(validateConfigValue("default_circuit", "cv-anything"), null);
});

// ---------------------------------------------------------------------------
// unknownKeyError / CONFIG_KEYS metadata
// ---------------------------------------------------------------------------

test("unknownKeyError: no suggestion for unrelated keys", () => {
  const err = unknownKeyError("nope");
  assert.match(err, /Unknown config key 'nope'/);
  assert.doesNotMatch(err, /Did you mean/);
});

test("CONFIG_KEYS: every key is listed in CONFIG_KEY_NAMES, version read-only", () => {
  assert.deepEqual(CONFIG_KEY_NAMES, [
    "version",
    "default_agent",
    "default_circuit",
    "routing_strategy",
    "zdr_only",
    "prefer_zdr",
    "preferred_country",
    "proxy_port",
  ]);
  assert.equal(CONFIG_KEYS.version.readonly, true);
  assert.equal(CONFIG_KEYS.routing_strategy.default, "optimal");
  assert.equal(CONFIG_KEYS.zdr_only.default, "false");
  assert.equal(CONFIG_KEYS.default_agent.default, undefined);
});

// ---------------------------------------------------------------------------
// normalizeConfig
// ---------------------------------------------------------------------------

test("normalizeConfig: unknown keys are dropped with a warning", () => {
  const { config, warnings } = normalizeConfig({
    version: 1,
    routing_strategy: "cheapest",
    typo_key: "x",
  } as never);
  assert.equal("typo_key" in config, false);
  assert.equal(config.routing_strategy, "cheapest");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /typo_key/);
});

test("normalizeConfig: version defaults to 1 when absent", () => {
  const { config } = normalizeConfig({ routing_strategy: "fastest" } as never);
  assert.equal(config.version, 1);
});

test("normalizeConfig: invalid enum value throws with valid values", () => {
  assert.throws(
    () => normalizeConfig({ version: 1, routing_strategy: "speedy" } as never),
    /not a valid routing strategy[\s\S]*Valid values: optimal, balanced, cheapest, fastest/,
  );
});

test("normalizeConfig: valid full config passes through unchanged", () => {
  const raw: XrouterConfig = {
    version: 1,
    default_agent: "opencode",
    default_circuit: "cv-test",
    routing_strategy: "reliable",
    zdr_only: true,
  };
  const { config, warnings } = normalizeConfig(raw);
  assert.deepEqual(config, raw);
  assert.deepEqual(warnings, []);
});

test("normalizeConfig: removed keys load fine — dropped with one removal notice each", () => {
  const { config, warnings } = normalizeConfig({
    version: 1,
    routing_strategy: "fastest",
    input_optimizer: "llmtrim",
    context_optimizer: "router",
    historian_model: "cv-historian",
    context_recency_tokens: 24000,
    context_compact_threshold: 16000,
  } as never);
  // Never fatal, and never copied into the live config.
  assert.equal("input_optimizer" in config, false);
  assert.equal("context_optimizer" in config, false);
  assert.equal("historian_model" in config, false);
  assert.equal("context_recency_tokens" in config, false);
  assert.equal("context_compact_threshold" in config, false);
  assert.equal(config.routing_strategy, "fastest");
  assert.equal(warnings.length, 5);
  for (const w of warnings) {
    assert.match(w, /was removed from xrouter/);
  }
});

// ---------------------------------------------------------------------------
// readConfig hardening (project.ts)
// ---------------------------------------------------------------------------

/** Write raw text to config.json, creating the config dir if needed. */
function writeConfigFile(text: string): void {
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), text);
}

/** Run `fn` with `process.exit` replaced by a throwing sentinel. */
function captureExit<T>(fn: () => T): { error: unknown; stderr: string[] } {
  const origExit = process.exit;
  const origErr = console.error;
  const stderr: string[] = [];
  const sentinel = new Error("process.exit called");
  let error: unknown;
  process.exit = (() => {
    throw sentinel;
  }) as unknown as typeof process.exit;
  console.error = (...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  };
  try {
    fn();
  } catch (err) {
    error = err;
  } finally {
    process.exit = origExit;
    console.error = origErr;
  }
  return { error, stderr };
}

test("readConfig: malformed JSON → actionable error naming the file, exit 1", () => {
  const { cleanup } = withTempConfigHome();
  try {
    writeConfigFile('{ "version": 1,');
    const { error, stderr } = captureExit(() => readConfig());
    assert.ok(error instanceof Error);
    assert.match((error as Error).message, /process\.exit called/);
    const out = stderr.join("\n");
    assert.match(out, /config\.json is not valid JSON/);
    assert.match(out, /xrouter init --force/);
  } finally {
    cleanup();
  }
});

test("readConfig: out-of-enum value → error listing valid values, exit 1", () => {
  const { cleanup } = withTempConfigHome();
  try {
    writeConfigFile(JSON.stringify({ version: 1, routing_strategy: "turbo" }));
    const { error, stderr } = captureExit(() => readConfig());
    assert.ok(error instanceof Error);
    const out = stderr.join("\n");
    assert.match(out, /routing strategy/);
    assert.match(out, /Valid values: optimal, balanced, cheapest, fastest/);
    assert.match(out, /xrouter init --force/);
  } finally {
    cleanup();
  }
});

test("readConfig: unknown key dropped with warning, known keys intact", () => {
  const { cleanup } = withTempConfigHome();
  const origErr = console.error;
  const stderr: string[] = [];
  console.error = (...args: unknown[]) => {
    stderr.push(args.map(String).join(" "));
  };
  try {
    writeConfigFile(
      JSON.stringify({ version: 1, routing_strategy: "cheapest", future_key: 1 }),
    );
    const config = readConfig();
    assert.equal(config.routing_strategy, "cheapest");
    assert.equal("future_key" in config, false);
    assert.equal(stderr.length, 1);
    assert.match(stderr[0], /future_key/);
  } finally {
    console.error = origErr;
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// write → read → unset round-trip (project level)
// ---------------------------------------------------------------------------

test("config round-trip: set, effective value, unset, back to default", () => {
  const { cleanup } = withXrouterConfigHome({ version: 1, routing_strategy: "fastest" });
  try {
    // set: write routing_strategy = cheapest
    let config = readConfig();
    (config as unknown as Record<string, unknown>).routing_strategy = "cheapest";
    writeConfig(config);
    assert.equal(readConfig().routing_strategy, "cheapest");

    // unset: delete the key, file no longer mentions it
    config = readConfig();
    delete (config as unknown as Record<string, unknown>).routing_strategy;
    writeConfig(config);
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Record<string, unknown>;
    assert.equal("routing_strategy" in raw, false);
  } finally {
    cleanup();
  }
});

test("config round-trip: set default_circuit, then unset returns to Auto Route", () => {
  const { cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    let config = readConfig();
    (config as unknown as Record<string, unknown>).default_circuit = "cv-test-circuit";
    writeConfig(config);
    assert.equal(readConfig().default_circuit, "cv-test-circuit");

    config = readConfig();
    delete (config as unknown as Record<string, unknown>).default_circuit;
    writeConfig(config);
    assert.equal(readConfig().default_circuit, undefined);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// cmdConfigSet: default_circuit accepts a catalog family id (auto-route)
// ---------------------------------------------------------------------------

// bin.ts auto-runs main() on import, so import it behind XROUTER_SKIP_MAIN
// (#3847) and drive the exported handler directly. xrouterDir()/getConfigDir()
// resolve XDG_CONFIG_HOME at call time (#3860), so the temp config home
// redirects credentials, catalog cache, and config writes.
process.env.XROUTER_SKIP_MAIN = "1";
const bin = await import("../src/bin.js");
import { manifestHash } from "../src/catalog.js";
import { loadManifest } from "../src/manifest.js";

/** Seed credentials + a fresh catalog cache so cmdConfigSet never hits the network. */
function seedConfigSetFixtures(dir: string, familyIds: string[]): void {
  fs.writeFileSync(
    path.join(dir, "credentials.json"),
    JSON.stringify({
      access_token: "tok",
      refresh_token: "ref",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
      user_uid: "u-test",
      api_base: "https://api.test",
    }),
  );
  // The cache is accepted only when api_base + manifest_hash match what
  // loadCatalog computes, so hash the real bundled manifest here.
  fs.writeFileSync(
    path.join(dir, "catalog-cache.json"),
    JSON.stringify({
      api_base: "https://api.test",
      manifest_hash: manifestHash(loadManifest()),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      families: familyIds.map((id) => ({
        id,
        name: id,
        vendor: "test",
        description: "",
        default: id === "gpt-x",
        circuits: [],
      })),
    }),
  );
}

test("cmdConfigSet: default_circuit accepts a catalog family id", async () => {
  const { dir, cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    seedConfigSetFixtures(dir, ["gpt-x", "glm-5.3"]);
    await bin.cmdConfigSet("default_circuit", "glm-5.3");
    assert.equal(readConfig().default_circuit, "glm-5.3");
  } finally {
    cleanup();
  }
});

test("cmdConfigSet: default_circuit still accepts a circuit uid", async () => {
  const { dir, cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    // Seed the cache with one family holding a single usable circuit so
    // the circuit branch of the validation passes without the network.
    fs.writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({
      access_token: "tok",
      refresh_token: "ref",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "Bearer",
      user_uid: "u-test",
      api_base: "https://api.test",
    }));
    fs.writeFileSync(path.join(dir, "catalog-cache.json"), JSON.stringify({
      api_base: "https://api.test",
      manifest_hash: manifestHash(loadManifest()),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      families: [{
        id: "gpt-x",
        name: "GPT X",
        vendor: "test",
        description: "",
        default: true,
        circuits: [{
          circuit_uid: "c-glm",
          version_uid: "v-1",
          version_state: "RUNNING",
          adaptor_uid: "a-1",
          zero_data_retention: false,
          name: "glm",
          owner_username: "alice",
          description: "",
          family_id: "gpt-x",
          model_id: "gpt-x/alice/glm",
          weight: 1,
          enabled: true,
          pricing: null,
          stats: null,
          available: true,
        }],
      }],
    }));
    await bin.cmdConfigSet("default_circuit", "c-glm");
    assert.equal(readConfig().default_circuit, "c-glm");
  } finally {
    cleanup();
  }
});

test("cmdConfigSet: default_circuit rejects a value that is neither circuit nor family", async () => {
  const { dir, cleanup } = withXrouterConfigHome({ version: 1 });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as typeof process.exit;
  try {
    seedConfigSetFixtures(dir, ["gpt-x"]);
    await assert.rejects(
      () => bin.cmdConfigSet("default_circuit", "not-a-circuit-or-family"),
      ExitError,
    );
    // Rejected before the write.
    assert.equal(readConfig().default_circuit, undefined);
  } finally {
    process.exit = origExit;
    cleanup();
  }
});

/** Thrown by the stubbed process.exit so assertions can catch the exit code. */
class ExitError extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`);
  }
}

// ---------------------------------------------------------------------------
// zdr_only (boolean key)
// ---------------------------------------------------------------------------

test("validateConfigValue: zdr_only accepts true/false, case-insensitive", () => {
  assert.equal(validateConfigValue("zdr_only", "true"), null);
  assert.equal(validateConfigValue("zdr_only", "false"), null);
  assert.equal(validateConfigValue("zdr_only", "TRUE"), null);
  const err = validateConfigValue("zdr_only", "yes");
  assert.ok(err);
  assert.match(err, /'yes' is not a valid zdr_only value \(true or false\)/);
});

test("normalizeConfig: zdr_only booleans pass through, strings canonicalize, junk throws", () => {
  const { config } = normalizeConfig({ version: 1, zdr_only: true });
  assert.equal(config.zdr_only, true);

  const { config: strConfig } = normalizeConfig({ version: 1, zdr_only: "false" } as never);
  assert.equal(strConfig.zdr_only, false);

  assert.throws(
    () => normalizeConfig({ version: 1, zdr_only: "maybe" } as never),
    /'maybe' is not a valid zdr_only value \(true or false\)[\s\S]*\(in config\.json\)/,
  );
  assert.throws(
    () => normalizeConfig({ version: 1, zdr_only: 1 } as never),
    /not a valid zdr_only value[\s\S]*\(in config\.json\)/,
  );
});

test("cmdConfigSet: zdr_only true stores a real boolean; unset removes it", async () => {
  const { cleanup } = withXrouterConfigHome({ version: 1 });
  try {
    await bin.cmdConfigSet("zdr_only", "true");
    assert.equal(readConfig().zdr_only, true);
    // The file holds a JSON boolean, not the string "true".
    const raw = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Record<string, unknown>;
    assert.equal(raw.zdr_only, true);
    assert.equal(typeof raw.zdr_only, "boolean");

    await bin.cmdConfigSet("zdr_only", "false");
    assert.equal(readConfig().zdr_only, false);
  } finally {
    cleanup();
  }
});

test("cmdConfigSet: zdr_only rejects a non-boolean value before writing", async () => {
  const { cleanup } = withXrouterConfigHome({ version: 1 });
  const origExit = process.exit;
  process.exit = ((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as typeof process.exit;
  try {
    await assert.rejects(() => bin.cmdConfigSet("zdr_only", "1"), ExitError);
    assert.equal(readConfig().zdr_only, undefined);
  } finally {
    process.exit = origExit;
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// prefer_zdr / preferred_country
// ---------------------------------------------------------------------------

test("CONFIG_KEYS: prefer_zdr and preferred_country defaults", () => {
  assert.equal(CONFIG_KEYS.prefer_zdr.default, "true");
  assert.equal(CONFIG_KEYS.preferred_country.default, "any");
});

test("validateConfigValue: prefer_zdr accepts booleans only", () => {
  assert.equal(validateConfigValue("prefer_zdr", "true"), null);
  assert.equal(validateConfigValue("prefer_zdr", "false"), null);
  assert.match(validateConfigValue("prefer_zdr", "maybe") ?? "", /true or false/);
});

test("validateConfigValue: preferred_country accepts any or ISO alpha-2", () => {
  assert.equal(validateConfigValue("preferred_country", "any"), null);
  assert.equal(validateConfigValue("preferred_country", "de"), null);
  assert.equal(validateConfigValue("preferred_country", "US"), null);
  const err = validateConfigValue("preferred_country", "usa");
  assert.match(err ?? "", /ISO 3166-1 alpha-2/);
});

test("normalizeConfig: existing configs without the new keys load with defaults", () => {
  const { config, warnings } = normalizeConfig({ version: 1 } as never);
  assert.equal(warnings.length, 0);
  assert.equal(config.prefer_zdr, undefined);
  assert.equal(config.preferred_country, undefined);
});
