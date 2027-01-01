/**
 * Shared agent-session runner — the harness-agnostic launch pipeline
 * behind every agent plugin: metrics-ledger bootstrap, session log,
 * router + local proxy, child spawn with signal forwarding, and the
 * exit summary.
 *
 * OpenCode targets (CLI, desktop) implement {@link AgentSessionTarget}
 * by generating a config file; env-driven harnesses (abacus) just
 * return environment variables. Everything that is the same for every
 * harness — routing, billing, run recording, the `--print`/`--debug`
 * plumbing — lives here once, so a new harness cannot let its launch
 * drift from the others.
 *
 * @module
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  getConfigDir,
  getValidAccessToken,
  loadCredentials,
  refreshToken,
} from "../auth.js";
import {
  findCatalogCircuit,
  findCatalogFamily,
  resolveDefaultModel,
} from "../catalog.js";
import { readConfig } from "../project.js";
import {
  renderResumeBlock,
  type HarnessSession,
} from "./resume.js";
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
  fetchWalletDebitsSince,
  renderSessionSummary,
} from "../session_summary.js";
import { openSessionLog } from "../session_log.js";
import { startProxy } from "../proxy.js";
import { createInputOptimizer } from "../optimizer.js";
import { createContextOptimizer } from "../context/index.js";
import type { ContextOptimizer } from "../context/index.js";
import { CatalogRouter } from "../router.js";
import type { Catalog, Credentials, RunCircuitInfo, XrouterConfig } from "../types.js";
import type { AgentContext, LaunchOptions, LaunchResult } from "./types.js";

import buildInfo from "../build-info.json" with { type: "json" };
const XR_BUILD = `${buildInfo.version}+${buildInfo.build} (${buildInfo.commit}${buildInfo.dirty ? "-dirty" : ""})`;

// ---------------------------------------------------------------------------
// Target interface
// ---------------------------------------------------------------------------

/** How to spawn the harness once the proxy is up and routing is ready. */
export interface AgentSpawnSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** Runtime facts a target needs to build its spawn spec. */
export interface AgentSessionRuntime {
  /** The name of the agent being launched (for logs). */
  name: string;
  /** Port of the local auth-injecting proxy. */
  proxyPort: number;
  /** Upstream API base the proxy forwards to. */
  apiBase: string;
  /** Default model id (family id or circuit model_id) to open with. */
  defaultModel: string;
  /** Extend the `--debug` log (a no-op when debugging is off). */
  debug: (line: string) => void;
}

/**
 * One harness launched through the shared runner. The target resolves
 * its own binary, describes how to spawn it against the live proxy
 * (`prepare`), renders `--print` output, and cleans up after exit.
 */
export interface AgentSessionTarget {
  /** Name used in logs and hints. */
  name: string;
  /** Resolve the app/binary. Return null when it is not installed. */
  resolve(): unknown | null;
  /** Human-readable resolution for `--debug` (optional). */
  describe?(resolved: unknown): string | undefined;
  /** Print install instructions when `resolve()` returns null. */
  printInstallHint(): void;
  /**
   * Preferred local proxy port for this harness, or null for any
   * free port. Harnesses that register a fixed base URL in their own
   * config (abacus) need a stable port; a busy preferred port falls
   * back to a random one and that launch degrades to env mode.
   */
  preferredProxyPort?(config: XrouterConfig): number | null;
  /** Build the spawn command/env once the proxy is up. */
  prepare(
    resolved: unknown,
    runtime: AgentSessionRuntime,
    opts: LaunchOptions,
  ): AgentSpawnSpec;
  /** Render the `--print` output (proxy is up, nothing is spawned). */
  printRuntime?(runtime: AgentSessionRuntime): void;
  /** Restore any external state after the child exits. */
  cleanup?(): void;
  /**
   * The harness's own sessions, for the quit-time resume block.
   * Best-effort and the caller bounds it; null = "can't tell".
   */
  listSessions?(): Promise<HarnessSession[] | null>;
}

