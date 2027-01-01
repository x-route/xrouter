/**
 * OpenCode agent — injects the ModelWorks catalog as a single
 * OpenAI-compatible provider plus the global ModelWorks x.MCP server.
 *
 * The launch pipeline itself (proxy, router, ledger, exit summary) is
 * shared with every other harness — see `session.ts`. This module owns
 * the OpenCode-specific parts: the generated config file, the provider
 * it describes, and the spawn env that points OpenCode at it.
 *
 * @module
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  circuitDisplayName,
  modelMetaFields,
  resolveDefaultModel as resolveCatalogDefaultModel,
  usdPerMillion,
} from "../catalog.js";
import type {
  Catalog,
  OpenCodeConfig,
  OpenCodeModel,
  OpenCodeProvider,
  XrouterConfig,
} from "../types.js";
import { hasBinary, hasBinaryAt } from "./detect.js";
import {
  parseOpencodeSessions,
  withHarnessProbe,
  type HarnessSession,
} from "./resume.js";
import {
  runAgentSession,
  type AgentSessionTarget,
} from "./session.js";
import type {
  Agent,
  AgentContext,
  LaunchOptions,
  LaunchResult,
} from "./types.js";

import buildInfo from "../build-info.json" with { type: "json" };
const AGENT_VERSION = buildInfo.version;

/** npm package for OpenAI-compatible providers. */
const OPENAI_COMPATIBLE_PACKAGE = "@opencode/ai/providers/openai-compatible";
/** Effort levels offered on reasoning-capable rows (models.dev v2 shape). */
const REASONING_EFFORTS = ["low", "medium", "high"];

/** Resolve the opencode binary: prefer V2 (MCP 2.0 support), fall back to V1. */
export function resolveOpencodeBinary(): { bin: string; isV2: boolean } | null {
  if (hasBinary("opencode2")) return { bin: "opencode2", isV2: true };
  const v2Path = path.join(os.homedir(), ".opencode", "bin", "opencode2");
  if (hasBinaryAt(v2Path)) return { bin: v2Path, isV2: true };
  if (hasBinary("opencode")) return { bin: "opencode", isV2: false };
  return null;
}

/** The harness's own sessions, via its CLI (bounded by the caller). */
export async function listOpencodeSessions(): Promise<HarnessSession[] | null> {
  // Probe the RESOLVED binary: V2 machines run opencode2 (a different
  // CLI shape than the `opencode` on PATH — hardcoded "opencode" reads
  // the wrong binary or nothing at all there).
  const resolved = resolveOpencodeBinary();
  if (!resolved) return null;
  return withHarnessProbe(resolved.bin, ["session", "list"], (raw) =>
    parseOpencodeSessions(raw),
  );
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
    // Effort controls show only when a member actually accepts an effort
    // param (the circuit's declared inputs, from the snapshot) — never a
    // fabricated capability claim. Any-member is the rule: auto-route
    // may pick the reasoning member, and a non-reasoning member drops
    // the param at the circuit boundary (harmless).
    const familyReasoning = family.circuits.some((c) => c.reasoning === true);

    // Fake family-router model. The proxy recognizes the family id in the
    // request's `model` field and routes to a real circuit.
    const routerModel: OpenCodeModel = {
      name: `[${family.name}] Auto Route`,
      family: family.id,
      // V2 reads the flat flag; V1 the nested capability below — one
      // config serves both CLI generations.
      reasoning: familyReasoning,
      ...meta,
      // `capabilities.reasoning` in the models.dev v2 shape: V2 builds
      // the effort picker's variants from these levels (Zbe → a$ chain);
      // `supported` alone never mints a picker entry. The chosen level
      // sets reasoningEffort → reasoning_effort in the request body,
      // which the circuits' bridged inputs accept (llmsync PR #339).
      capabilities: {
        ...(meta.capabilities ?? {}),
        reasoning: {
          supported: familyReasoning,
          ...(familyReasoning
            ? { effort: REASONING_EFFORTS }
            : {}),
        },
      },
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
        reasoning: circuit.reasoning === true,
        ...meta,
        capabilities: {
          ...(meta.capabilities ?? {}),
          reasoning: {
            supported: circuit.reasoning === true,
            ...(circuit.reasoning === true
              ? { effort: REASONING_EFFORTS }
              : {}),
          },
        },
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
  /** The harness's own sessions, for the quit-time resume block. */
  listSessions?(): Promise<HarnessSession[] | null>;
}

export interface OpenCodeSpawnSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * Start the local proxy, write an OpenCode config, launch the target, and
 * keep everything alive until it exits. Delegates the harness-agnostic
 * pipeline to `runAgentSession`; the bridge owns the OpenCode config
 * lifecycle (write before spawn, delete after exit).
 */
export async function runOpenCodeSession(
  ctx: AgentContext,
  opts: LaunchOptions,
  target: OpenCodeSessionTarget,
): Promise<LaunchResult> {
  let configFile: string | undefined;

  return runAgentSession(ctx, opts, {
    name: target.name,
    resolve: () => target.resolve(),
    describe: (resolved) => target.describe?.(resolved),
    printInstallHint: () => target.printInstallHint(),
    listSessions: () => target.listSessions?.() ?? Promise.resolve(null),

    prepare(resolved, runtime, o) {
      const config = buildOpenCodeConfig(
        ctx.catalog,
        runtime.proxyPort,
        runtime.defaultModel,
      );
      const configJson = JSON.stringify(config, null, 2);
      configFile = path.join(
        os.tmpdir(),
        `xrouter-${target.name}-config-v${AGENT_VERSION}-${Date.now()}-${runtime.proxyPort}.json`,
      );
      fs.writeFileSync(configFile, configJson);
      runtime.debug(`config file: ${configFile}`);
      runtime.debug(`config:\n${configJson}`);

      const spec = target.spawn(resolved, configFile, o);
      return {
        command: spec.command,
        args: spec.args,
        env: {
          OPENCODE_CONFIG: configFile,
          OPENCODE_CONFIG_CONTENT: "",
          XROUTER_API_KEY: "xrouter",
          ...spec.env,
        },
      };
    },

    printRuntime(runtime) {
      const config = buildOpenCodeConfig(
        ctx.catalog,
        runtime.proxyPort,
        runtime.defaultModel,
      );
      const summary = summarizeInjection(ctx.catalog);
      console.log(
        `Proxy: http://localhost:${runtime.proxyPort} → ${ctx.apiBase}`,
      );
      console.log("");
      console.log("Injected OpenCode config (OPENCODE_CONFIG):");
      console.log(JSON.stringify(config, null, 2));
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
    },

    cleanup() {
      target.cleanup?.();
      if (configFile) {
        try {
          fs.unlinkSync(configFile);
        } catch {
          // Ignore cleanup errors.
        }
      }
    },
  });
}

interface ResolvedOpencodeBinary {
  bin: string;
  isV2: boolean;
}

const opencodeTarget: OpenCodeSessionTarget = {
  listSessions: listOpencodeSessions,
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
  listSessions: listOpencodeSessions,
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
