/**
 * First-run onboarding wizard: after `xrouter init` logs the user in, they
 * pick a default agent harness and a default model, saved into the global
 * config.
 *
 * Order of steps: harness first, model second. The harness menu is
 * xrouter's equivalent of Abacus's first-run model-provider picker —
 * except xrouter itself is the model provider, so the first choice it
 * asks of the user is which harness they drive. The menu lists only
 * supported harnesses actually installed on this machine (a PATH
 * scan); re-running `xrouter init --force` re-scans and re-picks after
 * a new one is installed.
 *
 * The harness step needs neither a login nor a catalog — a pure scan —
 * so `xrouter init` runs it before the login step. The model step needs
 * a TTY and login; in non-interactive shells the wizard is skipped
 * entirely and xrouter behaves exactly as before.
 *
 * @module
 */

import { listAgents, listAvailableAgents } from "./agents/registry.js";
import { buildModelCandidates, fuzzySelect, type ModelCandidate } from "./ui/picker.js";
import { promptMenu, type MenuRow } from "./ui/menu.js";
import { log } from "./log.js";
import { loadCatalog } from "./catalog.js";
import type { Catalog } from "./types.js";
import { withSpinner } from "./spinner.js";
import { printStepDone } from "./ui/banner.js";
import { getValidAccessToken, loadCredentials, getApiBase } from "./auth.js";
import { readConfig, readState, writeConfig, writeState } from "./project.js";

/** Injectable pickers — tests pass fakes; prod uses the real UI. */
export interface OnboardingPickers {
  pickModel?(
    candidates: ModelCandidate[],
    initialQuery?: string,
  ): Promise<ModelCandidate | null>;
  pickAgent?(rows: MenuRow[]): Promise<MenuRow | null>;
}

export interface OnboardingOptions {
  /** Force the wizard's steps to run even if defaults are already set. */
  force?: boolean;
  /** Fake pickers for tests. */
  pickers?: OnboardingPickers;
  /** Catalog loader override for tests (skips token + API access). */
  loadCatalog?: () => Promise<Catalog | null>;
  /** Available-agents override for tests (skips PATH detection). */
  availableAgents?: Array<{ name: string; description: string }>;
}

/**
 * True when the terminal can run the interactive wizard.
 * Separate from `isInteractive()` in the registry, which some agents
 * monkey-patch in tests.
 */
