/**
 * OpenCode agent — injects the ModelWorks catalog as a single
 * OpenAI-compatible provider plus the global ModelWorks x.MCP server.
 *
 * @module
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getConfigDir, refreshToken } from "../auth.js";
import { loadCredentials } from "../auth.js";
import {
  circuitDisplayName,
  modelMetaFields,
  resolveDefaultModel as resolveCatalogDefaultModel,
  usdPerMillion,
} from "../catalog.js";
import { fetchRunFromApi } from "../history.js";
import {
  appendMiss,
  appendRunRecord,
  ensureImported,
  isBenched as isLedgerBenched,
  readEvents,
  usageProfile,
} from "../metrics.js";
import {
  deriveSessionSummary,
  renderSessionSummary,
} from "../session_summary.js";
import { openSessionLog } from "../session_log.js";
import { startProxy } from "../proxy.js";
import { CatalogRouter } from "../router.js";
import type {
  Catalog,
  Credentials,
  OpenCodeConfig,
  OpenCodeModel,
  OpenCodeProvider,
  ProxyHandle,
  XrouterConfig,
  RunCircuitInfo,
} from "../types.js";
import { hasBinary, hasBinaryAt } from "./detect.js";
import type { Agent, AgentContext, LaunchOptions, LaunchResult } from "./types.js";

import buildInfo from "../build-info.json" with { type: "json" };
const AGENT_VERSION = buildInfo.version;
const AGENT_BUILD = `${AGENT_VERSION}+${buildInfo.build} (${buildInfo.commit}${buildInfo.dirty ? "-dirty" : ""})`;

/** npm package for OpenAI-compatible providers. */
const OPENAI_COMPATIBLE_PACKAGE = "@opencode/ai/providers/openai-compatible";

/** Resolve the opencode binary: prefer V2 (MCP 2.0 support), fall back to V1. */
function resolveOpencodeBinary(): { bin: string; isV2: boolean } | null {
  if (hasBinary("opencode2")) return { bin: "opencode2", isV2: true };
  const v2Path = path.join(os.homedir(), ".opencode", "bin", "opencode2");
  if (hasBinaryAt(v2Path)) return { bin: v2Path, isV2: true };
  if (hasBinary("opencode")) return { bin: "opencode", isV2: false };
  return null;
}

/** Install methods for opencode, in priority order. */
const OPENCODE_INSTALL = [
  { label: "curl", cmd: "curl -fsSL https://opencode.ai/install | bash", check: () => hasBinary("curl") },
  { label: "npm", cmd: "npm i -g @opencode/cli", check: () => hasBinary("npm") },
  { label: "bun", cmd: "bun install -g @opencode/cli", check: () => hasBinary("bun") },
  { label: "brew", cmd: "brew install opencode", check: () => hasBinary("brew") },
];

/** Resolve the model OpenCode should open with. */
export function resolveDefaultModel(
  config: XrouterConfig,
  catalog: Catalog,
): string {
  return resolveCatalogDefaultModel(config, catalog);
}

