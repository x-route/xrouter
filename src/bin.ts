#!/usr/bin/env node
/**
 * xrouter — Route direct to high-performance datacenters via ModelWorks.
 *
 * @module
 */

import { Command } from "commander";
import fs from "node:fs";
import ora, { type Ora } from "ora";

import {
  DEFAULT_LOGIN_TIMEOUT_MS,
  LoginCancelledError,
  LoginTimeoutError,
  getApiBase,
  loadCredentials,
  login,
  logout,
  requireToken,
} from "./auth.js";
import { log } from "./log.js";
import {
  CatalogUnavailableError,
  browseVisibleCircuits,
  formatCircuitDescription,
  formatCreditsPerMillion,
  formatLatency,
  formatSpeed,
  loadCatalog,
} from "./catalog.js";
import {
  BOOLEAN_CONFIG_KEYS,
  CONFIG_KEYS,
  CONFIG_KEY_NAMES,
  parseBoolean,
  unknownKeyError,
  validateConfigValue,
} from "./config_keys.js";
import {
  contextRoot,
  findSession,
  purgeSession,
  readIndex,
  readStats,
  SessionStore,
} from "./context/index.js";
import type { Compartment } from "./context/index.js";
import { listRunRecords, getRunRecord } from "./history.js";
import {
  ensureImported,
  eventsPath,
  perCircuit,
  readEvents,
  totals,
  usageProfile,
} from "./metrics.js";
import {
  latestSessionLog,
  listSessionLogs,
  sessionLogsDir,
} from "./session_log.js";
import { runOptimize } from "./optimize.js";
import { getWalletTransactions } from "./api.js";
import { loadManifest, searchFamilies } from "./manifest.js";
import {
  configPath,
  ensureProject,
  initProject,
  readConfig,
  readState,
  writeConfig,
  writeState,
  xrouterDir,
} from "./project.js";
import {
  isSessionRefLike,
  resolveSessionRef,
  resumeArgsFor,
} from "./agents/resume.js";
import { runHarnessStep, runModelStep, runOnboarding } from "./onboarding.js";
import {
  buildModelCandidates,
  fuzzySelect,
  resolveModelQuery,
  type ModelCandidate,
} from "./ui/picker.js";
import { promptMenu, type MenuRow } from "./ui/menu.js";
import { withSpinner } from "./spinner.js";
import { printBanner, printStepDone } from "./ui/banner.js";
import { printFootnote, printTable, stripAnsi, type TableColumn } from "./ui/table.js";
import { printHeader } from "./ui/header.js";
import { palette } from "./ui/color.js";
import { confirm, confirmAction } from "./ui/confirm.js";
import { isJsonMode, setGlobalFlags } from "./ui/mode.js";
import { cmdUpdate, offerUpdate, probeUpdateCache } from "./update.js";
import {
  TOP_LEVEL_COMMANDS,
  scanGlobalArgv,
  suggestCommand,
} from "./ui/suggest.js";
import { registerWalletCommand, walletCheckStep } from "./wallet.js";
import {
  newlyDetectedAgents,
  getAgent,
  isAgentAvailable,
  isInteractive,
  listAgents,
  listAvailableAgents,
  resolveAgent,
} from "./agents/registry.js";
import type { Catalog, CatalogFamily } from "./types.js";

import buildInfo from "./build-info.json" with { type: "json" };
const VERSION = buildInfo.version;
const BUILD_ID = `${VERSION}+${buildInfo.build} (${buildInfo.commit}${buildInfo.dirty ? "-dirty" : ""})`;

// ANSI colors for status indicators (empty strings when piped).
const C = palette(process.stdout);

/** Resolve the effective API base from env or stored credentials. */
function effectiveApiBase(): string {
  return getApiBase(loadCredentials());
}

/** Force-login guard — exit if not authenticated. */
function requireAuth(): void {
  if (!loadCredentials()) {
    console.error("Not logged in. Run `xrouter auth login` first.");
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

/**
 * `xrouter init` — the setup wizard. One command, three steps:
 *   1. Pick the default agent harness — the first-run menu, a scan of
 *      what is installed (the Abacus-style provider choice, asked of
 *      harnesses since xrouter is the model provider).
 *   2. Log in to ModelWorks (skipped when already logged in).
 *   3. Pick a default model.
 *
 * Steps already completed (tracked in state.json) are skipped unless
 * `--force` is given, so re-running `xrouter init` is always safe — and
 * the harness menu re-scans PATH, so a newly installed harness shows up
 * with `xrouter init --force`.
 */
async function cmdInit(opts: { force?: boolean }): Promise<void> {
  const force = opts.force ?? false;

  // Non-interactive shells can't run the wizard — leave the config home
  // in place and point at the commands that finish the job.
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    initProject(force);
    if (!loadCredentials()) {
      console.log("Next: `xrouter auth login` to connect your ModelWorks account.");
    } else {
      console.log(
        "Config ready. Run `xrouter init` in an interactive terminal to pick your defaults.",
      );
    }
    return;
  }

  printBanner(VERSION);
  initProject(force);
  console.log();

  // Nothing left to do? Show the summary instead of re-running steps.
  // (Requires credentials too: an onboarded-but-logged-out user still
  // gets the login step below.)
  const state = readState();
  if (!force && state.onboarded_model && state.onboarded_agent && loadCredentials()) {
    const config = readConfig();
    let model = config.default_circuit ?? "Auto Route";
    if (
      config.default_circuit &&
      loadManifest().families.some((f) => f.id === config.default_circuit)
    ) {
      model = `Auto Route — ${config.default_circuit}`;
    }
    printStepDone(
      "Pick your default agent harness",
      `already set: ${config.default_agent ?? "(none)"}`,
    );
    printStepDone("Log in to ModelWorks", "already connected");
    printStepDone(`Pick a default model — ${model}`);
    await walletCheckStep();
    console.log();
    console.log(
      `Everything is already set up — agent: ${config.default_agent ?? "(none)"}, model: ${model}.\n` +
        "\n" +
        "Run `xrouter init --force` to change your defaults.",
    );
    return;
  }

  // Step 1: pick the default agent harness — the first-run menu. Needs no
  // login, catalog, or wallet: a pure scan of which harnesses are
  // installed on this machine.
  await runHarnessStep({ force });

  // Step 2: log in to ModelWorks.
  if (loadCredentials()) {
    printStepDone("Log in to ModelWorks", "already connected");
  } else {
    const yes = await confirm("Log in to ModelWorks now?");
    if (!yes) {
      console.log(
        "Skipped login. Run `xrouter auth login` when ready, then `xrouter init` again to finish setup.",
      );
      return;
    }
    const ok = await performLogin();
    if (!ok) {
      console.log(
        "Login failed. Run `xrouter auth login` to try again, then `xrouter init` to finish setup.",
      );
      return;
    }
    printStepDone("Log in to ModelWorks");
  }

  // Step 3: verify the wallet has credits (routing fails on an empty wallet).
  await walletCheckStep();

  // Step 4: pick a default model.
  await runModelStep({ force });

  const after = readState();
  if (after.onboarded_model && after.onboarded_agent) {
    console.log();
    printStepDone("Setup complete");
    // What to do next — Abacus-style label/command hints, the last
    // thing on screen before the prompt returns.
    const P = palette(process.stdout);
    const hints: Array<[string, string]> = [
      ["start", "cd your-project && xrouter"],
      ["models", "xrouter models list"],
      ["costs", "xrouter metrics"],
    ];
    for (const [label, command] of hints) {
      console.log(`  ${P.dim}${label.padEnd(8)}${P.reset}${command}`);
    }
  } else {
    console.log(
      "\nSetup incomplete — run `xrouter init` again to finish, or set the missing pieces directly:",
    );
    if (!after.onboarded_agent) {
      console.log("  xrouter agent set          # pick your harness");
    }
    if (!after.onboarded_model) {
      console.log("  xrouter models set         # pick a default model");
    }
  }
}

// ---------------------------------------------------------------------------
// models commands
// ---------------------------------------------------------------------------

interface ModelRow {
  model: string;
  zdr: string;
  inputPrice: string;
  outputPrice: string;
  runs: string;
  latency: string;
  speed: string;
  circuitUid: string;
  versionState: string;
}

/** Format a run count with thousands separators. */
function formatRuns(runs: number | null): string {
  if (runs === null) return "—";
  return runs.toLocaleString("en-US");
}

/** Colorize a primary-version state for the table. */
function formatVersionState(state: string): string {
  switch (state.toUpperCase()) {
    case "RUNNING":
      return `${C.green}${state}${C.reset}`;
    case "STAGING":
      return `${C.yellow}${state}${C.reset}`;
    case "DEPRECATED":
    case "DEACTIVATED":
      return `${C.red}${state}${C.reset}`;
    default:
      return state || "—";
  }
}

function familyRows(
  family: CatalogFamily,
  circuits: CatalogFamily["circuits"] = family.circuits,
): ModelRow[] {
  const rows: ModelRow[] = [];
  // Family rows carry only the name and family id: ZDR, pricing, and stats
  // are circuit-level facts, so those cells stay blank.
  rows.push({
    model: family.name,
    zdr: "",
    inputPrice: "",
    outputPrice: "",
    runs: "",
    latency: "",
    speed: "",
    // Family id, not a circuit uid: setting it auto-routes across this
    // family's circuits with failover. Circuit rows below pin one circuit.
    circuitUid: family.id,
    versionState: "",
  });

  for (const [index, circuit] of circuits.entries()) {
    const unavailable = !circuit.available || !circuit.enabled;
    const connector =
      index === family.circuits.length - 1 ? "└─" : "├─";
    const repo = circuit.owner_username
      ? `${circuit.owner_username}/${circuit.name}`
      : circuit.name;
    rows.push({
      model: `  ${connector} ${repo}${unavailable ? ` ${C.red}(unavailable)${C.reset}` : ""}`,
      zdr: circuit.zero_data_retention ? "yes" : "no",
      inputPrice: circuit.pricing
        ? formatCreditsPerMillion(circuit.pricing.input_per_token)
        : "—",
      outputPrice: circuit.pricing
        ? formatCreditsPerMillion(circuit.pricing.output_per_token)
        : "—",
      runs: formatRuns(circuit.stats?.runs ?? null),
      latency: formatLatency(circuit.stats?.avg_response_time_ms ?? null),
      speed: formatSpeed(circuit.stats?.avg_tokens_per_sec ?? null),
      circuitUid: circuit.circuit_uid,
      versionState: formatVersionState(circuit.version_state),
    });
  }
  return rows;
}

function printModelRows(rows: ModelRow[], long: boolean): void {
  const columns: TableColumn[] = [
    {
      header: "Model",
      values: rows.map((r) => r.model),
      truncatable: !long,
      minWidth: 22,
    },
    {
      header: "Circuit Uid",
      // Never truncate: users need the full UID to reference the circuit.
      values: rows.map((r) =>
        r.circuitUid ? `${C.dim}${r.circuitUid}${C.reset}` : "",
      ),
    },
    { header: "ZDR", values: rows.map((r) => r.zdr) },
    { header: "Status", values: rows.map((r) => r.versionState) },
    { header: "Input", values: rows.map((r) => r.inputPrice) },
    { header: "Output", values: rows.map((r) => r.outputPrice) },
    { header: "Runs", values: rows.map((r) => r.runs) },
    { header: "Latency", values: rows.map((r) => r.latency) },
    { header: "Speed", values: rows.map((r) => r.speed) },
  ];
  printTable(columns);
}

/**
 * Column notes for the models list/search tables. Lives in `--help`, not in
 * the command output — gh's split: data on run, explanations in help.
 * Rendered as a Notes: section; the [N] markers are list numbers only —
 * inline markers are reserved for notes that pin to a specific option,
 * and these describe table columns.
 */
const MODELS_TABLE_NOTES = [
  "Notes:",
  "  [1] ZDR: yes = VERIFIED zero data retention (platform-evidenced), no = unverified.",
  "  [2] Uid column: family rows show the family id (auto-route across that",
  "      family's circuits); circuit rows show the circuit uid (pin one",
  "      circuit). ZDR, pricing, and stats are circuit-level, so family rows",
  "      leave those columns blank.",
].join("\n");


async function cmdModelsList(opts: {
  long?: boolean;
  refresh?: boolean;
  showDeprecated?: boolean;
}): Promise<void> {
  const token = await requireToken();
  const catalog = await withSpinner("Fetching model catalog…", () =>
    loadCatalog({
      apiBase: effectiveApiBase(),
      token,
      refresh: opts.refresh,
    }),
  );

  if (isJsonMode()) {
    console.log(JSON.stringify(catalog.families, null, 2));
    return;
  }

  // Tombstones (DEPRECATED rows kept by the snapshot for the dead-default
  // re-pick) are browse-clutter: only routable members show by default,
  // and a family left empty disappears from the view.
  const families = catalog.families
    .map((family) => ({
      ...family,
      circuits: browseVisibleCircuits(family.circuits, opts.showDeprecated),
    }))
    .filter((family) => family.circuits.length > 0);

  const rows = families.flatMap((family) => familyRows(family));
  if (rows.length === 0) {
    console.log("No models in the bundled manifest.");
    return;
  }
  printModelRows(rows, opts.long ?? false);
}

async function cmdModelsSearch(
  query: string,
  opts: { long?: boolean; refresh?: boolean; showDeprecated?: boolean },
): Promise<void> {
  const token = await requireToken();
  const catalog = await withSpinner("Searching model catalog…", () =>
    loadCatalog({
      apiBase: effectiveApiBase(),
      token,
      refresh: opts.refresh,
    }),
  );

  const results = searchFamilies(catalog.families, query);
  if (isJsonMode()) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }
  if (results.length === 0) {
    console.log(`No models match '${query}'.`);
    return;
  }

  const rows: ModelRow[] = [];
  for (const { family, circuits } of results) {
    rows.push(
      ...familyRows(family, browseVisibleCircuits(circuits, opts.showDeprecated)),
    );
  }
  printModelRows(rows, opts.long ?? false);
}

