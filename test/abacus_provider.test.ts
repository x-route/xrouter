/**
 * Tests for the named-provider registration in abacus's config
 * (agents/abacus_provider.ts): the TOML table surgery must hold the
 * provider fields, stay byte-identical outside our section, survive
 * every neighbor shape (no file, sections above, sections below,
 * trailing-newline variants), and be idempotent.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  ABACUS_PROVIDER_ID,
  DEFAULT_ABACUS_PROXY_PORT,
  abacusConfigTomlPath,
  abacusHomeDir,
  abacusProxyPort,
  registerAbacusProvider,
  upsertAbacusProviderTOML,
} from "../src/agents/abacus_provider.js";

const BASE_URL = "http://127.0.0.1:19770";

/** The provider table exactly as registration should render it. */
function table(baseUrl = BASE_URL): string {
  return [
    `[providers.${ABACUS_PROVIDER_ID}]`,
    `name = "ModelWorks via xrouter"`,
    `base_url = "${baseUrl}"`,
    `protocol = "chat-completions"`,
  ].join("\n");
}

/** Every registered result must contain the provider fields, in a
 * `[providers.modelworks]` section, parseable as TOML tables by line. */
function assertTablePresent(text: string, baseUrl = BASE_URL): void {
  assert.ok(text.includes(`[providers.${ABACUS_PROVIDER_ID}]`));
  assert.ok(text.includes(`base_url = "${baseUrl}"`));
  assert.ok(text.includes(`protocol = "chat-completions"`));
}

// ---------------------------------------------------------------------------
// Append (first registration)
// ---------------------------------------------------------------------------

test("upsert: empty text becomes just our table", () => {
  const out = upsertAbacusProviderTOML("", BASE_URL);
  assert.equal(out, table() + "\n");
});

test("upsert: appends after existing content, leaving it byte-identical", () => {
  const existing = 'model = "kojo/gpt-x"\ntheme = "dark"\n';
  const out = upsertAbacusProviderTOML(existing, BASE_URL);
  assert.ok(out.startsWith('model = "kojo/gpt-x"\ntheme = "dark"\n\n'));
  assert.ok(out.endsWith("\n" + table() + "\n"));
  // The original text appears as an untouched prefix.
  assert.ok(out.startsWith(existing));
});

test("upsert: appending collapses repeated trailing blank lines", () => {
  const out = upsertAbacusProviderTOML("model = \"a/b\"\n\n\n", BASE_URL);
  assert.ok(out.startsWith('model = "a/b"\n\n'));
  assert.ok(!out.includes("\n\n\n"));
});

// ---------------------------------------------------------------------------
// Replace (port change / re-registration)
// ---------------------------------------------------------------------------

test("upsert: re-registering with the same values is a no-op", () => {
  const once = upsertAbacusProviderTOML("model = \"a/b\"\n", BASE_URL);
  assert.equal(upsertAbacusProviderTOML(once, BASE_URL), once);
});

test("upsert: replaces an existing table in place, neighbors untouched", () => {
  const existing = [
    'model = "a/b"',
    "",
    "[providers.kojo]",
    'name = "Kojo"',
    'base_url = "https://kojo.sh/v1"',
    "",
    `[providers.${ABACUS_PROVIDER_ID}]`,
    'name = "old"',
    'base_url = "http://127.0.0.1:1"',
    'protocol = "chat-completions"',
    "",
    "[ui]",
    "animations = true",
    "",
  ].join("\n");
  const out = upsertAbacusProviderTOML(existing, BASE_URL);
  assert.ok(out.includes("[providers.kojo]"));
  assert.ok(out.includes('base_url = "https://kojo.sh/v1"'));
  assert.ok(out.includes("[ui]"));
  assert.ok(out.includes("animations = true"));
  assert.ok(!out.includes('"old"'));
  assert.ok(!out.includes("127.0.0.1:1\","), "stale port is gone");
  assert.ok(out.includes(`[providers.${ABACUS_PROVIDER_ID}]`));
  // Our section still sits between kojo and ui.
  const kojo = out.indexOf("[providers.kojo]");
  const modelworks = out.indexOf(`[providers.${ABACUS_PROVIDER_ID}]`);
  const ui = out.indexOf("[ui]");
  assert.ok(kojo < modelworks && modelworks < ui);
});

