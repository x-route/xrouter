/**
 * Metadata and validation for the user-facing `config.json` keys.
 *
 * Drives the `xrouter config` group (list/get/set/unset) and the
 * read-path hardening in `project.ts` — every key has one schema here,
 * so the CLI surface and the file format cannot drift apart.
 *
 * Keys that need external state to validate (`default_agent` against
 * the agent registry, `default_circuit` against the catalog) are
 * validated in `bin.ts` where that state is available; everything
 * schema-local lives here.
 *
 * @module
 */

import { suggestCommand } from "./ui/suggest.js";
import type { XrouterConfig } from "./types.js";

/** Valid `routing_strategy` values. */
export const ROUTING_STRATEGIES: readonly string[] = [
  "optimal",
  "balanced",
  "cheapest",
  "fastest",
  "reliable",
  "weighted",
  "random",
  "round-robin",
];

/**
 * Keys removed when xrouter exited context management: xrouter now routes,
 * bills, and records — it never touches request bodies, and context
 * management belongs to the agent harness.
 */
export const REMOVED_CONFIG_KEYS: readonly string[] = [
  "input_optimizer",
  "context_optimizer",
  "historian_model",
  "context_recency_tokens",
  "context_compact_threshold",
];

/** Notice for a config key that no longer exists (set/get/read path). */
export function removedKeyError(key: string): string {
  return (
    `'${key}' was removed from xrouter — context management now belongs to ` +
    "your agent harness (its built-in compaction, or a plugin you install " +
    "there). You can delete the key from config.json."
  );
}

/** Boolean config keys: `config set` accepts only `true`/`false`. */
export const BOOLEAN_CONFIG_KEYS: readonly string[] = [
  "zdr_only",
  "prefer_zdr",
];

/** Describes one `config.json` key. */
export interface ConfigKeyInfo {
  /** `true` when `config set` refuses the key (schema-managed). */
  readonly?: boolean;
  /** Effective value when the key is absent from the file. */
  default?: string;
  /** One-line description shown by `xrouter config list --help`. */
  description: string;
}

/** Schema for every user-facing key, in display order. */
export const CONFIG_KEYS: Record<string, ConfigKeyInfo> = {
  version: {
    readonly: true,
    description: "Config schema version (managed by xrouter)",
  },
  default_agent: {
    description: "Agent launched by bare `xrouter`",
  },
  default_circuit: {
    description: "Default model circuit UID (unset = Auto Route)",
  },
  routing_strategy: {
    default: "optimal",
    description: "How circuits are picked: " + ROUTING_STRATEGIES.join(", "),
  },
  zdr_only: {
    default: "false",
    description: "Only route to zero-data-retention circuits (true/false)",
  },
  prefer_zdr: {
    default: "true",
    description:
      "Prefer zero-data-retention circuits when ranking (true/false)",
  },
  preferred_country: {
    default: "any",
    description:
      "Prefer circuits hosted in one country (ISO alpha-2, e.g. US) or any",
  },
  proxy_port: {
    default: "19770",
    description:
      "Preferred local port for the session proxy (abacus's fixed provider base URL)",
  },
};

/** All key names, in display order (candidate list for did-you-mean). */
export const CONFIG_KEY_NAMES: readonly string[] = Object.keys(CONFIG_KEYS);

/**
 * Error text for an unknown key, with a did-you-mean suggestion when
 * something is close (`routing_stratgy` → `routing_strategy`).
 */
export function unknownKeyError(key: string): string {
  const suggestion = suggestCommand(key, CONFIG_KEY_NAMES);
  const lines = [`Unknown config key '${key}'.`];
  if (suggestion) lines.push(`Did you mean '${suggestion}'?`);
  lines.push("Run `xrouter config list` to see the available keys.");
  return lines.join(" ");
}

/**
 * Parse a boolean config value (`true`/`false`, case-insensitive) to its
 * canonical form. Input is expected to be pre-validated.
 */
export function parseBoolean(value: string): boolean {
  return value.toLowerCase() === "true";
}

/**
 * Validate an enum-style value. Returns `null` when valid, else an
 * actionable multi-line error (valid values + did-you-mean).
 */
export function validateEnum(
  value: string,
  allowed: readonly string[],
  kind: string,
): string | null {
  if (allowed.includes(value)) return null;
  const suggestion = suggestCommand(value, allowed);
  const lines = [`'${value}' is not a valid ${kind}.`];
  if (suggestion) lines.push(`Did you mean '${suggestion}'?`);
  lines.push(`Valid values: ${allowed.join(", ")}.`);
  return lines.join(" ");
}