async function cmdModelsDescribe(
  circuitUid: string,
  opts: { refresh?: boolean },
): Promise<void> {
  const token = await requireToken();
  const apiBase = effectiveApiBase();
  const catalog = await withSpinner("Fetching model catalog…", () =>
    loadCatalog({
      apiBase,
      token,
      refresh: opts.refresh,
    }),
  );
  const config = readConfig();
  const description = formatCircuitDescription(
    catalog,
    circuitUid,
    config.default_circuit,
  );

  if (!description) {
    console.error(`Circuit ${circuitUid} is not in the bundled manifest.`);
    console.error("Run `xrouter models search <query>` to find a circuit.");
    process.exit(1);
  }

  console.log(description);
}

async function cmdModelsSet(query?: string): Promise<void> {
  const token = await requireToken();
  const catalog = await withSpinner("Fetching model catalog…", () =>
    loadCatalog({ apiBase: effectiveApiBase(), token }),
  );
  const candidates = buildModelCandidates(catalog);
  if (candidates.length === 0) {
    console.error("No available models in the catalog.");
    process.exit(1);
  }

  let picked: ModelCandidate | null = null;
  if (query) {
    const resolution = resolveModelQuery(candidates, query);
    if (resolution.kind === "unique") {
      picked = resolution.candidate;
    } else if (resolution.kind === "ambiguous") {
      if (process.stdin.isTTY !== true) {
        console.error(
          `Query '${query}' matches ${resolution.matches.length} models; pass the exact circuit UID or family id.`,
        );
        process.exit(1);
      }
      picked = await fuzzySelect(resolution.matches, {
        title: `Multiple matches for '${query}'`,
        maxVisible: 10,
      });
    } else {
      console.error(`No models match '${query}'.`);
      console.error("Run `xrouter models list` to see all models.");
      process.exit(1);
    }
  } else {
    if (process.stdin.isTTY !== true) {
      console.error(
        "`xrouter models set` needs a query when not interactive.\n" +
          "Usage: xrouter models set <model | family | circuit-uid>",
      );
      process.exit(1);
    }
    picked = await fuzzySelect(candidates, {
      title: "Pick your default model",
      maxVisible: 10,
    });
  }

  if (!picked) process.exit(1);

  if (picked.kind === "auto-route") {
    console.log(
      `Default model set to ${C.green}${picked.familyName} (Auto Route)${C.reset}.`,
    );
  } else {
    console.log(
      `Default model set to ${C.green}${picked.label}${C.reset} (${picked.circuitUid}).`,
    );
  }
  // An explicit set counts as completing the wizard's model step. An
  // auto-route pick pins the family id — the router then picks among
  // that family's circuits (the default family's id equals the old
  // unset/auto-route behavior).
  writeConfigEntry(
    "default_circuit",
    picked.kind === "auto-route" ? picked.familyId : picked.circuitUid!,
  );
}

// ---------------------------------------------------------------------------
// auth commands
// ---------------------------------------------------------------------------

/**
 * Run the OAuth login flow. Returns true on success; on failure prints
 * the error, sets the exit code, and returns false. Shared by
 * `xrouter auth login` and the `xrouter init` wizard.
 */
async function performLogin(apiBase?: string): Promise<boolean> {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);

  let spinner: Ora | null = null;
  let countdown: ReturnType<typeof setInterval> | null = null;

  const stopWaiting = () => {
    if (countdown) {
      clearInterval(countdown);
      countdown = null;
    }
    if (spinner) {
      spinner.stop();
      spinner = null;
    }
  };

  const startWaiting = (timeoutMs: number) => {
    if (!process.stderr.isTTY) {
      log.info("Waiting for the browser callback…");
      return;
    }

    const deadline = Date.now() + timeoutMs;
    const render = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      const minutes = Math.floor(remaining / 60);
      const seconds = String(remaining % 60).padStart(2, "0");
      if (spinner) {
        spinner.text = `Waiting for you to finish in the browser… ${minutes}:${seconds} remaining`;
      }
    };

    spinner = ora({
      spinner: "dots",
      stream: process.stderr,
      color: false,
    }).start();
    render();
    countdown = setInterval(render, 1000);
  };

  try {
    const result = await login(apiBase, {
      timeoutMs: DEFAULT_LOGIN_TIMEOUT_MS,
      signal: controller.signal,
      onAuthorizeUrl: (url, resolvedApiBase) => {
        log.info("To continue, log in to ModelWorks.");
        log.info(
          `Opening your browser to connect to ${resolvedApiBase}...`,
        );
        log.warn(
          `If the browser doesn't open, copy this URL into your browser:\n${url}`,
        );
        log.info("Press Ctrl+C to cancel.");
        startWaiting(DEFAULT_LOGIN_TIMEOUT_MS);
      },
    });

    stopWaiting();
    log.success(
      `Logged in to ModelWorks as ${result.username} (role: ${result.role})`,
    );
    return true;
  } catch (err) {
    stopWaiting();

    if (err instanceof LoginTimeoutError) {
      log.error(
        "Login timed out after 5 minutes.\n" +
          "No response was received from the browser.\n" +
          "Run `xrouter auth login` to try again.",
      );
      process.exitCode = 1;
    } else if (err instanceof LoginCancelledError) {
      log.warn(
        "Login cancelled.\n" +
          "Run `xrouter auth login` when you're ready to try again.",
      );
      process.exitCode = 130;
    } else {
      log.error((err as Error).message);
      process.exitCode = 1;
    }
    return false;
  } finally {
    process.removeListener("SIGINT", onSigint);
    stopWaiting();
  }
}

/** `xrouter auth login` — log in, then finish setup if it isn't done. */
async function cmdAuthLogin(apiBase?: string): Promise<void> {
  const ok = await performLogin(apiBase);
  if (ok) await runOnboarding();
}

async function cmdAuthLogout(): Promise<void> {
  // Preview → confirm: revocation is destructive and silent-proofing it
  // is cheap (plan #1476, PR B).
  const confirmed = await confirmAction({
    value: true,
    question: "Log out?",
    preview: [
      "Revokes the ModelWorks access token and deletes stored " +
        "credentials — every xrouter command will need a re-login.",
    ],
  });
  if (!confirmed) {
    console.log("Aborted — still logged in.");
    return;
  }
  await logout();
  console.log("Logged out.");
}