function isWizardInteractive(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

// ---------------------------------------------------------------------------
// Harness step
// ---------------------------------------------------------------------------

/** Harness rows for the menu: installed harnesses, opencode recommended. */
function harnessRows(
  available: Array<{ name: string; description: string }>,
): MenuRow[] {
  return available.map((a) => ({
    label: a.name,
    detail: a.description,
    badge: a.name === "opencode" ? "recommended" : undefined,
  }));
}

/**
 * Resolve the harness to default to from the installed list. Exactly one
 * option is taken directly (no pointless prompt); two or more open the
 * numbered menu. Returns the agent name, or null when the user cancels.
 */
async function pickHarness(
  pickers: OnboardingPickers,
  available: Array<{ name: string; description: string }>,
): Promise<string | null> {
  if (available.length === 1) return available[0].name;
  const rows = harnessRows(available);
  const picked = await (pickers.pickAgent ?? defaultPickAgent)(rows);
  return picked?.label ?? null;
}

async function defaultPickAgent(rows: MenuRow[]): Promise<MenuRow | null> {
  const defaultIndex = Math.max(1, rows.findIndex((r) => r.label === "opencode") + 1);
  return promptMenu({
    title: "Connect your agent harness",
    note:
      "xrouter provides the models — this picks which coding tool it drives. " +
      "Change it any time with `xrouter agent set`.",
    rows,
    promptLabel: "Harness",
    defaultIndex,
  });
}

/**
 * The harness step of the wizard — the first interaction of a first run.
 * Scans the machine and offers only supported harnesses that are
 * actually installed. Nothing is set when none are installed (the user
 * gets an install hint instead) or when the pick is cancelled.
 */
export async function runHarnessStep(
  opts: OnboardingOptions = {},
): Promise<void> {
  if (!isWizardInteractive()) return;
  const config = readConfig();
  const state = readState();

  if (!opts.force && state.onboarded_agent) {
    printStepDone(
      "Pick your default agent harness",
      `already set: ${config.default_agent ?? "(none)"}`,
    );
    return;
  }

  const available =
    opts.availableAgents ??
    listAvailableAgents().map((a) => ({
      name: a.name,
      description: a.description,
    }));
  if (available.length === 0) {
    log.warn(
      "No supported agent harness is installed on this machine.\n" +
        "Install one of:\n" +
        listAgents()
          .map((a) => `  ${a.name} (${a.binary}) — ${a.description}`)
          .join("\n"),
    );
    return;
  }

  const agent = await pickHarness(opts.pickers ?? {}, available);
  if (!agent) return;

  config.default_agent = agent;
  state.onboarded_agent = true;
  writeConfig(config);
  writeState(state);
  printStepDone(
    `Pick your default agent harness — ${agent}`,
    available.length === 1 && agent === available[0].name
      ? "only installed harness"
      : undefined,
  );
}

// ---------------------------------------------------------------------------
// Model step
// ---------------------------------------------------------------------------

/**
 * The default-model step of the wizard. Returns the picked candidate
 * (or null when skipped/cancelled).
 */
async function modelStep(
  pickers: OnboardingPickers,
  catalogLoader?: () => Promise<Catalog | null>,
): Promise<ModelCandidate | null> {
  const catalog = catalogLoader
    ? await catalogLoader()
    : await loadWizardCatalog();
  if (!catalog) return null;
  const candidates = buildModelCandidates(catalog);
  if (candidates.length === 0) {
    log.warn("No available models in the catalog.");
    return null;
  }
  const pick = pickers.pickModel ?? defaultPickModel;
  return pick(candidates);
}

async function defaultPickModel(
  candidates: ModelCandidate[],
  initialQuery?: string,
): Promise<ModelCandidate | null> {
  return fuzzySelect(candidates, {
    title: "Pick your default model",
    initialQuery,
  });
}

/** Load the catalog with the stored token; null when not logged in. */
async function loadWizardCatalog(): Promise<Catalog | null> {
  const creds = loadCredentials();
  if (!creds) return null;
  const token = await getValidAccessToken();
  if (!token) return null;
  const apiBase = getApiBase(creds);
  return withSpinner("Fetching model catalog…", () =>
    loadCatalog({ apiBase, token }),
  );
}

/** Describe a picked candidate for the step line (no UID noise). */
function describePick(candidate: ModelCandidate): string {
  return candidate.kind === "auto-route"
    ? `${candidate.familyName} (Auto Route)`
    : candidate.label;
}

/**
 * The default-model step of the wizard: fuzzy-pick the model to pin as
 * `default_circuit`. Cancelled or unavailable catalogs leave the
 * config untouched.
 */
export async function runModelStep(
  opts: OnboardingOptions = {},
): Promise<void> {
  if (!isWizardInteractive()) return;
  const config = readConfig();
  const state = readState();

  if (!opts.force && state.onboarded_model) {
    printStepDone(
      "Pick a default model",
      `already set: ${config.default_circuit ?? "Auto Route"}`,
    );
    return;
  }

  const picked = await modelStep(opts.pickers ?? {}, opts.loadCatalog);
  if (!picked) return;

  if (picked.kind === "auto-route") {
    // Pin the family id: the router picks among that family's
    // circuits (auto-route with failover).
    config.default_circuit = picked.familyId;
  } else if (picked.circuitUid) {
    config.default_circuit = picked.circuitUid;
  }
  state.onboarded_model = true;
  writeConfig(config);
  writeState(state);
  printStepDone(`Pick a default model — ${describePick(picked)}`);
}

// ---------------------------------------------------------------------------
// The wizard
// ---------------------------------------------------------------------------

/**
 * Run both onboarding steps in order — harness first, then model. A step
 * whose state flag is already set is skipped unless `force` is true.
 * (`xrouter init` runs the harness step even earlier — before login —
 * via {@link runHarnessStep}; this composite backs `xrouter auth
 * login`.)
 */
export async function runOnboarding(
  opts: OnboardingOptions = {},
): Promise<void> {
  await runHarnessStep(opts);
  await runModelStep(opts);
}
