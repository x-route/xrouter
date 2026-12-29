/**
 * Tests for the onboarding wizard steps: state.json flag gating, the
 * config/state writes on completion, and the interactive guard.
 *
 * The wizard is harness-first, model-second: the harness step scans
 * the machine and offers only installed harnesses (the picker is only
 * consulted when two or more are installed — a single harness is set
 * directly); the model step uses the injected model picker. Both steps
 * are also exported separately for `xrouter init`, which runs the
 * harness step even before login.
 *
 * Uses the injected pickers and catalog loader so no TTY, token, or API
 * access is needed.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  runHarnessStep,
  runModelStep,
  runOnboarding,
  type OnboardingPickers,
} from "../src/onboarding.js";
import type { Catalog } from "../src/types.js";
import { withXrouterConfigHome } from "./helpers.js";
import {
  readConfig,
  readState,
  writeConfig,
  writeState,
} from "../src/project.js";
import type { ModelCandidate } from "../src/ui/picker.js";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Run `fn` inside a fresh, isolated xrouter config home (XDG temp dir),
 * cleaning up afterwards regardless of outcome.
 */
async function inConfigHome(fn: () => Promise<void>): Promise<void> {
  const { cleanup } = withXrouterConfigHome();
  try {
    await fn();
  } finally {
    cleanup();
  }
}

/** Force `isWizardInteractive()` to return `tty` while `fn` runs, restoring
 * the real values afterwards.
 */
async function withTty(tty: boolean, fn: () => Promise<void>): Promise<void> {
  const props: Array<typeof process.stdin | typeof process.stdout> = [
    process.stdin,
    process.stdout,
  ];
  const saved = props.map((stream) =>
    Object.getOwnPropertyDescriptor(stream, "isTTY"),
  );
  try {
    for (const stream of props) {
      Object.defineProperty(stream, "isTTY", {
        value: tty,
        configurable: true,
      });
    }
    await fn();
  } finally {
    props.forEach((stream, i) => {
      const desc = saved[i];
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else delete (stream as { isTTY?: boolean }).isTTY;
    });
  }
}

/** A catalog with a default family (gpt-x) plus one other family circuit. */
function wizardCatalog(): Catalog {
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
            adaptor_uid: null,
            zdr_verified: true,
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
      {
        id: "deepseek-v4",
        name: "DeepSeek V4",
        vendor: "DeepSeek",
        circuits: [
          {
            circuit_uid: "c-dsk-flash",
            version_uid: "cv-dsk-flash",
            version_state: "RUNNING",
            adaptor_uid: null,
            zdr_verified: true,
            declared_countries: [],
            detected_countries: [],
            name: "dsk-flash",
            owner_username: "carol",
            description: "",
            family_id: "deepseek-v4",
            model_id: "deepseek-v4/carol/dsk-flash",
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

/** Harnesses as PATH detection would report them. */
const HARNESS_OPENCODE = [{ name: "opencode", description: "OpenCode" }];
const HARNESS_BOTH = [
  { name: "opencode", description: "Launch OpenCode with ModelWorks circuits" },
  { name: "abacus", description: "Launch Abacus with ModelWorks circuits" },
];

/** Pickers that record what was asked (and in which order) and return a
 * canned answer. */
function makePickers(answers: {
  model?: (candidates: ModelCandidate[]) => ModelCandidate | null;
  agent?: (candidates: ModelCandidate[]) => ModelCandidate | null;
}) {
  const order: string[] = [];
  const calls: {
    modelCandidates?: ModelCandidate[];
    agentCandidates?: ModelCandidate[];
  } = {};
  const pickers: OnboardingPickers = {
    pickModel: async (candidates) => {
      order.push("model");
      calls.modelCandidates = candidates;
      return answers.model ? answers.model(candidates) : null;
    },
    pickAgent: async (candidates) => {
      order.push("harness");
      calls.agentCandidates = candidates;
      return answers.agent ? answers.agent(candidates) : null;
    },
  };
  return { pickers, order, calls };
}

/** A picker set that must never be called (asserts gating). */
function neverPickers() {
  const boom = (which: string) => async () => {
    throw new Error(`${which} must not be called`);
  };
  return { pickModel: boom("pickModel"), pickAgent: boom("pickAgent") };
}

// ---------------------------------------------------------------------------
// Interactive guard
// ---------------------------------------------------------------------------

test("runOnboarding: no-ops without a TTY", async () => {
  await inConfigHome(async () => {
    await withTty(false, async () => {
      await runOnboarding({
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => wizardCatalog(),
        pickers: neverPickers(),
      });

      // Nothing was written: the config keeps its empty defaults (no
      // default_agent — "unpicked") and no state flags exist.
      assert.equal(readConfig().default_agent, undefined);
      assert.equal(readState().onboarded_model, undefined);
    });
  });
});

// ---------------------------------------------------------------------------
// Full run
// ---------------------------------------------------------------------------

test("runOnboarding: fresh run asks the harness first, then the model", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, order, calls } = makePickers({
        agent: (candidates) =>
          candidates.find((c) => c.circuitUid === "abacus")!,
        model: (candidates) =>
          candidates.find((c) => c.circuitUid === "c-dsk-flash")!,
      });

      await runOnboarding({
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      // Harness first, model second.
      assert.deepEqual(order, ["harness", "model"]);

      // Both pickers were consulted with real candidate lists.
      assert.ok(calls.agentCandidates);
      assert.ok(calls.modelCandidates);

      const config = readConfig();
      assert.equal(config.default_agent, "abacus");
      assert.equal(config.default_circuit, "c-dsk-flash");

      const state = readState();
      assert.equal(state.onboarded_agent, true);
      assert.equal(state.onboarded_model, true);
    });
  });
});