async function cmdAuthStatus(): Promise<void> {
  const creds = loadCredentials();
  if (!creds) {
    console.log("Not logged in. Run `xrouter auth login` first.");
    process.exit(1);
  }

  printHeader("Auth status");

  let username = creds.user_uid;
  try {
    const res = await fetch(`${creds.api_base}/api/users/token`, {
      headers: { Authorization: `Bearer ${creds.access_token}` },
    });
    if (res.ok) {
      const body = (await res.json()) as {
        payload?: { username?: string; name?: string };
      };
      username = body.payload?.username ?? username;
    }
  } catch {
    // Fall back to user_uid if the API is unreachable.
  }

  console.log(`User ${username}`);
  console.log(`Uid ${creds.user_uid}`);
  console.log(`API ${creds.api_base}`);
  const now = Math.floor(Date.now() / 1000);
  const remaining = creds.expires_at - now;
  let expiry: string;
  if (remaining <= 0) {
    expiry = "expired (will refresh on next use)";
  } else {
    const days = Math.floor(remaining / 86400);
    const hours = Math.floor((remaining % 86400) / 3600);
    const minutes = Math.floor((remaining % 3600) / 60);
    const span =
      days > 0
        ? `${days} day${days === 1 ? "" : "s"}`
        : hours > 0
          ? `${hours} hour${hours === 1 ? "" : "s"}`
          : `${minutes} minute${minutes === 1 ? "" : "s"}`;
    const date = new Date(creds.expires_at * 1000).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
    expiry = `valid for ${span} (expires ${date})`;
  }
  console.log(`Token ${expiry}`);
}

// ---------------------------------------------------------------------------
// agent commands
// ---------------------------------------------------------------------------

async function cmdAgentList(): Promise<void> {
  const agents = listAgents();
  const config = readConfig();
  const defaultAgent = config.default_agent;

  if (isJsonMode()) {
    console.log(
      JSON.stringify(
        agents.map((agent) => ({
          name: agent.name,
          description: agent.description,
          binary: agent.binary,
          installed: isAgentAvailable(agent),
          default: defaultAgent === agent.name,
        })),
        null,
        2,
      ),
    );
    return;
  }

  const rows = agents.map((agent) => ({
    name:
      defaultAgent === agent.name
        ? `${agent.name} ${C.dim}(default)${C.reset}`
        : agent.name,
    status: isAgentAvailable(agent)
      ? `${C.green}✓ installed${C.reset}`
      : `${C.red}✗ not installed${C.reset}`,
    description: agent.description,
  }));

  printTable([
    { header: "Agent", values: rows.map((r) => r.name) },
    { header: "Status", values: rows.map((r) => r.status) },
    {
      header: "Description",
      values: rows.map((r) => r.description),
      truncatable: true,
    },
  ]);

  printFootnote(
    "These agents are built into xrouter; new agents appear automatically when you update xrouter — run `xrouter update`.",
  );
}

async function cmdAgentDescribe(name: string): Promise<void> {
  const agent = getAgent(name);
  if (!agent) {
    console.error(`Unknown agent: ${name}`);
    console.error("Run `xrouter agent list` to see available agents.");
    process.exit(1);
  }
  const config = readConfig();
  const isDefault = config.default_agent === name;
  const installed = isAgentAvailable(agent);

  console.log(`Name ${agent.name}`);
  console.log(`Description ${agent.description}`);
  console.log(`Binary ${agent.binary}`);
  console.log(
    `Status ${installed ? `${C.green}✓${C.reset} installed` : `${C.red}✗${C.reset} not installed`}`,
  );
  if (isDefault) {
    console.log(`Default yes`);
  }
}

async function cmdAgentSet(name?: string): Promise<void> {
  // No argument → pick interactively from the installed harnesses
  // (auto when exactly one is installed — same rule as the wizard).
  let target = name;
  if (!target) {
    const available = listAvailableAgents();
    if (available.length === 0) {
      console.error("No supported agent harness is installed on this machine.");
      console.error(
        `Run \`xrouter agent list\` for the supported names and how to install them.`,
      );
      process.exit(1);
    }
    const picked = await pickAgentInteractive();
    if (!picked) {
      console.log("Aborted.");
      return;
    }
    target = picked;
  }
  const agent = getAgent(target);
  if (!agent) {
    console.error(`Unknown agent: ${target}`);
    console.error("Run `xrouter agent list` to see available agents.");
    process.exit(1);
  }
  ensureProject();
  // An explicit set counts as completing the wizard's agent step.
  writeConfigEntry("default_agent", target);
  console.log(`Default agent set to ${C.green}${target}${C.reset}.`);
}

// ---------------------------------------------------------------------------
// config commands
// ---------------------------------------------------------------------------

/** Config keys `config set`/`unset` may write (everything but read-only). */
type WritableConfigKey =
  | "default_agent"
  | "default_circuit"
  | "routing_strategy"
  | "zdr_only"
  | "prefer_zdr"
  | "preferred_country";

/**
 * Write one config key — or remove it, when `value` is `undefined` — and
 * apply the onboarding side-effects. Shared by `config set`, `config
 * unset`, `agent set`, and `models set` so the write path (including
 * the `onboarded_*` flags) cannot drift between them.
 */
function writeConfigEntry(key: WritableConfigKey, value: string | undefined): void {
  const config = readConfig();
  const record = config as unknown as Record<string, unknown>;
  if (value === undefined) {
    delete record[key];
  } else {
    // Store booleans as real booleans, not the CLI's string form.
    record[key] = BOOLEAN_CONFIG_KEYS.includes(key)
      ? parseBoolean(value)
      : key === "preferred_country"
        ? value.trim().toUpperCase()
        : value;
  }
  writeConfig(config);

  // Setting the default agent/circuit outside the wizard also counts as
  // completing that wizard step, so `xrouter init` doesn't re-prompt.
  if (key === "default_agent" || key === "default_circuit") {
    const state = readState();
    if (key === "default_agent") {
      state.onboarded_agent = true;
      // The picker just showed the installed set — absorb it so the
      // launch hint doesn't repeat what the user just chose between.
      state.known_agents = Array.from(
        new Set([...(state.known_agents ?? []), ...listAvailableAgents().map((a) => a.name)]),
      );
    } else {
      state.onboarded_model = true;
    }
    writeState(state);
  }
}

/**
 * Effective value of a key: the stored value, else the schema default.
 * Keys with no default (`default_agent`, `default_circuit`) read as "".
 */
function effectiveConfigValue(key: string): string {
  const stored = (readConfig() as unknown as Record<string, unknown>)[key];
  if (stored !== undefined) return String(stored);
  return CONFIG_KEYS[key]?.default ?? "";
}

/** `xrouter config list` — every key, its effective value, one line of help. */
function cmdConfigList(): void {
  const config = readConfig();
  if (isJsonMode()) {
    console.log(JSON.stringify(config, null, 2));
    return;
  }
  printTable([
    { header: "Key", values: [...CONFIG_KEY_NAMES] },
    {
      header: "Value",
      values: CONFIG_KEY_NAMES.map((key) => {
        const stored = (config as unknown as Record<string, unknown>)[key];
        if (stored !== undefined) {
          // A family id in default_circuit means auto-route within that
          // family — flag it so it doesn't read as a circuit pin.
          if (
            key === "default_circuit" &&
            loadManifest().families.some((f) => f.id === stored)
          ) {
            return `${stored} ${C.dim}(auto-route)${C.reset}`;
          }
          return String(stored);
        }
        // Unset keys show what they *resolve* to, so the table is the
        // whole story: Auto Route for default_circuit, the schema
        // default for the enums, "(unset)" for the agent.
        if (key === "default_circuit") {
          return `${C.dim}auto-route (default)${C.reset}`;
        }
        const fallback = CONFIG_KEYS[key].default;
        if (fallback !== undefined) {
          return `${fallback} ${C.dim}(default)${C.reset}`;
        }
        return `${C.dim}(unset)${C.reset}`;
      }),
    },
    {
      header: "Description",
      truncatable: true,
      values: CONFIG_KEY_NAMES.map((key) => CONFIG_KEYS[key].description),
    },
  ]);
  printFootnote(`Config file: ${configPath()}`);
}

/** `xrouter config get <key>` — bare effective value (gh style). */
function cmdConfigGet(key: string): void {
  if (!(key in CONFIG_KEYS)) {
    console.error(unknownKeyError(key));
    process.exit(1);
  }
  const value = effectiveConfigValue(key);
  if (isJsonMode()) {
    console.log(JSON.stringify(value));
    return;
  }
  console.log(value);
}

/** `xrouter config set <key> <value>` — validate, then write. */
export async function cmdConfigSet(key: string, value: string): Promise<void> {
  const schemaError = validateConfigValue(key, value);
  if (schemaError) {
    console.error(schemaError);
    process.exit(1);
  }

  if (key === "default_agent") {
    const agent = getAgent(value);
    if (!agent) {
      console.error(`Unknown agent: ${value}`);
      console.error("Run `xrouter agent list` to see available agents.");
      process.exit(1);
    }
  }

  if (key === "default_circuit") {
    const token = await requireToken();
    const catalog = await withSpinner("Fetching model catalog…", () =>
      loadCatalog({ apiBase: effectiveApiBase(), token }),
    );
    // A circuit UID pins one circuit; a family id pins that family's
    // router (auto-route with failover).
    const isCircuit = buildModelCandidates(catalog).some(
      (c) => c.circuitUid === value,
    );
    const isFamily = catalog.families.some((f) => f.id === value);
    if (!isCircuit && !isFamily) {
      console.error(`'${value}' is not a circuit or family in the catalog.`);
      console.error(
        "Pick one with `xrouter models set <model | family | circuit-uid>`.",
      );
      process.exit(1);
    }
  }

  writeConfigEntry(key as WritableConfigKey, value);
  if (key === "default_agent") {
    console.log(`Default agent set to ${C.green}${value}${C.reset}.`);
  } else if (key === "default_circuit") {
    console.log(`Default circuit set to ${C.green}${value}${C.reset}.`);
  } else {
    console.log(`${key} set to ${C.green}${value}${C.reset}.`);
  }
}

