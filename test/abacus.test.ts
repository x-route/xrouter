/**
 * Tests for the Abacus agent plugin: the env bridge between abacus and
 * the ModelWorks proxy, the spawn spec (protocol pin + passthrough
 * args), the named-provider launch mode with its inline fallback, and
 * the agent metadata the registry surfaces.
 *
 * Pure parts only — the live wire format (chat-completions over the
 * proxy) is exercised by launching `xrouter agent abacus` for real.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  abacusAgent,
  abacusTarget,
  buildAbacusEnv,
  harnessModelRef,
} from "../src/agents/abacus.js";
import { ABACUS_PROVIDER_ID, abacusConfigTomlPath } from "../src/agents/abacus_provider.js";
import type { AgentSessionRuntime } from "../src/agents/session.js";
import type { Catalog, XrouterConfig } from "../src/types.js";
import { withXrouterConfigHome } from "./helpers.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A minimal catalog with one available circuit in the default family. */
function fixtureCatalog(): Catalog {
  return {
    version: 1,
    manifest_hash: "hash",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      {
        id: "gpt-x",
        name: "GPT X",
        vendor: "OpenAI",
        default: true,
        circuits: [
          {
            circuit_uid: "c-gpt-fast",
            version_uid: "cv-gpt-fast",
            version_state: "RUNNING",
            adaptor_uid: "ad-1",
            zero_data_retention: true,
            declared_countries: [],
            detected_countries: [],
            name: "gpt-fast",
            owner_username: "alice",
            description: "",
            family_id: "gpt-x",
            model_id: "gpt-x/alice/gpt-fast",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: true,
          },
        ],
      },
    ],
  };
}