test("runHarnessStep: picker rows carry the installed harnesses, opencode recommended", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        agent: (candidates) => candidates.find((c) => c.circuitUid === "opencode")!,
      });

      await runHarnessStep({ availableAgents: HARNESS_BOTH, pickers });

      const candidates = calls.agentCandidates!;
      assert.equal(candidates.length, 2);
      assert.deepEqual(
        candidates.map((c) => c.circuitUid).sort(),
        ["abacus", "opencode"],
      );
      assert.equal(
        candidates.find((c) => c.circuitUid === "opencode")!.recommended,
        true,
      );
    });
  });
});

test("runHarnessStep: a single installed harness is set without prompting", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({});

      await runHarnessStep({ availableAgents: HARNESS_OPENCODE, pickers });

      // No pointless prompt: the picker was never consulted.
      assert.equal(calls.agentCandidates, undefined);
      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      assert.equal(readState().onboarded_agent, true);
    });
  });
});

test("runHarnessStep: no installed harness sets nothing", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({});

      await runHarnessStep({ availableAgents: [], pickers });

      assert.equal(calls.agentCandidates, undefined);
      assert.equal(readConfig().default_agent, undefined);
      assert.equal(readState().onboarded_agent, undefined);
    });
  });
});

test("runHarnessStep: cancelling the pick leaves everything unset", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers } = makePickers({ agent: () => null });

      await runHarnessStep({ availableAgents: HARNESS_BOTH, pickers });

      assert.equal(readConfig().default_agent, undefined);
      assert.equal(readState().onboarded_agent, undefined);
    });
  });
});

test("runOnboarding: cancelling the harness pick still runs the model step", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, order } = makePickers({
        agent: () => null,
        model: (candidates) => candidates[0],
      });

      await runOnboarding({
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      // The model step is independent — it still completes.
      assert.deepEqual(order, ["harness", "model"]);
      const config = readConfig();
      assert.equal(config.default_agent, undefined);
      assert.equal(readState().onboarded_agent, undefined);
      assert.equal(readState().onboarded_model, true);
    });
  });
});

test("runOnboarding: cancelling the model pick still runs the harness step", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers } = makePickers({
        agent: (candidates) => candidates.find((c) => c.circuitUid === "opencode")!,
        model: () => null,
      });

      await runOnboarding({
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const config = readConfig();
      assert.equal(config.default_circuit, undefined); // untouched
      assert.equal(readState().onboarded_model, undefined);
      // The harness step is independent — it still completes.
      assert.equal(config.default_agent, "opencode");
      assert.equal(readState().onboarded_agent, true);
    });
  });
});

test("runOnboarding: null catalog skips the model step but sets the harness", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      await runOnboarding({
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => null,
        pickers: {
          pickModel: async () => null, // never asked (asserted via result)
          pickAgent: async (candidates) =>
            candidates.find((c) => c.circuitUid === "abacus")!,
        },
      });

      const config = readConfig();
      assert.equal(config.default_agent, "abacus");
      assert.equal(readState().onboarded_agent, true);
      assert.equal(readState().onboarded_model, undefined);
    });
  });
});

// ---------------------------------------------------------------------------
// Model step specifics (auto-route pinning)
// ---------------------------------------------------------------------------

test("runModelStep: auto-route pick pins the family id, replacing a stale pin", async () => {
  await inConfigHome(async () => {
    // Simulate a stale pinned circuit from an earlier setup.
    const before = readConfig();
    before.default_circuit = "c-old";
    writeConfigFixture(before);

    await withTty(true, async () => {
      const { pickers } = makePickers({
        model: (candidates) => candidates[0], // auto-route row
      });

      await runModelStep({
        loadCatalog: async () => wizardCatalog(),
        pickers: pickers,
      });

      const config = readConfig();
      // The wizard catalog's default family id — auto-route within
      // that family, not a stale circuit pin.
      assert.equal(config.default_circuit, "gpt-x");
      assert.equal(readState().onboarded_model, true);
    });
  });
});