/** `xrouter config unset <key>` — remove the key, returning to its default. */
function cmdConfigUnset(key: string): void {
  if (!(key in CONFIG_KEYS)) {
    console.error(unknownKeyError(key));
    process.exit(1);
  }
  if (CONFIG_KEYS[key].readonly) {
    console.error(`'${key}' is read-only (managed by xrouter).`);
    process.exit(1);
  }
  writeConfigEntry(key as WritableConfigKey, undefined);
  if (key === "default_circuit") {
    console.log(`Unset default_circuit (back to ${C.green}Auto Route${C.reset}).`);
  } else if (CONFIG_KEYS[key].default !== undefined) {
    console.log(
      `Unset ${key} (default: ${C.green}${CONFIG_KEYS[key].default}${C.reset}).`,
    );
  } else {
    console.log(`Unset ${key}.`);
  }
}

/** `xrouter config path` — where the config files live. */
function cmdConfigPath(): void {
  console.log(xrouterDir());
}

// ---------------------------------------------------------------------------
// Interactive picker
// ---------------------------------------------------------------------------

/**
 * Absorb the currently installed harnesses into state.known_agents so the
 * newly-detected hint fires once per harness, never per run. First run
 * (field absent) absorbs silently — everything can't be "new".
 */
function noteSeenAgents(): void {
  const s = readState();
  const union = Array.from(
    new Set([...(s.known_agents ?? []), ...listAvailableAgents().map((a) => a.name)]),
  );
  if (s.known_agents?.length === union.length) return; // nothing new
  s.known_agents = union;
  writeState(s);
}

/**
 * One dim stderr hint per harness that appeared on PATH since the last
 * launch/pick. Fire-and-forget: the saved default keeps launching.
 */
function hintNewlyDetectedAgents(): void {
  const s = readState();
  const fresh = newlyDetectedAgents(listAvailableAgents(), s.known_agents);
  for (const agent of fresh) {
    console.error(
      `${C.dim}[xrouter] New harness detected: ${agent.name}. Run 'xrouter agent set' to switch.${C.reset}`,
    );
  }
}

async function pickAgentInteractive(): Promise<string | null> {
  const available = listAvailableAgents();
  if (available.length === 0) return null;
  // One installed harness — no pointless prompt.
  if (available.length === 1) return available[0].name;

  const rows: MenuRow[] = available.map((a) => ({
    label: a.name,
    detail: a.description,
    badge: a.name === "opencode" ? "recommended" : undefined,
  }));
  const defaultIndex = Math.max(1, rows.findIndex((r) => r.label === "opencode") + 1);
  const picked = await promptMenu({
    title: "No default agent set — pick one",
    rows,
    promptLabel: "Agent",
    defaultIndex,
  });
  return picked?.label ?? null;
}

// ---------------------------------------------------------------------------
// Catalog loading for launch
// ---------------------------------------------------------------------------

async function loadLaunchCatalog(apiBase: string): Promise<Catalog> {
  const token = await requireToken();
  return withSpinner("Fetching model catalog…", () =>
    loadCatalog({ apiBase, token }),
  );
}

// ---------------------------------------------------------------------------
// context (router context optimizer)
// ---------------------------------------------------------------------------

/**
 * `xrouter context list` — every shadow transcript session in the registry.
 * Raw transcripts are kept forever (#3777); this is the read-only inventory.
 */
export async function cmdContextList(): Promise<void> {
  const sessions = readIndex(xrouterDir());

  if (isJsonMode()) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }

  if (sessions.length === 0) {
    console.log(
      "No context sessions. Sessions appear once the router context optimizer " +
        "is enabled (`xrouter config set context_optimizer router`).",
    );
    return;
  }

  printHeader("Context sessions");

  const rows = sessions.map((s) => ({
    uid: `${C.dim}${s.session_uid}${C.reset}`,
    model: s.model_id ?? "—",
    messages: String(s.message_count),
    compactedTo: s.compacted_upto > 0 ? String(s.compacted_upto) : "—",
    state: s.mc_active ? `${C.yellow}mc-passthrough${C.reset}` : "optimizer-owned",
    lastActivity: s.last_activity,
  }));

  printTable([
    { header: "Session Uid", values: rows.map((r) => r.uid) },
    { header: "Model", values: rows.map((r) => r.model) },
    { header: "Messages", values: rows.map((r) => r.messages) },
    { header: "Compacted To", values: rows.map((r) => r.compactedTo) },
    { header: "State", values: rows.map((r) => r.state) },
    { header: "Last Activity", values: rows.map((r) => r.lastActivity) },
  ]);
}

/**
 * `xrouter context show <uid> [--turn <n>]` — one session's registry record
 * plus its frozen compartments; `--turn` prints one turn's wire bookkeeping
 * (agent-sent vs wire-sent hashes/tokens and compartment lineage). Raw
 * messages are not dumped (use the JSONL files under the session directory,
 * shown at the end of the output).
 */