/** Build the OpenCode config from the resolved catalog. */
export function buildOpenCodeConfig(
  catalog: Catalog,
  port: number,
  defaultModel?: string | null,
): OpenCodeConfig {
  const proxyBase = `http://localhost:${port}`;
  const provider: OpenCodeProvider = {
    name: "ModelWorks",
    package: OPENAI_COMPATIBLE_PACKAGE,
    settings: {
      baseURL: `${proxyBase}/router/query`,
      // Dummy key — the proxy overrides auth.
      apiKey: "xrouter",
    },
    models: {},
  };

  for (const family of catalog.families) {
    const meta = modelMetaFields(family.meta);

    // Fake family-router model. The proxy recognizes the family id in the
    // request's `model` field and routes to a real circuit.
    const routerModel: OpenCodeModel = {
      name: `[${family.name}] Auto Route`,
      family: family.id,
      ...meta,
    };
    const floor = familyPriceFloorForOpenCode(family);
    if (floor) {
      routerModel.cost = {
        input: usdPerMillion(floor.input),
        output: usdPerMillion(floor.output),
      };
    }
    provider.models[family.id] = routerModel;

    // Pinned circuit entries.
    for (const circuit of family.circuits) {
      if (!circuit.available || !circuit.enabled) continue;
      const model: OpenCodeModel = {
        name: circuitModelName(family.name, circuitDisplayName(circuit)),
        family: family.id,
        ...meta,
      };
      if (circuit.pricing) {
        model.cost = {
          input: usdPerMillion(circuit.pricing.input_per_token),
          output: usdPerMillion(circuit.pricing.output_per_token),
        };
        if (circuit.pricing.cache_read_per_token !== null) {
          model.cost.cache = {
            read: usdPerMillion(circuit.pricing.cache_read_per_token),
          };
        }
      }
      provider.models[circuit.model_id] = model;
    }
  }

  const config: OpenCodeConfig = {
    $schema: "https://opencode.ai/config.json",
    mcp: {
      servers: {
        "ModelWorks x.MCP": {
          type: "remote",
          url: `${proxyBase}/api/x.mcp`,
          oauth: false,
          // x.mcp requires MCP 2.0 (server/discover) and rejects the legacy
          // initialize handshake.
          protocol: "2026-07-28",
          headers: {
            Authorization: "Bearer xrouter",
          },
        },
      },
    },
    providers: {
      modelworks: provider,
    },
  };

  if (defaultModel) {
    config.model = `modelworks/${defaultModel}`;
  }

  return config;
}

/** Display name for a circuit: `[Family] owner/circuit`. */
function circuitModelName(
  familyName: string,
  circuitName: string,
): string {
  return `[${familyName}] ${circuitName}`;
}

function familyPriceFloorForOpenCode(
  family: Catalog["families"][number],
): { input: number; output: number } | null {
  const priced = family.circuits.filter(
    (c) => c.available && c.enabled && c.pricing,
  );
  if (priced.length === 0) return null;
  return {
    input: Math.min(...priced.map((c) => c.pricing!.input_per_token)),
    output: Math.min(...priced.map((c) => c.pricing!.output_per_token)),
  };
}

/** Describe the injection decision for `--print` output. */
export interface InjectionSummary {
  injected: Array<{ circuit_uid: string; name: string; model_id: string }>;
  skipped: Array<{ circuit_uid: string; name: string; reason: string }>;
}

export function summarizeInjection(catalog: Catalog): InjectionSummary {
  const injected: InjectionSummary["injected"] = [];
  const skipped: InjectionSummary["skipped"] = [];

  for (const family of catalog.families) {
    for (const circuit of family.circuits) {
      if (circuit.available && circuit.enabled && circuit.adaptor_uid) {
        injected.push({
          circuit_uid: circuit.circuit_uid,
          name: circuitModelName(family.name, circuitDisplayName(circuit)),
          model_id: circuit.model_id,
        });
      } else {
        skipped.push({
          circuit_uid: circuit.circuit_uid,
          name: circuit.name,
          reason: circuit.error ?? "disabled",
        });
      }
    }
  }

  return { injected, skipped };
}

/** Print install hints when the `opencode` binary is missing. */
function printInstallHint(): void {
  console.error("\n✗ opencode is not installed.\n");
  console.error("Install with one of:");
  for (const method of OPENCODE_INSTALL) {
    const detected = method.check() ? " (detected)" : "";
    console.error(`  ${method.label.padEnd(5)} ${method.cmd}${detected}`);
  }
  console.error("");
}

/** Build a run-history lookup from the catalog. */
function buildRunCircuitLookup(
  catalog: Catalog,
): Record<string, RunCircuitInfo> {
  const lookup: Record<string, RunCircuitInfo> = {};
  for (const family of catalog.families) {
    for (const circuit of family.circuits) {
      lookup[circuit.circuit_uid] = {
        circuit_name: circuit.name,
        owner_username: circuit.owner_username,
      };
    }
  }
  return lookup;
}

/** Resolve the caller's username from the API (for run history records). */
async function resolveCallerUsername(creds: Credentials): Promise<string> {
  try {
    const res = await fetch(`${creds.api_base}/api/users/token`, {
      headers: { Authorization: `Bearer ${creds.access_token}` },
    });
    if (res.ok) {
      const body = (await res.json()) as { payload?: { username?: string } };
      return body.payload?.username ?? creds.user_uid;
    }
  } catch {
    // Fall back to user_uid.
  }
  return creds.user_uid;
}