test("upsert: a table at EOF (no following section) keeps its trailing newline", () => {
  const existing = `[providers.${ABACUS_PROVIDER_ID}]\nname = "old"\n`;
  const out = upsertAbacusProviderTOML(existing, BASE_URL);
  assert.ok(out.endsWith(table() + "\n"));
  assert.ok(!out.includes('"old"'));
});

test("upsert: a bare table with nothing else is replaced cleanly", () => {
  const existing = `[providers.${ABACUS_PROVIDER_ID}]\n`;
  const out = upsertAbacusProviderTOML(existing, BASE_URL);
  assert.equal(out, table() + "\n");
});

test("upsert: our table first, another provider second", () => {
  const existing = [
    `[providers.${ABACUS_PROVIDER_ID}]`,
    'base_url = "http://127.0.0.1:1"',
    "",
    "[providers.kojo]",
    'name = "Kojo"',
  ].join("\n") + "\n";
  const out = upsertAbacusProviderTOML(existing, BASE_URL);
  // The kojo table survives, after a blank separator line.
  assert.ok(out.includes("[providers.kojo]"));
  assert.ok(out.includes(table()));
  assert.ok(out.indexOf(table()) < out.indexOf("[providers.kojo]"));
  const [ours, kojo] = out.split("[providers.kojo]");
  assert.ok(ours.endsWith("\n\n"));
  assert.ok(kojo.startsWith('\nname = "Kojo"'));
});

// ---------------------------------------------------------------------------
// Port arithmetic
// ---------------------------------------------------------------------------

test("abacusProxyPort: config override wins, else the default", () => {
  assert.equal(abacusProxyPort({ version: 1 }), DEFAULT_ABACUS_PROXY_PORT);
  assert.equal(
    abacusProxyPort({ version: 1, proxy_port: 20444 }),
    20444,
  );
});

// ---------------------------------------------------------------------------
// registerAbacusProvider (filesystem behavior)
// ---------------------------------------------------------------------------

test("registerAbacusProvider: writes ~/.abacus/config.toml, idempotent", () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "abacus-home-"));
  process.env.ABACUS_HOME = home;
  try {
    assert.equal(abacusConfigTomlPath(), path.join(home, "config.toml"));
    registerAbacusProvider(BASE_URL);
    const written = fs.readFileSync(abacusConfigTomlPath(), "utf8");
    assertTablePresent(written);

    // Second registration with the same URL: content unchanged (the
    // upsert is a no-op and the file is not rewritten).
    const first = fs.readFileSync(abacusConfigTomlPath(), "utf8");
    registerAbacusProvider(BASE_URL);
    assert.equal(
      fs.readFileSync(abacusConfigTomlPath(), "utf8"),
      first,
      "idempotent registration must not rewrite the file",
    );

    // Port move rewrites the base_url.
    registerAbacusProvider("http://127.0.0.1:20999");
    assert.ok(
      fs.readFileSync(abacusConfigTomlPath(), "utf8").includes("127.0.0.1:20999"),
    );
  } finally {
    delete process.env.ABACUS_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("registerAbacusProvider: drops abacus's cached model list so /model re-discovers", () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "abacus-home-"));
  process.env.ABACUS_HOME = home;
  try {
    registerAbacusProvider(BASE_URL);
    const cacheDir = path.join(home, "models");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "modelworks.json"), '{"stale": true}');

    // Re-registering (idempotent config) still drops the cache: the
    // cache is a mirror of our live /models answer and must never
    // outlive a session.
    registerAbacusProvider(BASE_URL);
    assert.ok(!fs.existsSync(path.join(cacheDir, "modelworks.json")));
  } finally {
    delete process.env.ABACUS_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("registerAbacusProvider: respects an unwritable directory by throwing", () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "abacus-home-"));
  // A plain file sits where the home *directory* belongs: mkdirSync
  // of <file>/... fails with ENOTDIR, like a read-only $HOME would.
  const blocker = path.join(home, "blocked");
  fs.writeFileSync(blocker, "not a dir");
  process.env.ABACUS_HOME = path.join(blocker, "abacus");
  try {
    assert.throws(() => registerAbacusProvider(BASE_URL));
  } finally {
    delete process.env.ABACUS_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