export async function cmdContextShow(
  uid: string,
  opts: { turn?: number },
): Promise<void> {
  const record = findSession(xrouterDir(), uid);
  if (!record) {
    console.error(`Context session ${uid} not found.`);
    console.error(`Registry location: ${contextRoot(xrouterDir())}`);
    process.exit(1);
  }

  if (opts.turn !== undefined) {
    const turns = SessionStore.readTurns(xrouterDir(), uid);
    const rec = turns.find((t) => t.turn === opts.turn);
    if (!rec) {
      console.error(
        `Session ${uid} has no turn ${opts.turn} (logged turns: ` +
          `${turns.length === 0 ? "none" : `1–${turns[turns.length - 1].turn}`}).`,
      );
      process.exit(1);
    }
    if (isJsonMode()) {
      console.log(JSON.stringify(rec, null, 2));
      return;
    }
    console.log(`Turn ${rec.turn} — ${rec.at}`);
    console.log(`Request Id      ${rec.request_id}`);
    console.log(`Mode            ${rec.mode}`);
    console.log(`Reason          ${rec.reason ?? "—"}`);
    console.log(`Agent Tokens    ${rec.agent_tokens}`);
    console.log(`Wire Tokens     ${rec.wire_tokens}`);
    console.log(`Agent Body sha  ${C.dim}${rec.agent_body_sha}${C.reset}`);
    console.log(`Wire Body sha   ${C.dim}${rec.wire_body_sha}${C.reset}`);
    console.log(
      `Cache Stable    ${rec.cache_stable === null ? "n/a (passthrough)" : rec.cache_stable}`,
    );
    if (rec.compartments.length > 0) {
      console.log("Compartment lineage:");
      const rows = rec.compartments.map((c) => ({
        uid: `${C.dim}${c.uid}${C.reset}`,
        tier: c.tier,
        range: `${c.range[0]}–${c.range[1]}`,
      }));
      printTable([
        { header: "Compartment", values: rows.map((r) => r.uid) },
        { header: "Tier", values: rows.map((r) => r.tier) },
        { header: "Seq Range", values: rows.map((r) => r.range) },
      ]);
    }
    return;
  }

  const store = new SessionStore(xrouterDir(), record, true);
  const compartments: readonly Compartment[] = store.frozenCompartments;

  if (isJsonMode()) {
    console.log(
      JSON.stringify(
        { session: store.sessionRecord, compartments },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`Session Uid  ${record.session_uid}`);
  console.log(`Anchor Hash  ${record.anchor_hash}`);
  console.log(`Model        ${record.model_id ?? "—"}`);
  console.log(`Created      ${record.created_at}`);
  console.log(`Last Active  ${record.last_activity}`);
  console.log(`Messages     ${record.message_count} (raw retained verbatim)`);
  console.log(
    `Compacted    ${record.compacted_upto > 0 ? `seq ≤ ${record.compacted_upto}` : "not yet compacted"}`,
  );
  console.log(
    `State        ${record.mc_active ? "magic-context passthrough" : "optimizer-owned"}`,
  );

  if (compartments.length > 0) {
    console.log("");
    console.log("Frozen compartments (immutable, #3772):");
    const rows = compartments.map((c) => ({
      range: `${C.dim}${c.start_seq}–${c.end_seq}${C.reset}`,
      episode: c.episode_type,
      importance: String(c.importance),
      createdTurn: String(c.created_turn),
      createdAt: c.created_at,
    }));
    printTable([
      { header: "Seq Range", values: rows.map((r) => r.range) },
      { header: "Episode", values: rows.map((r) => r.episode) },
      { header: "Importance", values: rows.map((r) => r.importance) },
      { header: "Created Turn", values: rows.map((r) => r.createdTurn) },
      { header: "Created At", values: rows.map((r) => r.createdAt) },
    ]);
  }

  printFootnote(`Raw transcript: ${store.messagesPath}`);
}

/**
 * `xrouter context stats` — the global cumulative ledger (#3788).
 * Purging sessions never reduces these numbers.
 */
export async function cmdContextStats(): Promise<void> {
  const stats = readStats(xrouterDir());

  if (isJsonMode()) {
    console.log(JSON.stringify(stats, null, 2));
    return;
  }

  printHeader("Context ledger", "cumulative — survives session purges");

  // Color carries meaning here (palette-gated, plain when piped):
  // green = good news worth spotting, yellow = watch, red = act.
  console.log(`Turns Served          ${stats.turns}`);
  const busts =
    stats.cache_busts > 0
      ? ` (${C.yellow}${stats.cache_busts} busts${C.reset})`
      : "";
  const cacheColor =
    stats.cache_busts > stats.cache_stable_turns ? C.yellow : C.green;
  console.log(
    `Cache Stable Turns    ${cacheColor}${stats.cache_stable_turns}${C.reset}${busts}`,
  );
  console.log(`Agent Tokens          ${stats.agent_tokens}`);
  console.log(`Wire Tokens           ${stats.wire_tokens}`);
  if (stats.tokens_saved > 0) {
    const pct =
      stats.agent_tokens > 0
        ? ` (${((stats.tokens_saved / stats.agent_tokens) * 100).toFixed(1)}%)`
        : "";
    console.log(
      `Tokens Saved          ${C.green}${stats.tokens_saved}${C.reset}${C.dim}${pct}${C.reset}`,
    );
  } else {
    console.log(`Tokens Saved          0`);
  }
  console.log(`Historian Calls       ${stats.historian_calls}`);
  console.log(
    `Historian Tokens      ${stats.historian_in_tokens} in / ${stats.historian_out_tokens} out`,
  );
  if (
    stats.historian_calls > 0 ||
    stats.historian_failures > 0 ||
    stats.triggers_dropped > 0
  ) {
    const healthy =
      stats.historian_failures === 0 && stats.triggers_dropped === 0;
    console.log(
      `Historian Health      ${healthy ? C.green : C.red}${stats.historian_failures} failed run(s), ` +
        `${stats.triggers_dropped} dropped trigger(s)${C.reset}`,
    );
  }
  if (stats.compacted_source_tokens > 0) {
    const yieldPct = (
      (1 - stats.compacted_tier_tokens / stats.compacted_source_tokens) *
      100
    ).toFixed(1);
    console.log(
      `Compaction Yield      ${C.green}${stats.compacted_source_tokens} raw tokens${C.reset} → ` +
        `${C.green}${stats.compacted_tier_tokens} summary tokens${C.reset}${C.dim} (${yieldPct}% smaller)${C.reset}`,
    );
  }
  console.log(`Sessions Purged       ${stats.sessions_purged}`);
  if (stats.one_shot_sessions > 0) {
    console.log(
      `One-Shot Call(s)      ${stats.one_shot_sessions} ` +
        `(never anchored — harness background calls)`,
    );
  }
  printFootnote(`Updated at ${stats.updated_at}`);
}

/** Format a credit value without trailing-zero noise. */
function fmtCreditValue(value: number): string {
  const fixed = value.toFixed(4);
  return fixed.replace(/\.?0+$/, "") || "0";
}

/**
 * `xrouter context cost <uid>` — reconcile one session against the wallet.
 *
 * Joins the run uids recorded in upstream.jsonl (user turns) and
 * compartments.jsonl (historian compactions) to wallet debits, then values
 * the session's splicing savings at the observed per-turn debit rate:
 * the net number is what the optimizer saved after paying its own bill.
 */
export async function cmdContextCost(uid: string): Promise<void> {
  const record = findSession(xrouterDir(), uid);
  if (!record) {
    console.error(`Context session ${uid} not found.`);
    console.error(`Registry location: ${contextRoot(xrouterDir())}`);
    process.exit(1);
  }

  const dir = xrouterDir();
  const turns = SessionStore.readTurns(dir, uid);
  const upstream = SessionStore.readUpstream(dir, uid);
  const compartments = SessionStore.readCompartments(dir, uid);

  const turnRunUids = new Set(
    upstream
      .map((u) => u.circuit_run_uid)
      .filter((v): v is string => typeof v === "string"),
  );
  const historianRunUids = new Set(
    compartments
      .map((c) => c.historian_run_uid)
      .filter((v): v is string => typeof v === "string"),
  );

  // Wallet debits, newest-first; stop once we scroll past the session's
  // earliest recorded activity (older pages can only be older still).
  const stamps = [
    ...turns.map((t) => t.at),
    ...upstream.map((u) => u.at),
    ...compartments.map((c) => c.created_at),
  ].filter((s): s is string => typeof s === "string");
  const earliestAt = stamps.length > 0 ? stamps.reduce((a, b) => (a < b ? a : b)) : null;

  let turnCredits = 0;
  let historianCredits = 0;
  let scanned = 0;
  if (turnRunUids.size + historianRunUids.size > 0) {
    const token = await requireToken();
    const apiBase = getApiBase();
    const PAGE = 100;
    const MAX_PAGES = 10;
    outer: for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { transactions } = await getWalletTransactions(apiBase, token, {
        page,
        limit: PAGE,
      });
      if (transactions.length === 0) break;
      for (const tx of transactions) {
        scanned += 1;
        if (earliestAt && tx.created_at && tx.created_at < earliestAt) {
          break outer;
        }
        const runUid = tx.circuit_run_uid ?? null;
        if (!runUid) continue;
        const credits = Number(tx.credits ?? 0);
        if (turnRunUids.has(runUid)) turnCredits += credits;
        else if (historianRunUids.has(runUid)) historianCredits += credits;
      }
      if (transactions.length < PAGE) break;
    }
  }

  // Token bookkeeping from the local turn log.
  const wireTokens = turns.reduce((s, t) => s + t.wire_tokens, 0);
  const agentTokens = turns.reduce((s, t) => s + t.agent_tokens, 0);
  const tokensSaved = Math.max(0, agentTokens - wireTokens);

  // Latency, joined by request_id and split three ways by how the turn was
  // actually served: spliced (one or more compartments served), aligned
  // (optimizer-served but nothing spliced), passthrough (bypassed).
  // Upstream rows without a matching turn record are left out — the mode
  // is what gives the split meaning.
  const turnByRequest = new Map(turns.map((t) => [t.request_id, t]));
  const splicedMs: number[] = [];
  const alignedMs: number[] = [];
  const passthroughMs: number[] = [];
  for (const u of upstream) {
    if (u.total_ms == null) continue;
    const turn = turnByRequest.get(u.request_id);
    if (!turn) continue;
    if (turn.mode === "passthrough") passthroughMs.push(u.total_ms);
    else if (turn.compartments.length > 0) splicedMs.push(u.total_ms);
    else alignedMs.push(u.total_ms);
  }
  const avg = (xs: number[]): number | null =>
    xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
  const avgTtfbMs = avg(upstream.map((u) => u.ttfb_ms).filter((v): v is number => v != null));
  const avgSplicedMs = avg(splicedMs);
  const avgAlignedMs = avg(alignedMs);
  const avgPassthroughMs = avg(passthroughMs);

  // Value the saved tokens at the session's own observed debit rate.
  const creditsPer1k =
    wireTokens > 0 && turnCredits > 0 ? (turnCredits / wireTokens) * 1000 : null;
  const estSavedCredits =
    creditsPer1k != null ? (tokensSaved / 1000) * creditsPer1k : null;
  const netCredits =
    estSavedCredits != null ? estSavedCredits - historianCredits : null;

  const fmtMs = (v: number | null): string =>
    v == null ? "—" : `${(v / 1000).toFixed(2)}s`;

  if (isJsonMode()) {
    console.log(
      JSON.stringify(
        {
          session_uid: uid,
          turns: turns.length,
          turn_credits: turnCredits,
          historian_credits: historianCredits,
          total_credits: turnCredits + historianCredits,
          agent_tokens: agentTokens,
          wire_tokens: wireTokens,
          tokens_saved: tokensSaved,
          credits_per_1k_tokens: creditsPer1k,
          est_saved_credits: estSavedCredits,
          net_saved_credits: netCredits,
          avg_ttfb_ms: avgTtfbMs,
          spliced_turns: splicedMs.length,
          aligned_turns: alignedMs.length,
          passthrough_turns: passthroughMs.length,
          avg_spliced_total_ms: avgSplicedMs,
          avg_aligned_total_ms: avgAlignedMs,
          avg_passthrough_total_ms: avgPassthroughMs,
          wallet_rows_scanned: scanned,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`Session               ${uid}`);
  console.log(`Turns                 ${turns.length} (${upstream.length} with upstream timing)`);
  console.log(
    `Turn Spend            ${fmtCreditValue(turnCredits)} credits` +
      (turnRunUids.size > 0 ? ` (${turnRunUids.size} wallet debit(s))` : ""),
  );
  console.log(
    `Historian Spend       ${fmtCreditValue(historianCredits)} credits` +
      ` (${compartments.length} compartment(s))`,
  );
  console.log(
    `Total xRouter Cost    ${fmtCreditValue(turnCredits + historianCredits)} credits`,
  );
  console.log(
    `Wire Tokens           ${wireTokens}` +
      (creditsPer1k != null ? ` (${creditsPer1k.toFixed(4)} credits/1K)` : ""),
  );
  console.log(`Tokens Saved          ${tokensSaved}`);
  if (estSavedCredits != null) {
    console.log(`Est. Saved            ${fmtCreditValue(estSavedCredits)} credits`);
    console.log(
      `Net (Saved − Historian) ${fmtCreditValue(netCredits ?? 0)} credits`,
    );
  } else {
    console.log(
      `Net                   — (no matched turn debits yet to price savings)`,
    );
  }
  console.log(
    `Upstream Latency      ttfb ${fmtMs(avgTtfbMs)}` +
      `, spliced total ${fmtMs(avgSplicedMs)}` +
      (avgAlignedMs != null ? `, aligned total ${fmtMs(avgAlignedMs)}` : "") +
      (avgPassthroughMs != null ? `, passthrough total ${fmtMs(avgPassthroughMs)}` : ""),
  );
  if (turnRunUids.size + historianRunUids.size === 0) {
    printFootnote(
      "No run uids recorded yet — run turns through the proxy first.",
    );
  } else if (turnCredits + historianCredits === 0) {
    printFootnote(
      `No wallet debits matched this session's ${turnRunUids.size + historianRunUids.size} run uid(s) ` +
        `(${scanned} row(s) scanned).`,
    );
  }
}

/**
 * `xrouter context purge <uid>` — the only deletion path (#3777/#3836).
 * Preview → confirm → run (plan #1476, PR B): the sessions listed in
 * the preview are the exact sessions purged — the caller consumes the
 * confirmed value, never a re-derivation. `--yes` skips the prompt for
 * scripts; a non-interactive shell without `--yes` still refuses, and
 * the global stats ledger survives (#3788).
 */
export async function cmdContextPurge(
  target: string,
  opts: { all?: boolean; yes?: boolean },
): Promise<void> {
  // Resolve the victims first — the preview list IS the value that
  // executes.
  const sessions = readIndex(xrouterDir());
  let targets: string[];
  if (opts.all) {
    if (sessions.length === 0) {
      console.log("No context sessions to purge.");
      return;
    }
    targets = sessions.map((s) => s.session_uid);
  } else {
    if (!sessions.some((s) => s.session_uid === target)) {
      console.error(`Context session ${target} not found — nothing purged.`);
      process.exit(1);
    }
    targets = [target];
  }

  const run = async (uids: string[]): Promise<void> => {
    let removed = 0;
    let missing = 0;
    for (const uid of uids) {
      const result = purgeSession(xrouterDir(), uid);
      removed += result.removed.length;
      missing += result.missing.length;
    }
    if (uids.length === 1) {
      console.log(`Purged context session ${uids[0]}.`);
      return;
    }
    console.log(
      `Purged ${removed} context session(s)` +
        (missing > 0 ? ` (${missing} already absent)` : "") +
        ".",
    );
  };

  if (opts.yes) {
    await run(targets);
    return;
  }

  if (!process.stdin.isTTY) {
    console.error(
      "Refusing to purge without --yes in a non-interactive shell. " +
        "Purging permanently deletes raw shadow transcripts and frozen " +
        "compartments; the global stats ledger is kept. Re-run with " +
        "--yes, or from a terminal to preview and confirm interactively.",
    );
    process.exit(1);
  }

  const confirmed = await confirmAction({
    value: targets,
    question: `Purge ${targets.length} context session(s)?`,
    preview: [
      ...targets.map((uid) => {
        const s = sessions.find((x) => x.session_uid === uid);
        return `  ${uid} — ${s?.message_count ?? "?"} message(s), ${
          s?.model_id ?? "unknown model"
        }`;
      }),
      "Raw shadow transcripts and frozen compartments are permanently " +
        "deleted; the global stats ledger is kept.",
    ],
  });
  if (!confirmed) {
    console.log("Aborted — nothing purged.");
    return;
  }
  await run(confirmed);
}

// ---------------------------------------------------------------------------
// Bare `xrouter` — launch the default agent
// ---------------------------------------------------------------------------

async function cmdXrouter(opts: {
  verbose?: boolean;
  debug?: boolean;
}): Promise<void> {
  const config = ensureProject();
  const state = readState();

  let agentName: string | undefined;
  const result = resolveAgent(config.default_agent, state.last_agent);

  if (result.ok) {
    agentName = result.agent.name;
  } else if (result.message === "__PROMPT__") {
    if (!isInteractive()) {
      console.error(
        `No default agent set and multiple are installed. Run 'xrouter config set default_agent <name>' to choose one.`,
      );
      process.exit(1);
    }
    const picked = await pickAgentInteractive();
    if (!picked) process.exit(1);
    agentName = picked;
  } else {
    console.error(result.message);
    process.exit(1);
  }

  const agent = getAgent(agentName);
  if (!agent) {
    console.error(`Agent "${agentName}" not found.`);
    process.exit(1);
  }

  hintNewlyDetectedAgents();
  noteSeenAgents();

  // `xrouter <session-id>`: the pre-parse stashed an id-shaped positional.
  // Resolve it against the DEFAULT harness's own sessions — a hit appends
  // the harness's resume flag; everything else launches fresh (the user's
  // rule: never guess, never block).
  let resumeArgs: string[] = [];
  const ref = pendingSessionRef;
  pendingSessionRef = null;
  if (ref && isSessionRefLike(ref, agent.name)) {
    const sessions = await Promise.race([
      agent.listSessions?.() ?? Promise.resolve(null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (sessions === null) {
      console.error(
        `${C.dim}[xrouter] Could not read ${agent.name} sessions — starting fresh.${C.reset}`,
      );
    } else {
      const outcome = resolveSessionRef(ref, sessions);
      if (outcome.kind === "hit") {
        const hitArgs = resumeArgsFor(agent.name, outcome.id);
        if (hitArgs) {
          resumeArgs = hitArgs;
          console.error(
            `${C.dim}[xrouter] Resuming ${agent.name} session ${outcome.id}${outcome.title ? ` (${C.reset}${C.dim}${outcome.title}${C.reset}${C.dim})` : ""}.${C.reset}`,
          );
        }
      } else if (outcome.kind === "miss") {
        console.error(
          `${C.dim}[xrouter] No ${agent.name} session matches '${ref}' — starting fresh.${C.reset}`,
        );
      } else {
        console.error(
          `${C.dim}[xrouter] Session id '${ref}' is ambiguous (${outcome.ids.length} matches) — starting fresh.${C.reset}`,
        );
      }
    }
  } else if (ref) {
    console.error(
      `${C.dim}[xrouter] '${ref}' is not a ${agent.name} session id — starting fresh.${C.reset}`,
    );
  }

  const apiBase = effectiveApiBase();
  const catalog = await loadLaunchCatalog(apiBase);

  const getAccessToken = () => {
    const c = loadCredentials();
    if (!c) {
      throw new Error("Not logged in. Run `xrouter auth login` first.");
    }
    return c.access_token;
  };

  const ctx = {
    proxyPort: 0,
    apiBase,
    getAccessToken,
    catalog,
    config,
  };

  const launchResult = await agent.launch(ctx, {
    args: resumeArgs,
    verbose: opts.verbose ?? false,
    debug: opts.debug ?? false,
    print: false,
  });

  if (launchResult.exitCode !== null) {
    const s = readState();
    s.last_agent = agentName;
    writeState(s);
    process.exit(launchResult.exitCode);
  }
}

// ---------------------------------------------------------------------------
// Agent launch (xrouter agent opencode / xrouter agent opencode-desktop)
// ---------------------------------------------------------------------------

async function cmdAgentLaunch(
  agentName: string,
  args: string[],
  opts: { print?: boolean; verbose?: boolean; debug?: boolean },
): Promise<void> {
  const agent = getAgent(agentName);
  if (!agent) {
    console.error(`Unknown agent: ${agentName}`);
    console.error("Run `xrouter agent list` to see available agents.");
    process.exit(1);
  }

  const passThrough = args.filter((a) => !a.startsWith("--"));
  const apiBase = effectiveApiBase();
  const config = ensureProject();
  const catalog = await loadLaunchCatalog(apiBase);

  const getAccessToken = () => {
    const c = loadCredentials();
    if (!c) {
      throw new Error("Not logged in. Run `xrouter auth login` first.");
    }
    return c.access_token;
  };

  const ctx = {
    proxyPort: 0,
    apiBase,
    getAccessToken,
    catalog,
    config,
  };

  const result = await agent.launch(ctx, {
    args: passThrough,
    verbose: opts.verbose ?? false,
    debug: opts.debug ?? false,
    print: opts.print ?? false,
  });

  if (result.exitCode !== null) {
    noteSeenAgents(); // explicitly launched — not "newly detected" next time
    process.exit(result.exitCode);
  }
}

// ---------------------------------------------------------------------------
// history
// ---------------------------------------------------------------------------

async function cmdHistory(
  filter: string | undefined,
  opts: { user?: string; circuit?: string },
): Promise<void> {
  if (filter && !filter.startsWith("-")) {
    const record = getRunRecord(filter);
    if (!record) {
      console.error(`Run ${filter} not found in local history.`);
      process.exit(1);
    }
    if (isJsonMode()) {
      console.log(JSON.stringify(record, null, 2));
      return;
    }
    console.log(`Run Uid ${record.run_uid}`);
    console.log(`Circuit ${record.circuit_name} (${record.circuit_uid})`);
    console.log(`Owner ${record.owner_username}`);
    console.log(`Caller ${record.caller_username}`);
    console.log(`Version Uid ${record.version_uid}`);
    console.log(`Status ${record.status}`);
    console.log(`Created ${record.created_at}`);
    console.log(`Completed ${record.completed_at}`);
    if (record.duration_ms !== null) {
      console.log(`Duration ${(record.duration_ms / 1000).toFixed(1)}s`);
    }
    if (record.cost_credits !== null) {
      console.log(`Cost ${record.cost_credits} credits`);
    }
    if (record.input_tokens !== null) {
      console.log(`Input tokens ${record.input_tokens}`);
    }
    if (record.output_tokens !== null) {
      console.log(`Output tokens ${record.output_tokens}`);
    }
    return;
  }

  let records = listRunRecords();
  if (opts.user) {
    records = records.filter((r) => r.caller_username === opts.user);
  }
  if (opts.circuit) {
    records = records.filter((r) => r.circuit_uid === opts.circuit);
  }

  if (isJsonMode()) {
    console.log(JSON.stringify(records, null, 2));
    return;
  }

  if (records.length === 0) {
    console.log(
      "No run history. Runs are saved automatically after each circuit request.",
    );
    return;
  }

  const rows = records.map((r) => {
    const isCompleted = r.status === "COMPLETED" || r.status === "Completed";
    const isFailed = r.status === "EXCEPTION" || r.status === "FAILED";
    const statusCol = isCompleted
      ? `${C.green}${r.status}${C.reset}`
      : isFailed
        ? `${C.red}${r.status}${C.reset}`
        : r.status;
    return {
      runUid: r.run_uid,
      circuit: `${r.owner_username}/${r.circuit_name}`,
      caller: r.caller_username,
      status: statusCol,
      cost: r.cost_credits !== null ? String(r.cost_credits) : "—",
      duration:
        r.duration_ms !== null ? (r.duration_ms / 1000).toFixed(1) + "s" : "—",
    };
  });

  printTable([
    {
      header: "Run Uid",
      values: rows.map((r) => `${C.dim}${r.runUid}${C.reset}`),
    },
    { header: "Circuit", values: rows.map((r) => r.circuit) },
    { header: "Caller", values: rows.map((r) => r.caller) },
    { header: "Status", values: rows.map((r) => r.status) },
    { header: "Cost", values: rows.map((r) => r.cost) },
    { header: "Duration", values: rows.map((r) => r.duration) },
  ]);
}

// ---------------------------------------------------------------------------
// metrics
// ---------------------------------------------------------------------------

/** Format a credits value without float noise. */
function fmtCredits(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * `xrouter metrics` — derived views of the local routing-stats ledger:
 * totals, the usage profile that drives `optimal` routing, and per-circuit
 * health. Enriches ZDR/country columns from the catalog when one is
 * resolvable (cached), else shows them as unknown.
 */
async function cmdMetrics(): Promise<void> {
  ensureImported();
  const events = readEvents();
  const summary = totals(events);
  const profile = usageProfile(events);
  const circuits = perCircuit(events);

  // Optional catalog enrichment (cached; never blocks on failure).
  let circuitMeta = new Map<
    string,
    { zdr: boolean; declared: string[]; detected: string[] }
  >();
  try {
    const creds = loadCredentials();
    const catalog = await loadCatalog({
      apiBase: getApiBase(creds),
      token: creds?.access_token,
      refresh: false,
    });
    circuitMeta = new Map(
      catalog.families
        .flatMap((f) => f.circuits)
        .map((c) => [
          c.circuit_uid,
          {
            zdr: c.zero_data_retention,
            declared: c.declared_countries,
            detected: c.detected_countries,
          },
        ]),
    );
  } catch {
    // Offline / no catalog — the ledger views still render.
  }

  if (isJsonMode()) {
    console.log(
      JSON.stringify(
        {
          totals: summary,
          usage_profile: profile,
          circuits: circuits.map((c) => {
            const meta = circuitMeta.get(c.circuit_uid);
            return {
              ...c,
              zdr: meta?.zdr ?? null,
              declared_countries: meta?.declared ?? null,
              detected_countries: meta?.detected ?? null,
            };
          }),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (events.length === 0) {
    console.log(
      "No metrics yet. Totals, usage profile, and circuit health appear " +
        "as you route runs through xrouter.",
    );
    printFootnote(`Ledger: ${eventsPath()}`);
    return;
  }

  console.log(
    `Runs ${summary.runs}   Misses ${summary.misses}   ` +
      `Credits Spent ${fmtCredits(summary.totalCreditsSpent)} (local ledger)`,
  );
  console.log(
    `Tokens ${summary.totalInputTokens.toLocaleString("en-US")} in · ` +
      `${summary.totalOutputTokens.toLocaleString("en-US")} out`,
  );
  if (profile) {
    console.log(
      `Usage Profile avg input ${profile.avgInputTokens.toLocaleString("en-US")} · ` +
        `avg output ${profile.avgOutputTokens.toLocaleString("en-US")} tokens ` +
        `(${profile.samples} sample${profile.samples === 1 ? "" : "s"})`,
    );
  } else {
    console.log(
      "Usage Profile — (no runs with token counts yet; `optimal` uses defaults)",
    );
  }

  const rows = circuits.map((c) => {
    const meta = circuitMeta.get(c.circuit_uid);
    const country = meta
      ? [
          meta.declared.length > 0 ? meta.declared.join(",") : null,
          meta.detected.length > 0 ? `~${meta.detected.join(",")}` : null,
        ]
          .filter(Boolean)
          .join(" ") || "—"
      : "—";
    return {
      circuit: `${C.dim}${c.circuit_uid}${C.reset}`,
      family: c.family_id ?? "—",
      runs: String(c.runs),
      misses: String(c.misses),
      zdr: meta ? (meta.zdr ? "yes" : "no") : "—",
      country,
      state: c.benched
        ? `${C.red}benched${C.reset}`
        : c.misses === 0
          ? `${C.green}healthy${C.reset}`
          : "watch",
      lastFailure: c.lastFailureAt ?? "—",
    };
  });

  printTable([
    { header: "Circuit", values: rows.map((r) => r.circuit) },
    { header: "Family", values: rows.map((r) => r.family) },
    { header: "Runs", values: rows.map((r) => r.runs) },
    { header: "Misses", values: rows.map((r) => r.misses) },
    { header: "ZDR", values: rows.map((r) => r.zdr) },
    { header: "Country", values: rows.map((r) => r.country) },
    { header: "State", values: rows.map((r) => r.state) },
    { header: "Last Failure", values: rows.map((r) => r.lastFailure) },
  ]);
  printFootnote(`Ledger: ${eventsPath()}`);
}

// ---------------------------------------------------------------------------
// logs
// ---------------------------------------------------------------------------

/**
 * `xrouter logs` — read the persistent session logs
 * (`~/.config/xrouter/logs/`, one JSONL file per agent session): routed
 * requests, misses/failovers, token refreshes, in order.
 */
function cmdLogs(opts: { list?: boolean; lines?: number }): void {
  if (opts.list) {
    const files = listSessionLogs();
    if (files.length === 0) {
      console.log(`No session logs yet (${sessionLogsDir()}).`);
      return;
    }
    if (isJsonMode()) {
      console.log(JSON.stringify(files, null, 2));
      return;
    }
    printTable([
      {
        header: "Session",
        values: files.map((f) => f.split("/").pop() ?? f),
      },
    ]);
    printFootnote(`Logs dir: ${sessionLogsDir()}`);
    return;
  }

  const latest = latestSessionLog();
  if (!latest) {
    console.log(`No session logs yet (${sessionLogsDir()}).`);
    return;
  }
  const raw = fs.readFileSync(latest, "utf8").trimEnd();
  const lines = raw.length === 0 ? [] : raw.split("\n");
  const tail = opts.lines !== undefined ? lines.slice(-opts.lines) : lines;
  console.log(`${C.dim}${latest}${C.reset}`);
  for (const line of tail) {
    console.log(line);
  }
  if (lines.length > tail.length) {
    printFootnote(
      `… ${lines.length - tail.length} earlier line(s) not shown — use --lines <n>`,
    );
  }
}

// ---------------------------------------------------------------------------
// optimize
// ---------------------------------------------------------------------------

/**
 * `xrouter optimize` — the offline AI advisor. One cheap call to a judge
 * circuit over the user's real ledger stats; suggestions are validated
 * (enum, catalog, `prefer_zdr`, `preferred_country`) before display, and
 * only `--apply` writes them.
 */
async function cmdOptimize(opts: {
  judge?: string;
  apply?: boolean;
}): Promise<void> {
  requireAuth();
  const token = await requireToken();
  const catalog = await withSpinner("Fetching model catalog…", () =>
    loadCatalog({
      apiBase: effectiveApiBase(),
      token,
      refresh: false,
    }),
  );
  const config = readConfig();
  const current = {
    routing_strategy: (config.routing_strategy as string | undefined) ?? "optimal",
    default_circuit: (config.default_circuit as string | undefined) ?? "",
    prefer_zdr: config.prefer_zdr !== false,
    preferred_country:
      (config.preferred_country as string | undefined) ?? "any",
  };

  const result = await runOptimize(
    { catalog, token, apiBase: effectiveApiBase(), current },
    { judgeUid: opts.judge },
  );

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }

  if (isJsonMode()) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(`Advisor judge: ${result.judgeUid}`);
  if (result.strategy) {
    console.log(`Suggested routing_strategy: ${C.green}${result.strategy}${C.reset}`);
  }
  if (result.circuitUid) {
    console.log(`Suggested default_circuit: ${C.green}${result.circuitUid}${C.reset}`);
  }
  if (!result.strategy && !result.circuitUid && result.refusals.length === 0) {
    console.log("No changes suggested — your current routing looks right.");
  }
  if (result.rationale) {
    console.log(`\n${result.rationale}\n`);
  }
  for (const refusal of result.refusals) {
    console.log(`${C.yellow}!${C.reset} ${refusal}`);
  }

  if (opts.apply) {
    if (result.strategy) writeConfigEntry("routing_strategy", result.strategy);
    if (result.circuitUid) writeConfigEntry("default_circuit", result.circuitUid);
    const applied = [result.strategy && "routing_strategy", result.circuitUid && "default_circuit"]
      .filter(Boolean)
      .join(", ");
    console.log(
      applied
        ? `\nApplied to config.json: ${applied}`
        : "\nNothing applied — no suggestion passed validation.",
    );
  } else if (result.strategy || result.circuitUid) {
    console.log("\nRun again with --apply to write these to config.json.");
  }
}
// ---------------------------------------------------------------------------
// Build the CLI
// ---------------------------------------------------------------------------

function buildCli(): Command {
  const program = new Command();

  program
    .name("xrouter")
    .description("Route direct to high-performance datacenters via ModelWorks")
    .version(BUILD_ID, "-v, --version")
    .option("--api-base <url>", "Override API base URL")
    .option("--json", "Output raw JSON (list/search/history/wallet commands)")
    .option("--quiet", "Suppress hint lines")
    .option("--yes", "Assume yes at confirmation prompts")
    .option("--verbose", "Verbose output (proxy request logging)")
    .option(
      "--debug",
      "Debug mode (full proxy request/response logging to ~/.config/xrouter/debug.log)",
    )
    .helpOption("-h, --help", "Show help")
    // Wrong commands should teach the user what to do next.
    .showSuggestionAfterError()
    .showHelpAfterError();

  program
    .command("init")
    .description(
      "Run the setup wizard: pick your agent harness, log in, verify your wallet, pick a default model",
    )
    .option("--force", "Reset config and re-run all setup steps")
    .action(async (opts) => {
      await cmdInit(opts);
    });

  // models group
  const models = program
    .command("models")
    .description("Browse the bundled model catalog");

  models
    .command("list")
    .description("List models, pricing, latency, and speed")
    .option("-l, --long", "Show full model names")
    .option("--refresh", "Bypass the catalog cache")
    .option("--show-deprecated", "Include deprecated (retired) circuits")
    .addHelpText("after", `\n${MODELS_TABLE_NOTES}`)
    .action(async (opts) => {
      requireAuth();
      await cmdModelsList(opts);
    });

  models
    .command("search <query>")
    .description("Search the model catalog")
    .option("-l, --long", "Show full model names")
    .option("--refresh", "Bypass the catalog cache")
    .option("--show-deprecated", "Include deprecated (retired) circuits")
    .addHelpText("after", `\n${MODELS_TABLE_NOTES}`)
    .action(async (query, opts) => {
      requireAuth();
      await cmdModelsSearch(query, opts);
    });

  models
    .command("describe <circuit_uid>")
    .description("Show details for a circuit in the bundled manifest")
    .option("--refresh", "Bypass the catalog cache")
    .action(async (circuitUid: string, opts) => {
      requireAuth();
      await cmdModelsDescribe(circuitUid, opts);
    });

  models
    .command("set [query]")
    .description("Set the default model (no query = interactive picker)")
    .action(async (query: string | undefined) => {
      requireAuth();
      await cmdModelsSet(query);
    });

  // agent group
  const agent = program
    .command("agent")
    .description("Manage and launch agents");

  agent
    .command("list")
    .description("List all available agents")
    .action(async () => {
      await cmdAgentList();
    });

  agent
    .command("describe <name>")
    .description("Show details about a specific agent")
    .action(async (name) => {
      await cmdAgentDescribe(name);
    });

  agent
    .command("set [name]")
    .description("Set the default agent (no name = interactive pick)")
    .action(async (name?: string) => {
      await cmdAgentSet(name);
    });

  agent
    .command("opencode [args...]")
    .description("Launch OpenCode with ModelWorks models")
    .option("--print", "Show injected config, don't launch")
    .allowUnknownOption(true)
    .action(async (args, opts) => {
      requireAuth();
      await cmdAgentLaunch("opencode", args ?? [], opts);
    });

  agent
    .command("opencode-desktop")
    .description("Launch OpenCode Desktop with ModelWorks models")
    .option("--print", "Show injected config, don't launch")
    .action(async (opts) => {
      requireAuth();
      await cmdAgentLaunch("opencode-desktop", [], opts);
    });

  agent
    .command("abacus [args...]")
    .description("Launch Abacus with ModelWorks models")
    .option("--print", "Show injected launch env, don't launch")
    .allowUnknownOption(true)
    .action(async (args, opts) => {
      requireAuth();
      await cmdAgentLaunch("abacus", args ?? [], opts);
    });

  agent
    .command("history [filter]")
    .description("Show circuit run history (list, or show a specific run by UID)")
    .option("--user <name>", "Filter by caller username")
    .option("--circuit <uid>", "Filter by circuit UID")
    .action(async (filter, opts) => {
      requireAuth();
      await cmdHistory(filter, opts);
    });

  // config group (list / get / set / unset / path)
  const config = program
    .command("config")
    .description("View and edit xrouter settings");

  config
    .command("list")
    .description("Show all config keys and their effective values")
    .action(async () => {
      await cmdConfigList();
    });

  config
    .command("get <key>")
    .description("Show the effective value of one config key")
    .action(async (key: string) => {
      await cmdConfigGet(key);
    });

  config
    .command("set <key> <value>")
    .description("Set a config key (validated before writing)")
    .action(async (key: string, value: string) => {
      requireAuth();
      await cmdConfigSet(key, value);
    });

  config
    .command("unset <key>")
    .description("Remove a config key, returning to its default")
    .action(async (key: string) => {
      await cmdConfigUnset(key);
    });

  config
    .command("path")
    .description("Print the xrouter config directory")
    .action(async () => {
      await cmdConfigPath();
    });

  // auth group
  const auth = program
    .command("auth")
    .description("Authentication commands");

  auth
    .command("login")
    .description("Login via OAuth (opens browser)")
    .action(async () => {
      const opts = program.opts();
      await cmdAuthLogin(opts.apiBase);
    });

  auth
    .command("logout")
    .description("Logout and revoke credentials")
    .action(async () => {
      await cmdAuthLogout();
    });

  auth
    .command("status")
    .description("Show current user and token status")
    .action(async () => {
      await cmdAuthStatus();
    });

  // wallet group (balance / transactions / reload)
  registerWalletCommand(program);

  // metrics — the local routing-stats ledger
  program
    .command("metrics")
    .description(
      "Totals, usage profile, and per-circuit health from the local metrics ledger",
    )
    .action(() => {
      void cmdMetrics();
    });

  // optimize — the offline AI advisor over the ledger
  program
    .command("optimize")
    .description(
      "Ask an AI advisor (one cheap circuit call) how to tune your routing from your own stats",
    )
    .option("--judge <circuit_uid>", "Pin the advisor judge circuit")
    .option("--apply", "Write the accepted suggestions to config.json")
    .action((opts: { judge?: string; apply?: boolean }) => {
      void cmdOptimize(opts);
    });

  // logs — the persistent session logs
  program
    .command("logs")
    .description(
      "Show the latest session log (routed requests, misses, refreshes)",
    )
    .option("--list", "List session logs instead of showing the latest")
    .option("--lines <n>", "Tail only the last <n> lines of the latest log", (v) => Number(v))
    .action((opts: { list?: boolean; lines?: number }) => {
      cmdLogs(opts);
    });

  // context group (router context optimizer: list / show / stats / purge)
  const context = program
    .command("context")
    .description(
      "Inspect router context-optimizer sessions (shadow transcripts, " +
        "frozen compaction compartments, and the global stats ledger)",
    );

  context
    .command("list")
    .description("List all shadow-transcript sessions")
    .action(async () => {
      await cmdContextList();
    });

  context
    .command("show <uid>")
    .description("Show one session's record and frozen compartments")
    .option(
      "--turn <n>",
      "Show one turn's wire bookkeeping instead (agent-sent vs wire-sent)",
      (v: string) => Number.parseInt(v, 10),
    )
    .action(async (uid: string, opts: { turn?: number }) => {
      await cmdContextShow(uid, opts);
    });

  context
    .command("stats")
    .description(
      "Show the global cumulative ledger (survives session purges)",
    )
    .action(async () => {
      await cmdContextStats();
    });

  context
    .command("cost <uid>")
    .description(
      "Reconcile one session against the wallet (turn spend, historian " +
        "compaction bill, and net optimizer savings)",
    )
    .action(async (uid: string) => {
      await cmdContextCost(uid);
    });

  context
    .command("purge [uid]")
    .description(
      "Delete one session's raw transcript and compartments (requires --yes); " +
        "pass --all to purge every session",
    )
    .option("--all", "Purge every context session")
    .option(
      "--yes",
      "Confirm the purge (raw transcripts and compartments are deleted)",
    )
    .action(async (uid: string | undefined, opts: { all?: boolean; yes?: boolean }) => {
      if (!opts.all && !uid) {
        console.error(
          "Provide a session uid, or --all to purge every session.",
        );
        process.exit(1);
      }
      await cmdContextPurge(opts.all ? "" : (uid as string), opts);
    });

  program.action(async (opts) => {
    requireAuth();
    await cmdXrouter(opts);
  });

  program
    .command("update")
    .description(
      "Update xrouter to the latest GitHub release (curl installs) or " +
        "print the matching update command for your install method",
    )
    .option("--check", "Only report the latest release; install nothing")
    .action(async (opts: { check?: boolean }) => {
      await cmdUpdate(opts);
    });

  return program;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * A bare `xrouter <session-id>` positional caught by the pre-parse
 * (main). The shape gate for EVERY known harness runs there, so a real
 * command/flag name can never end up in here; cmdXrouter resolves it
 * against the default harness's own sessions and either resumes the
 * session or launches fresh.
 */
let pendingSessionRef: string | null = null;

async function main(): Promise<void> {
  const program = buildCli();
  const argv = process.argv.slice(2);

  const apiBaseIdx = argv.indexOf("--api-base");
  if (apiBaseIdx !== -1 && apiBaseIdx + 1 < argv.length) {
    process.env.XROUTER_API_BASE = argv[apiBaseIdx + 1];
  }

  // The bare-launch default action (below) absorbs any unknown token as
  // agent args, so Commander's own did-you-mean never fires for typos at
  // the top level. Catch them before parsing: seed the global output
  // flags from argv, and reject unknown top-level commands with a
  // did-you-mean suggestion.
  const scan = scanGlobalArgv(argv);
  setGlobalFlags(scan);

  // Bare or flags-only launch in a non-interactive shell can't run the
  // primary action (launching the agent is interactive by design), and
  // would otherwise hang silently on the agent's TUI. Print the top-level
  // help instead — gh's bare-launch convention (stdout, exit 0).
  // Explicit --version/-v or --help/-h still work: scripts (CI, installer
  // verification) must be able to ask for the version, so let Commander
  // parse those rather than falling back to help.
  const versionRequested = argv.includes("--version") || argv.includes("-v");
  const helpRequested = argv.includes("--help") || argv.includes("-h");
  if (
    scan.firstPositional === null &&
    process.stdin.isTTY !== true &&
    !versionRequested &&
    !helpRequested
  ) {
    program.outputHelp();
    process.exit(0);
  }

  if (
    scan.firstPositional !== null &&
    !TOP_LEVEL_COMMANDS.includes(scan.firstPositional)
  ) {
    const refLike = listAvailableAgents().some((a) =>
      isSessionRefLike(scan.firstPositional!, a.name),
    );
    if (refLike && process.stdin.isTTY === true) {
      // `xrouter <session-id>` — the smart launch. Stash and strip so
      // the default action runs; cmdXrouter probes the default
      // harness's sessions and resumes or starts fresh. Non-TTY keeps
      // today's behavior (resume is interactive by design — a silent
      // TUI hang in a piped shell would be the alternative).
      pendingSessionRef = scan.firstPositional;
      // Strip it from process.argv itself — parseAsync (below) reads the
      // real argv, not the local slice.
      const realIdx = process.argv.indexOf(scan.firstPositional);
      if (realIdx !== -1) process.argv.splice(realIdx, 1);
    } else {
      const suggestion = suggestCommand(scan.firstPositional, TOP_LEVEL_COMMANDS);
      console.error(`Unknown command '${scan.firstPositional}'.`);
      if (suggestion) {
        console.error(`Did you mean '${suggestion}'?`);
      }
      console.error("Run `xrouter --help` to see the available commands.");
      process.exit(1);
    }
  }

  // Update machinery, gcloud-style: a bounded cache probe at startup
  // (at most one network fetch per 24h, prints nothing), then the
  // "is available" offer after the command completes so it never
  // scrolls away under output. Interactive sessions get the context
  // line and a y/n prompt (yes updates on the spot); piped output
  // gets the printed recipe. Both suppressed by --json/--quiet,
  // XROUTER_NO_UPDATE_CHECK=1, and for `update`/`--version`. After
  // the unknown-command exit so a typo never prints a stale notice.
  await probeUpdateCache(scan);

  try {
    await program.parseAsync(process.argv);
    await offerUpdate(scan);
  } catch (err) {
    // CatalogUnavailableError already rendered its full notice (rate-limit
    // block, hints) at the catalog boundary — re-printing a one-line
    // `error:` under it is noise. Exit non-zero and let the notice speak.
    if (err instanceof CatalogUnavailableError) {
      process.exit(1);
    }
    console.error(`error: ${(err as Error).message}`);
    await offerUpdate(scan);
    process.exit(1);
  }
}

// The CLI runs only in a real invocation: tests import this module to
// drive the exported handlers directly, behind XROUTER_SKIP_MAIN (#3847).
if (!process.env.XROUTER_SKIP_MAIN) {
  main();
}