/**
 * Validate a key/value pair for `config set`, covering the keys whose
 * valid values are schema-local. `default_agent` and `default_circuit`
 * are validated in `bin.ts` against live agent/catalog state; here they
 * are accepted as structurally valid keys. Returns `null` when the
 * write may proceed, else the error text.
 */
export function validateConfigValue(key: string, value: string): string | null {
  if (REMOVED_CONFIG_KEYS.includes(key)) return removedKeyError(key);
  if (!(key in CONFIG_KEYS)) return unknownKeyError(key);
  if (CONFIG_KEYS[key].readonly) {
    return `'${key}' is read-only (managed by xrouter).`;
  }
  if (key === "routing_strategy") {
    return validateEnum(value, ROUTING_STRATEGIES, "routing strategy");
  }
  if (key === "preferred_country") {
    const normalized = value.trim().toUpperCase();
    if (normalized !== "ANY" && !/^[A-Z]{2}$/.test(normalized)) {
      return (
        `'${value}' is not a valid preferred_country value. ` +
        "Use 'any' or an ISO 3166-1 alpha-2 country code (e.g. 'US', 'DE')."
      );
    }
  }
  if (BOOLEAN_CONFIG_KEYS.includes(key)) {
    if (!["true", "false"].includes(value.toLowerCase())) {
      return `'${value}' is not a valid ${key} value (true or false).`;
    }
  }
  if (key === "proxy_port") {
    const port = Number(value);
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      return `'${value}' is not a valid port (1-65535).`;
    }
  }
  return null;
}

/** Result of read-path normalization. */
export interface NormalizedConfig {
  /** The config with unknown keys dropped and known keys type-checked. */
  config: XrouterConfig;
  /** One warning line per dropped unknown key. */
  warnings: string[];
}

/**
 * Normalize a freshly parsed `config.json`: validate the schema-local
 * keys and drop anything unknown. Throws an `Error` with an actionable
 * message (valid values, did-you-mean) when a known key holds an
 * invalid value; unknown keys are only warned about, never fatal —
 * a newer CLI writing an extra key must not lock an older CLI out.
 */
export function normalizeConfig(raw: XrouterConfig): NormalizedConfig {
  const warnings: string[] = [];
  const config = { version: raw.version ?? 1 } as XrouterConfig;

  for (const [key, value] of Object.entries(raw)) {
    if (REMOVED_CONFIG_KEYS.includes(key)) {
      // Removed keys load fine (never fatal) but are dropped with a notice
      // so the user knows to clean up their config.json.
      warnings.push(removedKeyError(key));
      continue;
    }
    if (!CONFIG_KEY_NAMES.includes(key)) {
      warnings.push(unknownKeyError(key));
      continue;
    }
    (config as unknown as Record<string, unknown>)[key] = value;
  }

  const strategy = config.routing_strategy as string | undefined;
  if (strategy !== undefined) {
    const err = validateEnum(strategy, ROUTING_STRATEGIES, "routing strategy");
    if (err) throw new Error(`${err} (in config.json)`);
  }
  for (const key of BOOLEAN_CONFIG_KEYS) {
    const raw = (config as unknown as Record<string, unknown>)[key];
    if (raw === undefined) continue;
    // Hand-edited files may hold "true"/"false" strings — canonicalize
    // them to booleans rather than rejecting the file.
    if (raw === "true" || raw === "false") {
      (config as unknown as Record<string, unknown>)[key] = parseBoolean(raw);
      continue;
    }
    if (typeof raw !== "boolean") {
      throw new Error(
        `'${String(raw)}' is not a valid ${key} value (true or false). (in config.json)`,
      );
    }
  }

  {
    const raw = (config as unknown as Record<string, unknown>).proxy_port;
    if (raw !== undefined && raw !== null) {
      // Hand-edited files may hold a string port — canonicalize.
      const port =
        typeof raw === "string" && /^[0-9]+$/.test(raw) ? Number(raw) : raw;
      if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(
          `'${String(raw)}' is not a valid proxy_port (1-65535). (in config.json)`,
        );
      }
      (config as unknown as Record<string, unknown>).proxy_port = port;
    }
  }

  return { config, warnings };
}
