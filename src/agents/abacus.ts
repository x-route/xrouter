/**
 * Abacus agent — Empero's terminal coding agent (https://abacus.empero.org),
 * driven entirely through environment variables: `ABACUS_BASE_URL` points
 * it at the local xrouter proxy and `ABACUS_MODEL` pins the default
 * circuit. No generated config file and nothing written to disk — unlike
 * the OpenCode targets, the bridge between harness and proxy is pure env.
 *
 * Wire: abacus speaks `--protocol chat-completions` (the OpenAI
 * chat-completions shape), the format the ModelWorks proxy serves
 * natively. The anthropic/responses protocols have no proxy support
 * and must never be passed.
 *
 * @module
 */

import { resolveDefaultModel } from "../catalog.js";
import { hasBinary } from "./detect.js";
import {
  runAgentSession,
  type AgentSessionTarget,
  type AgentSpawnSpec,
} from "./session.js";
import type {
  Agent,
  AgentContext,
  LaunchOptions,
  LaunchResult,
} from "./types.js";

const ABACUS_HOME = "https://abacus.empero.org";
const ABACUS_RELEASES = "https://github.com/empero-org/abacus/releases/latest";

/** Install hints shown when the `abacus` binary is missing. */
const ABACUS_INSTALL = [
  `Download the CLI for your platform from ${ABACUS_RELEASES}, verify the release checksum, and put it on your PATH as \`abacus\` (guide: ${ABACUS_HOME}).`,
];

/**
 * The environment that connects abacus to the ModelWorks proxy. Pure
 * (testable without a TTY or proxy): given the proxy port and the
 * default model id, produce the three env vars abacus reads.
 */
export function buildAbacusEnv(
  proxyPort: number,
  defaultModel: string,
): Record<string, string> {
  return {
    // `--base-url`'s env form: every request goes to the local xrouter
    // proxy, which injects the ModelWorks token upstream.
    ABACUS_BASE_URL: `http://127.0.0.1:${proxyPort}`,
    // Dummy key — the proxy replaces the Authorization header wholesale.
    ABACUS_API_KEY: "xrouter",
    // Family id (auto-route) or circuit model_id — the proxy routes on
    // the chat-completions `model` field either way.
    ABACUS_MODEL: defaultModel,
  };
}

/** Print install hints when the `abacus` binary is missing. */
function printAbacusInstallHint(): void {
  console.error("\n✗ abacus is not installed.\n");
  for (const hint of ABACUS_INSTALL) {
    console.error(`  ${hint}`);
  }
  console.error("");
}

/** Resolve the abacus binary. Returns null when it is not on PATH. */
export function resolveAbacusBinary(): string | null {
  return hasBinary("abacus") ? "abacus" : null;
}

/** The abacus session target (exported for tests). */
export const abacusTarget: AgentSessionTarget = {  name: "abacus",
  resolve: () => resolveAbacusBinary(),
  printInstallHint: printAbacusInstallHint,

  prepare(_resolved, runtime, opts): AgentSpawnSpec {
    return {
      command: "abacus",
      // Claude-style harnesses speak other wire formats we do not
      // proxy; pin the OpenAI chat-completions shape explicitly so the
      // user's abacus config cannot silently pick another one.
      args: ["--protocol", "chat-completions", ...opts.args],
      env: buildAbacusEnv(runtime.proxyPort, runtime.defaultModel),
    };
  },

  printRuntime(runtime) {
    console.log(
      `Proxy: http://localhost:${runtime.proxyPort} → ${runtime.apiBase}`,
    );
    console.log("");
    console.log("Abacus launch settings:");
    for (const [key, value] of Object.entries(
      buildAbacusEnv(runtime.proxyPort, runtime.defaultModel),
    )) {
      console.log(`  ${key}=${value}`);
    }
    console.log("  --protocol chat-completions");
  },
};

/** The Abacus agent plugin. */
export const abacusAgent: Agent = {
  name: "abacus",
  description:
    "Launch Abacus (Empero) with ModelWorks circuits as its model provider",
  binary: "abacus",
  installHints: ABACUS_INSTALL,

  buildConfig(ctx: AgentContext): Record<string, string> {
    const defaultModel = resolveDefaultModel(ctx.config, ctx.catalog);
    return buildAbacusEnv(ctx.proxyPort, defaultModel);
  },

  async launch(ctx: AgentContext, opts: LaunchOptions): Promise<LaunchResult> {
    return runAgentSession(ctx, opts, abacusTarget);
  },
};