function fixtureRuntime(overrides: Partial<AgentSessionRuntime> = {}): AgentSessionRuntime {
  return {
    name: "abacus",
    proxyPort: 45678,
    apiBase: "https://api.test",
    defaultModel: "gpt-x",
    debug: () => {},
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// The env bridge
// ---------------------------------------------------------------------------

test("buildAbacusEnv: points abacus at the local proxy with the model pinned", () => {
  const env = buildAbacusEnv(45678, "gpt-x");
  assert.equal(env.ABACUS_BASE_URL, "http://127.0.0.1:45678");
  // Dummy key — the proxy replaces the Authorization header wholesale.
  assert.equal(env.ABACUS_API_KEY, "xrouter");
  assert.equal(env.ABACUS_MODEL, "gpt-x");
  assert.equal(Object.keys(env).length, 3);
});

test("buildAbacusEnv: circuit model ids pass through unmodified", () => {
  const env = buildAbacusEnv(1234, "gpt-x/alice/gpt-fast");
  assert.equal(env.ABACUS_MODEL, "gpt-x/alice/gpt-fast");
  assert.equal(env.ABACUS_BASE_URL, "http://127.0.0.1:1234");
});

// ---------------------------------------------------------------------------
// The spawn spec
// ---------------------------------------------------------------------------

test("abacusTarget.prepare: pins chat-completions and passes user args through", () => {
  const isolated = withXrouterConfigHome({ version: 1 });
  try {
    const spec = abacusTarget.prepare(
      "abacus",
      fixtureRuntime(),
      { args: ["-p", "hello"], verbose: false, debug: false, print: false },
    );
    assert.equal(spec.command, "abacus");
    // The protocol pin must come before passthrough args so abacus cannot
    // resolve a different wire format from its own config.
    assert.deepEqual(spec.args, [
      "--protocol",
      "chat-completions",
      "-p",
      "hello",
    ]);
    assert.deepEqual(spec.env, buildAbacusEnv(45678, "gpt-x"));
  } finally {
    isolated.cleanup();
  }
});

test("abacusTarget.prepare: works with empty passthrough args", () => {
  const isolated = withXrouterConfigHome({ version: 1 });
  try {
    const spec = abacusTarget.prepare(
      "abacus",
      fixtureRuntime(),
      { args: [], verbose: false, debug: false, print: false },
    );
    assert.deepEqual(spec.args, ["--protocol", "chat-completions"]);
  } finally {
    isolated.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Named-provider mode (pinned port) vs inline fallback
// ---------------------------------------------------------------------------

test("abacusTarget.prepare: pinned port registers the provider and launches by name", () => {
  const abacusHome = fs.mkdtempSync(path.join(os.tmpdir(), "abacus-home-"));
  process.env.ABACUS_HOME = abacusHome;
  const isolated = withXrouterConfigHome({ version: 1, proxy_port: 45678 });
  try {
    const spec = abacusTarget.prepare(
      "abacus",
      fixtureRuntime({ proxyPort: 45678 }),
      { args: [], verbose: false, debug: false, print: false },
    );
    // -m modelworks/<default family> — abacus resolves it through its
    // own settings, so the header reads modelworks/gpt-x [ Router ], not
    // cli/gpt-x.
    assert.deepEqual(spec.args, [
      "--protocol",
      "chat-completions",
      "-m",
      `${ABACUS_PROVIDER_ID}/gpt-x [ Router ]`,
    ]);
    // No env override — the registration is the whole bridge.
    assert.deepEqual(spec.env, {});

    const toml = fs.readFileSync(abacusConfigTomlPath(), "utf8");
    assert.ok(toml.includes("base_url = \"http://127.0.0.1:45678\""));
    assert.ok(toml.includes("protocol = \"chat-completions\""));
  } finally {
    isolated.cleanup();
    delete process.env.ABACUS_HOME;
    fs.rmSync(abacusHome, { recursive: true, force: true });
  }
});

test("abacusTarget.prepare: a user's own -m passthrough still wins", () => {
  const abacusHome = fs.mkdtempSync(path.join(os.tmpdir(), "abacus-home-"));
  process.env.ABACUS_HOME = abacusHome;
  const isolated = withXrouterConfigHome({ version: 1, proxy_port: 45678 });
  try {
    const spec = abacusTarget.prepare(
      "abacus",
      fixtureRuntime({ proxyPort: 45678 }),
      { args: ["-m", "kojo/some-model"], verbose: false, debug: false, print: false },
    );
    // Our -m comes first, the user's later — abacus (clap) takes the
    // last value, so explicit user choice wins.
    assert.deepEqual(spec.args, [
      "--protocol",
      "chat-completions",
      "-m",
      "modelworks/gpt-x [ Router ]",
      "-m",
      "kojo/some-model",
    ]);
  } finally {
    isolated.cleanup();
    delete process.env.ABACUS_HOME;
    fs.rmSync(abacusHome, { recursive: true, force: true });
  }
});

test("abacusTarget.prepare: busy pinned port falls back to inline env mode", () => {
  const abacusHome = fs.mkdtempSync(path.join(os.tmpdir(), "abacus-home-"));
  process.env.ABACUS_HOME = abacusHome;
  const isolated = withXrouterConfigHome({ version: 1, proxy_port: 45678 });
  try {
    const debugLines: string[] = [];
    const spec = abacusTarget.prepare(
      "abacus",
      fixtureRuntime({ proxyPort: 45679, debug: (l) => debugLines.push(l) }),
      { args: [], verbose: false, debug: false, print: false },
    );
    assert.deepEqual(spec.env, buildAbacusEnv(45679, "gpt-x"));
    assert.deepEqual(spec.args, ["--protocol", "chat-completions"]);
    assert.ok(debugLines.some((l) => l.includes("busy")));
    // No registration happened for the fallback launch.
    assert.ok(!fs.existsSync(abacusConfigTomlPath()));
  } finally {
    isolated.cleanup();
    delete process.env.ABACUS_HOME;
    fs.rmSync(abacusHome, { recursive: true, force: true });
  }
});

test("abacusTarget.prepare: a failed registration falls back to inline env mode", () => {
  // ABACUS_HOME points at a file — mkdirSync fails inside registration.
  const blocker = fs.mkdtempSync(path.join(os.tmpdir(), "abacus-blocker-"));
  const fileAsHome = path.join(blocker, "not-a-dir");
  fs.writeFileSync(fileAsHome, "x");
  process.env.ABACUS_HOME = fileAsHome;
  const isolated = withXrouterConfigHome({ version: 1, proxy_port: 45678 });
  try {
    const debugLines: string[] = [];
    const spec = abacusTarget.prepare(
      "abacus",
      fixtureRuntime({ proxyPort: 45678, debug: (l) => debugLines.push(l) }),
      { args: [], verbose: false, debug: false, print: false },
    );
    assert.deepEqual(spec.env, buildAbacusEnv(45678, "gpt-x"));
    assert.ok(debugLines.some((l) => l.includes("registration failed")));
  } finally {
    isolated.cleanup();
    delete process.env.ABACUS_HOME;
    fs.rmSync(blocker, { recursive: true, force: true });
  }
});

test("abacusTarget.prepare: a pinned circuit model keeps its raw id (no badge)", () => {
  const abacusHome = fs.mkdtempSync(path.join(os.tmpdir(), "abacus-home-"));
  process.env.ABACUS_HOME = abacusHome;
  const isolated = withXrouterConfigHome({ version: 1, proxy_port: 45678 });
  try {
    const spec = abacusTarget.prepare(
      "abacus",
      // default_circuit pinned → circuit model_id, a specific model.
      fixtureRuntime({ proxyPort: 45678, defaultModel: "gpt-x/alice/gpt-fast" }),
      { args: [], verbose: false, debug: false, print: false },
    );
    assert.deepEqual(spec.args, [
      "--protocol",
      "chat-completions",
      "-m",
      "modelworks/gpt-x/alice/gpt-fast",
    ]);
  } finally {
    isolated.cleanup();
    delete process.env.ABACUS_HOME;
    fs.rmSync(abacusHome, { recursive: true, force: true });
  }
});

test("harnessModelRef: families get the [ Router ] badge, circuits do not", () => {
  assert.equal(harnessModelRef("glm-5.3"), "glm-5.3 [ Router ]");
  assert.equal(
    harnessModelRef("glm-5.3/novita/glm-5-3"),
    "glm-5.3/novita/glm-5-3",
  );
});

test("abacusTarget.preferredProxyPort: config override is honored", () => {
  assert.equal(abacusTarget.preferredProxyPort?.({ version: 1, proxy_port: 20444 }), 20444);
  assert.equal(abacusTarget.preferredProxyPort?.({ version: 1 }), 19770);
});

// ---------------------------------------------------------------------------
// Agent plugin metadata + buildConfig
// ---------------------------------------------------------------------------

test("abacusAgent: registry-facing metadata is complete", () => {
  assert.equal(abacusAgent.name, "abacus");
  assert.equal(abacusAgent.binary, "abacus");
  assert.ok(abacusAgent.description.length > 0);
  assert.ok(abacusAgent.installHints.length > 0);
  for (const hint of abacusAgent.installHints) {
    assert.ok(hint.includes("abacus"), `hint should name the binary: ${hint}`);
  }
});

test("abacusAgent.buildConfig: resolves the default model through the catalog", () => {
  const config: XrouterConfig = {
    version: 1,
    routing_strategy: "optimal",
    prefer_zdr: true,
    preferred_country: "any",
  };
  const env = abacusAgent.buildConfig({
    proxyPort: 45678,
    apiBase: "https://api.test",
    getAccessToken: () => "token",
    catalog: fixtureCatalog(),
    config,
  });
  // No default_circuit → the default family id (auto-route).
  assert.equal(env.ABACUS_MODEL, "gpt-x");
  assert.equal(env.ABACUS_BASE_URL, "http://127.0.0.1:45678");
});
