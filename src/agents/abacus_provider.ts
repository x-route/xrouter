/**
 * Registration of a named `modelworks` provider in abacus's config.
 *
 * Abacus renders `provider/model` in its header, and any
 * `ABACUS_BASE_URL`/`--base-url` connection gets the hardcoded id
 * `cli` ("command line") — nothing in the environment renames it. The
 * only lever is a stored provider table in `~/.abacus/config.toml`
 * (`[providers.<id>]`), which in turn needs a stable base URL: the
 * session proxy prefers the pinned port computed here, registration
 * runs before each spawn, and a busy pinned port (or a registration
 * failure) degrades that launch to the env-driven inline path.
 *
 * The write is text surgery on just our table, not a TOML parse: the
 * block holds four flat string/enum keys, everything outside the
 * `[providers.modelworks]` section stays byte-identical, and the
 * harness itself regenerates the whole file from memory on save — so
 * a lost registration simply re-registers on the next launch.
 *
 * @module
 */

// Text surgery only — never add a nested table under our section
// without replacing it with a real parser.
// Why: code_comments/sdk-xrouter/abacus-named-provider.md

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { XrouterConfig } from "../types.js";

/** Provider id: this is the `modelworks/` in abacus's header. */
export const ABACUS_PROVIDER_ID = "modelworks";

/** Display name in abacus's /config → Providers list. */
export const ABACUS_PROVIDER_NAME = "ModelWorks via xrouter";

/**
 * The port the session proxy binds for abacus sessions when nothing
 * holds it. Registered base URLs name this constant, so changing it
 * is a user-visible break — existing registrations are rewritten to
 * the effective port on every launch, and a custom `proxy_port`
 * config just moves the same machinery.
 */
export const DEFAULT_ABACUS_PROXY_PORT = 19770;

/** The port an abacus session's proxy should try first. */
export function abacusProxyPort(config: XrouterConfig): number {
  return config.proxy_port ?? DEFAULT_ABACUS_PROXY_PORT;
}

/** `~/.abacus`, honoring `ABACUS_HOME` the same way the harness does. */
export function abacusHomeDir(): string {
  const override = process.env.ABACUS_HOME;
  if (override && override.trim() !== "") return override;
  return path.join(os.homedir(), ".abacus");
}

/** Path of the abacus settings file this module maintains a table in. */
export function abacusConfigTomlPath(): string {
  return path.join(abacusHomeDir(), "config.toml");
}

/** Basic-string TOML value (quote + escape backslash, quote, control). */
function tomlQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

/** The lines of the provider table this module owns, header included. */
function providerTableLines(baseUrl: string): string[] {
  return [
    `[providers.${ABACUS_PROVIDER_ID}]`,
    `name = ${tomlQuote(ABACUS_PROVIDER_NAME)}`,
    `base_url = ${tomlQuote(baseUrl)}`,
    `protocol = "chat-completions"`,
  ];
}

/**
 * Insert or replace the `modelworks` provider table in config.toml
 * text, byte-identical outside our section. Idempotent per (name,
 * base_url): re-registering with the same values returns the input
 * unchanged.
 */
export function upsertAbacusProviderTOML(
  text: string,
  baseUrl: string,
): string {
  // Section bodies end at the next table header (`[...]` at column 0
  // modulo whitespace) — our table holds only flat keys, so nothing
  // of ours can contain one. The one trailing newline (if any) is
  // stripped before splitting and re-appended after joining, so it
  // never masquerades as an empty section line.
  const isHeader = (line: string) => /^\s*\[/.test(line);
  const wanted = providerTableLines(baseUrl);
  const hadTrailingNewline = text.endsWith("\n");
  const body = hadTrailingNewline ? text.slice(0, -1) : text;

  const lines = body.split("\n");
  const headerIndex = lines.findIndex(
    (line) => line.trim() === `[providers.${ABACUS_PROVIDER_ID}]`,
  );

  if (headerIndex === -1) {
    // Append: one blank line separates the section from whatever is
    // above it, and the section always ends the file with a newline.
    const above = body.replace(/\n+$/, "");
    return (above.length > 0 ? above + "\n\n" : "") + wanted.join("\n") + "\n";
  }

  let end = headerIndex + 1;
  while (end < lines.length && !isHeader(lines[end])) end++;
  // A blank line separates this section from a following table; at
  // EOF no separator is needed.
  const replacement = end < lines.length ? [...wanted, ""] : wanted;
  lines.splice(headerIndex, end - headerIndex, ...replacement);
  return lines.join("\n") + (hadTrailingNewline ? "\n" : "");
}

/**
 * Ensure abacus's config names a `modelworks` provider pointing at
 * the proxy's pinned base URL, and drop abacus's cached copy of our
 * model list so the next `/model` refresh picks up the current
 * catalog shape. Throws on unwritable files — the caller falls back
 * to the env-driven inline path for that launch.
 */
export function registerAbacusProvider(baseUrl: string): void {
  const configPath = abacusConfigTomlPath();
  let existing = "";
  try {
    existing = fs.readFileSync(configPath, "utf8");
  } catch {
    // Missing file (first launch) is the append case.
  }
  const next = upsertAbacusProviderTOML(existing, baseUrl);
  if (next === existing) {
    dropStaleCatalogCache();
    return;
  }
  fs.mkdirSync(abacusHomeDir(), { recursive: true });
  fs.writeFileSync(configPath, next);
  dropStaleCatalogCache();
}

/**
 * Forget abacus's cached discovery of our models
 * (`~/.abacus/models/modelworks.json`). The cache is a mirror of
 * this proxy's `/models` answer — the proxy is not running between
 * sessions, so a cached list can only be stale, and the hub
 * re-discovers on demand. Best-effort: an undeletable cache must
 * not fail a launch.
 */
function dropStaleCatalogCache(): void {
  try {
    fs.rmSync(
      path.join(abacusHomeDir(), "models", `${ABACUS_PROVIDER_ID}.json`),
      { force: true },
    );
  } catch {
    // Ignore — the cache refreshes anyway once abacus can write it.
  }
}