test("runModelStep: picker sees default-family Auto Route first, then circuits", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        model: (candidates) => candidates[0],
      });

      await runModelStep({
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      const candidates = calls.modelCandidates!;
      assert.ok(candidates.length >= 3);
      assert.equal(candidates[0].kind, "auto-route");
      assert.equal(candidates[0].familyId, "gpt-x"); // the default family
      assert.equal(candidates[0].recommended, true);
      assert.ok(candidates.some((c) => c.circuitUid === "c-gpt-fast"));
      assert.ok(candidates.some((c) => c.circuitUid === "c-dsk-flash"));
    });
  });
});

// ---------------------------------------------------------------------------
// Gating: already onboarded
// ---------------------------------------------------------------------------

test("runOnboarding: onboarded steps are skipped", async () => {
  await inConfigHome(async () => {
    const before = readConfig();
    before.default_agent = "opencode";
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);
    writeStateFixture({ onboarded_agent: true, onboarded_model: true });

    await withTty(true, async () => {
      await runOnboarding({
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => wizardCatalog(),
        pickers: neverPickers(), // would throw if a step ran
      });

      const config = readConfig();
      assert.equal(config.default_agent, "opencode");
      assert.equal(config.default_circuit, "c-gpt-fast");
    });
  });
});

test("runOnboarding: force re-runs completed steps", async () => {
  await inConfigHome(async () => {
    const before = readConfig();
    before.default_agent = "opencode";
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);
    writeStateFixture({ onboarded_agent: true, onboarded_model: true });

    await withTty(true, async () => {
      const { pickers, calls } = makePickers({
        agent: (candidates) =>
          candidates.find((c) => c.circuitUid === "abacus")!,
        model: (candidates) =>
          candidates.find((c) => c.circuitUid === "c-dsk-flash")!,
      });

      await runOnboarding({
        force: true,
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      assert.ok(calls.agentCandidates); // harness step re-ran
      assert.ok(calls.modelCandidates); // model step re-ran
      const config = readConfig();
      assert.equal(config.default_agent, "abacus"); // re-picked
      assert.equal(config.default_circuit, "c-dsk-flash");
    });
  });
});

test("runOnboarding: only the incomplete step runs", async () => {
  await inConfigHome(async () => {
    writeStateFixture({ onboarded_model: true }); // harness step still due
    const before = readConfig();
    before.default_circuit = "c-gpt-fast";
    writeConfigFixture(before);

    await withTty(true, async () => {
      const { pickers, order, calls } = makePickers({
        agent: (candidates) =>
          candidates.find((c) => c.circuitUid === "opencode")!,
      });

      await runOnboarding({
        availableAgents: HARNESS_BOTH,
        loadCatalog: async () => wizardCatalog(),
        pickers,
      });

      assert.equal(calls.modelCandidates, undefined); // model step skipped
      assert.deepEqual(order, ["harness"]); // harness step ran
      assert.equal(readConfig().default_agent, "opencode");
      assert.equal(readConfig().default_circuit, "c-gpt-fast"); // untouched
      assert.equal(readState().onboarded_agent, true);
    });
  });
});

// ---------------------------------------------------------------------------
// Step composition used by `xrouter init`
// ---------------------------------------------------------------------------

test("runHarnessStep + runModelStep: compose to the same result as runOnboarding", async () => {
  await inConfigHome(async () => {
    await withTty(true, async () => {
      const answers = {
        agent: (candidates: ModelCandidate[]) =>
          candidates.find((c) => c.circuitUid === "abacus")!,
        model: (candidates: ModelCandidate[]) =>
          candidates.find((c) => c.circuitUid === "c-dsk-flash")!,
      };
      const a = makePickers(answers);
      const b = makePickers(answers);

      await runHarnessStep({
        availableAgents: HARNESS_BOTH,
        pickers: a.pickers,
      });
      await runModelStep({
        loadCatalog: async () => wizardCatalog(),
        pickers: b.pickers,
      });

      const config = readConfig();
      assert.equal(config.default_agent, "abacus");
      assert.equal(config.default_circuit, "c-dsk-flash");
      assert.equal(readState().onboarded_agent, true);
      assert.equal(readState().onboarded_model, true);
    });
  });
});

// ---------------------------------------------------------------------------
// Local fixture writers
// ---------------------------------------------------------------------------

function writeConfigFixture(config: ReturnType<typeof readConfig>): void {
  writeConfig(config);
}

function writeStateFixture(state: {
  onboarded_agent?: boolean;
  onboarded_model?: boolean;
}): void {
  // Merge into whatever readState() auto-creates so other fields survive.
  writeState({ ...readState(), ...state });
}