/** Everything needed to launch an OpenCode-based app through the proxy. */
export interface OpenCodeSessionTarget {
  /** Name used in logs. */
  name: string;
  /** Resolve the app/binary. Return null when it is not installed. */
  resolve(): unknown | null;
  /** Human-readable resolution for `--debug`. */
  describe?(resolved: unknown): string;
  /** Print install instructions when `resolve()` returns null. */
  printInstallHint(): void;
  /** Build the spawn command after the config file is written. */
  spawn(
    resolved: unknown,
    configFile: string,
    opts: LaunchOptions,
  ): OpenCodeSpawnSpec;
  /** Restore any external state (e.g. desktop service env) after exit. */
  cleanup?(): void;
}

export interface OpenCodeSpawnSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * Start the local proxy, write an OpenCode config, launch the target, and
 * keep everything alive until it exits.
 */
export async function runOpenCodeSession(
  ctx: AgentContext,
  opts: LaunchOptions,
  target: OpenCodeSessionTarget,
): Promise<LaunchResult> {
  const resolved = target.resolve();
  if (opts.debug) {
    const label = resolved
      ? (target.describe?.(resolved) ?? "installed")
      : "null";
    console.error(`[xrouter] resolved ${target.name}: ${label}`);
  }
  if (!opts.print && !resolved) {
    target.printInstallHint();
    return { exitCode: 1, proxyPort: 0 };
  }

  // Debug log file.
  let debugFd: number | undefined;
  let debugPath: string | undefined;
  const writeDebug = (entry: string) => {
    if (debugFd !== undefined) {
      fs.writeSync(debugFd, entry + "\n");
    }
  };
  if (opts.debug && !opts.print) {
    debugPath = path.join(getConfigDir(), "debug.log");
    try {
      fs.writeFileSync(debugPath, "");
      debugFd = fs.openSync(debugPath, "a");
    } catch {
      debugPath = `/tmp/xrouter-debug-${Date.now()}.log`;
      fs.writeFileSync(debugPath, "");
      debugFd = fs.openSync(debugPath, "a");
    }
    process.stderr.write(`[xrouter] debug log: ${debugPath}\n`);
  }

  const zdrOnly = ctx.config.zdr_only === true;

  // Metrics ledger — the single source of truth for routing stats. Import
  // legacy run files once (idempotent), then derive the usage profile that
  // drives `optimal` pricing and wire the ledger-backed router hooks.
  const familyOfCircuit = new Map<string, string>();
  for (const family of ctx.catalog.families) {
    for (const circuit of family.circuits) {
      familyOfCircuit.set(circuit.circuit_uid, family.id);
    }
  }
  const resolveFamily = (circuitUid: string): string | null =>
    familyOfCircuit.get(circuitUid) ?? null;
  ensureImported(resolveFamily);
  // Session mark for the exit summary: everything appended from here on
  // belongs to this session (the legacy import has already run).
  const sessionStartMark = readEvents().length;
  const profile = usageProfile();

  // Persistent narrative log for this session (~/.config/xrouter/logs/):
  // routed requests, misses, refreshes — so "what did xrouter do?" is
  // answerable after the fact. Best-effort by construction.
  const sessionLog = openSessionLog();
  sessionLog.log("launch", {
    agent: target.name,
    api_base: ctx.apiBase,
    strategy: ctx.config.routing_strategy ?? "optimal",
    prefer_zdr: ctx.config.prefer_zdr !== false,
    preferred_country: ctx.config.preferred_country ?? "any",
    catalog_generated_at: ctx.catalog.generated_at,
    catalog_expires_at: ctx.catalog.expires_at,
    stale_catalog: Date.parse(ctx.catalog.expires_at) < Date.now(),
  });

  const router = new CatalogRouter(
    ctx.catalog,
    ctx.config.routing_strategy ?? "optimal",
    zdrOnly,
    {
      profile,
      isBenched: (uid) => isLedgerBenched(uid),
      onMiss: (uid, reason) =>
        appendMiss({
          circuit_uid: uid,
          family_id: resolveFamily(uid),
          reason,
        }),
      preferZdr: ctx.config.prefer_zdr !== false,
      preferredCountry: ctx.config.preferred_country ?? "any",
    },
  );
  if (zdrOnly) {
    // zdr_only guarantees privacy at the cost of availability: warn
    // at launch when a family's entire circuit set retains data, so
    // requests to it will dead-end instead of failing silently.
    for (const family of ctx.catalog.families) {
      const routable = family.circuits.filter(
        (c) => c.available && c.enabled && c.adaptor_uid,
      );
      if (routable.length > 0 && !routable.some((c) => c.zero_data_retention)) {
        process.stderr.write(
          `[xrouter] zdr_only: family '${family.id}' has no zero-data-retention circuits — its requests will fail.\n`,
        );
      }
    }
  }
  const runLookup = buildRunCircuitLookup(ctx.catalog);

  // The wire is never touched: the proxy routes, bills, and records.
  // Context management belongs to the agent harness.

  // Run-record fetches still in flight at exit — the exit summary drains
  // them (bounded) so the last runs land in the ledger before it's read.
  const pendingRunFetches = new Set<Promise<unknown>>();

  const proxy: ProxyHandle = await startProxy({
    apiBase: ctx.apiBase,
    getAccessToken: ctx.getAccessToken,
    refreshToken,
    router,
    onLog:
      opts.verbose || opts.debug
        ? (method, path, status) => {
            process.stderr.write(`[xrouter] ${method} ${path} → ${status}\n`);
          }
        : undefined,
    onDebug: opts.debug ? (entry: string) => writeDebug(entry) : undefined,
    onSessionEvent: (type, data) => sessionLog.log(type, data),
    onRunComplete: opts.print
      ? undefined
      : (runUid: string, servedIndex: number) => {
          const fetch = (async () => {
            try {
              const creds = loadCredentials();
              if (!creds) return;
              const callerUsername = await resolveCallerUsername(creds);
              const record = await fetchRunFromApi(
                runUid,
                creds,
                runLookup,
                callerUsername,
              );
              if (record) {
                appendRunRecord(record, {
                  family_id: resolveFamily(record.circuit_uid),
                  served_index: servedIndex,
                });
              }
            } catch {
              // Silent — don't crash the proxy on history save failures.
            }
          })();
          pendingRunFetches.add(fetch);
          void fetch.finally(() => pendingRunFetches.delete(fetch));
        },
  });

  if (opts.verbose || opts.debug) {
    process.stderr.write(
      `[xrouter] proxy listening on http://localhost:${proxy.port} → ${ctx.apiBase}\n`,
    );
  }

  const defaultModel = resolveDefaultModel(ctx.config, ctx.catalog);
  const openCodeConfig = buildOpenCodeConfig(
    ctx.catalog,
    proxy.port,
    defaultModel,
  );
  const configJson = JSON.stringify(openCodeConfig, null, 2);
  const summary = summarizeInjection(ctx.catalog);

  if (opts.print) {
    console.log(`Proxy: http://localhost:${proxy.port} → ${ctx.apiBase}`);
    console.log("");
    console.log("Injected OpenCode config (OPENCODE_CONFIG):");
    console.log(configJson);
    console.log("");
    console.log(
      `Injected ${summary.injected.length} circuit(s) into the modelworks provider:`,
    );
    for (const c of summary.injected) {
      console.log(`  ✓ ${c.name} → ${c.model_id}`);
    }
    if (summary.skipped.length > 0) {
      console.log(`Skipped ${summary.skipped.length} circuit(s):`);
      for (const c of summary.skipped) {
        console.log(`  ✗ ${c.name} (${c.circuit_uid}) — ${c.reason}`);
      }
    }
    proxy.close();
    return { exitCode: null, proxyPort: proxy.port };
  }

  const configFile = path.join(
    os.tmpdir(),
    `xrouter-${target.name}-config-v${AGENT_VERSION}-${Date.now()}-${proxy.port}.json`,
  );
  fs.writeFileSync(configFile, configJson);

  const spawnSpec = target.spawn(resolved, configFile, opts);

  if (opts.debug) {
    writeDebug(`=== xrouter startup ${new Date().toISOString()} ===`);
    writeDebug(`xrouter version: ${AGENT_BUILD}`);
    writeDebug(`xrouter PID: ${process.pid}`);
    writeDebug(
      `${target.name} command: ${spawnSpec.command} ${spawnSpec.args.join(" ")}`,
    );
    writeDebug(`config file: ${configFile}`);
    writeDebug(`config:\n${configJson}`);
    writeDebug("");
  }

  if (opts.debug || opts.verbose) {
    console.error(
      `[xrouter] spawning ${target.name}: ${spawnSpec.command} ${spawnSpec.args.join(" ")}`,
    );
    console.error(`[xrouter] OPENCODE_CONFIG: ${configFile}`);
    console.error(`[xrouter] xrouter PID: ${process.pid}`);
  }
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    stdio: "inherit",
    env: {
      ...process.env,
      OPENCODE_CONFIG: configFile,
      OPENCODE_CONFIG_CONTENT: "",
      XROUTER_API_KEY: "xrouter",
      ...spawnSpec.env,
    },
  });

  if (opts.debug || opts.verbose) {
    child.on("spawn", () => {
      console.error(`[xrouter] ${target.name} PID: ${child.pid}`);
    });
  }

  const forwardSignal = (sig: NodeJS.Signals) => {
    if (!child.killed) child.kill(sig);
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  const exitCode: number = await new Promise((resolve) => {
    child.on("exit", (code) => {
      resolve(code ?? 0);
    });
    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        target.printInstallHint();
      } else {
        console.error(`${target.name} failed to start: ${err.message}`);
      }
      resolve(1);
    });
  });

  target.cleanup?.();

  sessionLog.log("exit", { exit_code: exitCode });

  try {
    fs.unlinkSync(configFile);
  } catch {
    // Ignore cleanup errors.
  }

  proxy.close();

  // Session summary (never in --print mode, where history recording is
  // off): drain the last in-flight run fetches, read the ledger delta,
  // print one line per serving circuit. Best-effort — a summary failure
  // must never change the exit code.
  if (!opts.print) {
    try {
      await Promise.race([
        Promise.allSettled([...pendingRunFetches]),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      const summary = deriveSessionSummary(
        readEvents(),
        sessionStartMark,
        proxy.routedRequests(),
        ctx.catalog,
      );
      process.stderr.write(renderSessionSummary(summary) + "\n");
    } catch {
      // Ignore — the summary is cosmetic.
    }
  }

  if (debugFd !== undefined) {
    try {
      fs.closeSync(debugFd);
    } catch {
      // Ignore.
    }
  }

  return { exitCode, proxyPort: proxy.port };
}

interface ResolvedOpencodeBinary {
  bin: string;
  isV2: boolean;
}

const opencodeTarget: OpenCodeSessionTarget = {
  name: "opencode",
  resolve: () => resolveOpencodeBinary(),
  describe(resolved) {
    const r = resolved as ResolvedOpencodeBinary;
    return `${r.bin} (V${r.isV2 ? "2" : "1"})`;
  },
  printInstallHint,
  spawn(resolved, _configFile, opts) {
    const r = resolved as ResolvedOpencodeBinary;
    return {
      command: r.bin,
      args: r.isV2
        ? ["--standalone", "--log-level", "debug", ...opts.args]
        : ["--log-level", "debug", ...opts.args],
    };
  },
};

/** The OpenCode agent plugin. */
export const opencodeAgent: Agent = {
  name: "opencode",
  description: "Launch OpenCode with ModelWorks circuits as model providers",
  binary: "opencode",
  installHints: OPENCODE_INSTALL.map((m) => `${m.label}: ${m.cmd}`),

  buildConfig(ctx: AgentContext): Record<string, string> {
    const defaultModel = resolveDefaultModel(ctx.config, ctx.catalog);
    const config = buildOpenCodeConfig(ctx.catalog, ctx.proxyPort, defaultModel);
    return {
      OPENCODE_CONFIG: JSON.stringify(config, null, 2),
    };
  },

  async launch(ctx: AgentContext, opts: LaunchOptions): Promise<LaunchResult> {
    return runOpenCodeSession(ctx, opts, opencodeTarget);
  },
};