// ---------------------------------------------------------------------------
// Run-record plumbing (shared)
// ---------------------------------------------------------------------------

/** Build a run-history lookup from the catalog. */
function buildRunCircuitLookup(catalog: Catalog): Record<string, RunCircuitInfo> {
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

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/**
 * Start the local proxy, hand the target everything it needs to spawn,
 * and keep the session alive until the child exits. Used by every
 * agent plugin — the harness-specific parts are the target's.
 */
/**
 * Default model for the session, with the dead-default re-pick.
 *
 * A pinned default that no longer resolves (deprecated circuit, retired
 * family, removed from the catalog) used to fall back silently to the
 * manifest family — config kept pointing at a ghost forever. Now:
 * interactive sessions get a notice + the wizard model picker again;
 * `--print`/piped sessions get a stderr notice and the documented
 * fallback. Snapshot tombstone rows make the death date visible
 * ("deprecated 2026-12-31 02:14").
 * Spec: api/spec/2026-12-31-xrouter-snapshot.md (WP4 rider).
 */
async function resolveLiveDefaultModel(
  ctx: AgentContext,
  opts: LaunchOptions,
): Promise<string> {
  const resolved = resolveDefaultModel(ctx.config, ctx.catalog);
  const pinned = ctx.config.default_circuit;
  // Family pins resolve to the family id itself; a healthy circuit pin
  // resolves to its model id. Only a *changed* result means fallback.
  if (!pinned || resolved === pinned) {
    return resolved;
  }
  const circuit = findCatalogCircuit(ctx.catalog, pinned);
  const family = findCatalogFamily(ctx.catalog, pinned);
  const pinnedHealthy =
    family !== null || (circuit !== null && circuit.available && circuit.enabled);
  if (pinnedHealthy) {
    return resolved;
  }

  const when = circuit?.deprecated_at
    ? ` (deprecated ${circuit.deprecated_at})`
    : "";
  const label = circuit?.model_id ?? pinned;

  const interactive = !opts.print &&
    process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!interactive) {
    process.stderr.write(
      `[xrouter] Your default model ${label} is no longer available on ` +
        `ModelWorks${when} — falling back to ${resolved}. ` +
        "Pick a new one with `xrouter models set`.\n",
    );
    return resolved;
  }

  process.stderr.write(
    `[xrouter] Your default model ${label} is no longer available on ` +
      `ModelWorks${when} — please select another one.\n`,
  );
  // Dynamic import: onboarding -> registry -> agent plugins -> this module;
  // a static import would close that cycle.
  const { runModelStep } = await import("../onboarding.js");
  await runModelStep({
    force: true,
    loadCatalog: async () => ctx.catalog,
  });
  return resolveDefaultModel(readConfig(), ctx.catalog);
}

export async function runAgentSession(
  ctx: AgentContext,
  opts: LaunchOptions,
  target: AgentSessionTarget,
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
  const writeDebug = (entry: string) => {
    if (debugFd !== undefined) {
      fs.writeSync(debugFd, entry + "\n");
    }
  };
  if (opts.debug && !opts.print) {
    const debugPath = path.join(getConfigDir(), "debug.log");
    try {
      fs.writeFileSync(debugPath, "");
      debugFd = fs.openSync(debugPath, "a");
    } catch {
      const fallback = `/tmp/xrouter-debug-${Date.now()}.log`;
      fs.writeFileSync(fallback, "");
      debugFd = fs.openSync(fallback, "a");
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
  // Wall-clock start for the wallet-delta reconciliation at exit (#3811):
  // debits created at or after this instant belong to this session.
  const sessionStartedAt = new Date().toISOString();
  const sessionStartedMs = Date.now();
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

  // Optional llmtrim input optimizer (`input_optimizer` config key).
  const optimizer = createInputOptimizer(ctx.config.input_optimizer);
  if (opts.debug && optimizer) {
    writeDebug(`input optimizer: ${optimizer.name}`);
  }

  // Router context optimizer (#3763): active only when explicitly
  // configured. While it is active it owns the wire bytes and the llmtrim
  // optimizer is suppressed (#3770/#3781) — the proxy enforces that by
  // giving the contextOptimizer slot precedence.
  // Why: code_comments/sdk-xrouter/context-optimizer-resurrection.md
  let contextOptimizer: ContextOptimizer | null = null;
  if (ctx.config.context_optimizer === "router") {
    const historianModel = ctx.config.historian_model;
    if (!historianModel) {
      process.stderr.write(
        "[xrouter] context_optimizer is 'router' but historian_model is not set; " +
          "the context optimizer is disabled. Set it with: " +
          "xrouter config set historian_model <model>\n",
      );
    } else {
      const plan = await router.resolve(historianModel);
      const historianTarget = plan?.targets[0] ?? null;
      if (!historianTarget) {
        process.stderr.write(
          `[xrouter] historian_model '${historianModel}' did not resolve to an ` +
            "available circuit; the context optimizer is disabled.\n",
        );
      } else {
        contextOptimizer = createContextOptimizer({
          configHome: getConfigDir(),
          apiBase: ctx.apiBase,
          getAccessToken: ctx.getAccessToken,
          historianTarget,
          recencyTokens: ctx.config.context_recency_tokens,
          compactThreshold: ctx.config.context_compact_threshold,
          onDebug: opts.debug ? (entry) => writeDebug(entry) : undefined,
        });
        if (opts.debug) {
          writeDebug(`context optimizer: router (historian via ${historianTarget.model_id})`);
        }
      }
    }
  }

  // The wire is never touched: the proxy routes, bills, and records.
  // Context management belongs to the agent harness.

  // Run-record fetches still in flight at exit — the exit summary drains
  // them (bounded) so the last runs land in the ledger before it's read.
  const pendingRunFetches = new Set<Promise<unknown>>();

  const proxy = await startProxy({
    apiBase: ctx.apiBase,
    port: target.preferredProxyPort?.(ctx.config) ?? undefined,
    getAccessToken: ctx.getAccessToken,
    refreshToken,
    router,
    catalog: ctx.catalog,
    onLog:
      opts.verbose || opts.debug
        ? (method, pathName, status) => {
            process.stderr.write(`[xrouter] ${method} ${pathName} → ${status}\n`);
          }
        : undefined,
    onDebug: opts.debug ? (entry) => writeDebug(entry) : undefined,
    onSessionEvent: (type, data) => sessionLog.log(type, data),
    optimizer,
    contextOptimizer,
    onUpstreamComplete: contextOptimizer
      ? (info) => contextOptimizer.noteUpstream(info)
      : undefined,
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

  const runtime: AgentSessionRuntime = {
    name: target.name,
    proxyPort: proxy.port,
    apiBase: ctx.apiBase,
    defaultModel: await resolveLiveDefaultModel(ctx, opts),
    debug: writeDebug,
  };

  // --print: show what would be injected, never spawn.
  if (opts.print) {
    if (target.printRuntime) {
      target.printRuntime(runtime);
    } else {
      console.log(`Proxy: http://localhost:${runtime.proxyPort} → ${ctx.apiBase}`);
      console.log(`Default model: ${runtime.defaultModel}`);
    }
    contextOptimizer?.close();
    proxy.close();
    return { exitCode: null, proxyPort: proxy.port };
  }

  const spec = target.prepare(resolved, runtime, opts);

  if (opts.debug) {
    writeDebug(`=== xrouter startup ${new Date().toISOString()} ===`);
    writeDebug(`xrouter version: ${XR_BUILD}`);
    writeDebug(`xrouter PID: ${process.pid}`);
    writeDebug(`${target.name} command: ${spec.command} ${spec.args.join(" ")}`);
    for (const [key, value] of Object.entries(spec.env ?? {})) {
      const masked = /KEY|TOKEN/i.test(key) ? `${value.slice(0, 5)}...` : value;
      writeDebug(`${target.name} env: ${key}=${masked}`);
    }
    writeDebug("");
  }

  if (opts.debug || opts.verbose) {
    console.error(
      `[xrouter] spawning ${target.name}: ${spec.command} ${spec.args.join(" ")}`,
    );
    console.error(`[xrouter] xrouter PID: ${process.pid}`);
  }
  const child = spawn(spec.command, spec.args, {
    stdio: "inherit",
    env: {
      ...process.env,
      ...spec.env,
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

  contextOptimizer?.close();
  proxy.close();

  // Session summary (never in --print mode, where history recording is
  // off): drain the last in-flight run fetches, read the ledger delta,
  // print one line per serving circuit. Best-effort — a summary failure
  // must never change the exit code.
  try {
    await Promise.race([
      Promise.allSettled([...pendingRunFetches]),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);

    // Wallet-delta reconciliation (#3811): the platform's run records
    // can carry zero tokens/cost, but every billed run lands in the
    // wallet. Sum this session's debit transactions for the true cost.
    // Bounded — a slow wallet never delays exit by more than 1.5s.
    let walletBilledCredits: number | null = null;
    if (!opts.print) {
      const token = await getValidAccessToken();
      if (token) {
        walletBilledCredits = await Promise.race([
          fetchWalletDebitsSince(ctx.apiBase, token, sessionStartedAt),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
        ]);
      }
    }

    const summary = deriveSessionSummary(
      readEvents(),
      sessionStartMark,
      proxy.routedRequests(),
      ctx.catalog,
      {
        wireTally: proxy.servedTally(),
        reasoningCounts: proxy.reasoningCounts(),
        walletBilledCredits,
        optimizerSnapshot: contextOptimizer?.getSnapshot() ?? null,
        inputOptimizer: ctx.config.input_optimizer ?? "none",
      },
    );
    process.stderr.write(renderSessionSummary(summary) + "\n");
  } catch {
    // Ignore — the summary is cosmetic.
  }

  // Quit-time resume block: the harness keeps its own session
  // ids — surface the freshest one so the user can `xrouter <id>` it
  // back. Best-effort and bounded: a failed/slow probe must never
  // change the exit outcome, same contract as the summary.
  try {
    const sessions = await Promise.race([
      target.listSessions?.() ?? Promise.resolve(null),
      // Generous bound: the probe's own exec timeout is 1500ms, and a
      // harness list read cold right after its TUI teardown can be slow.
      // This is exit-path cosmetic — 3s max, never a failure mode.
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (process.env.XROUTER_RESUME_TRACE) {
      console.error(
        `[resume-trace] target=${target.name} hook=${typeof target.listSessions} probe=${sessions === null ? "null" : sessions.length} rows`,
      );
    }
    if (sessions && sessions.length > 0) {
      // Attribution: only rows updated after this launch started can be
      // ours (a long-lived clock skew is tolerated; rows with no
      // timestamp are preferred over stale ones only when nothing else
      // matches).
      // Clock-skew tolerance: a row updated before this launch began
      // minus 5 minutes belongs to some earlier conversation.
      const slack = 5 * 60_000;
      const attributable = sessions.filter(
        (a: HarnessSession) =>
          a.updatedAtMs !== null && a.updatedAtMs >= sessionStartedMs - slack,
      );
      const newest =
        attributable.length > 0
          ? attributable.reduce((a: HarnessSession, b: HarnessSession) =>
              (b.updatedAtMs ?? -Infinity) > (a.updatedAtMs ?? -Infinity) ? b : a,
            )
          : null;
      if (process.env.XROUTER_RESUME_TRACE) {
        console.error(
          `[resume-trace] startMs=${sessionStartedMs} attributable=${attributable.length}/${sessions.length}`,
        );
      }
      if (newest) {
        process.stderr.write(renderResumeBlock(target.name, newest) + "\n");
      }
    }
  } catch {
    // Ignore — the block is cosmetic.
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
