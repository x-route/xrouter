/**
 * Abacus agent — Empero's terminal coding agent (https://abacus.empero.org).
 *
 * Preferred path: a named `modelworks` provider registered in
 * `~/.abacus/config.toml` (`agents/abacus_provider.ts`), so the
 * harness shows `modelworks/<model>` in its header, lists us under a
 * named provider in `/model` and `/config`, and resolves the wire
 * protocol from the registration. This needs the session proxy on a
 * pinned port — the registration's base URL must be stable.
 *
 * Fallback path (pinned port busy, registration unwritable): the
 * original pure-env bridge — `ABACUS_BASE_URL` points abacus at the
 * proxy and `ABACUS_MODEL` pins the model. Abacus calls that an
 * inline connection and shows it as `cli/<model>`.
 *
 * Wire either way: abacus speaks `--protocol chat-completions` (the
 * OpenAI chat-completions shape), the format the ModelWorks proxy
 * serves natively. The anthropic/responses protocols have no proxy
 * support and must never be passed.
 *
 * @module
 */

import { resolveDefaultModel } from "../catalog.js";
import { readConfig } from "../project.js";
import { hasBinary } from "./detect.js";
import {
  parseAbacusSessions,
  withHarnessProbe,
  type HarnessSession,
} from "./resume.js";
import { ROUTER_BADGE, stripRouterBadge } from "../proxy.js";
import {
  ABACUS_PROVIDER_ID,
  abacusConfigTomlPath,
  abacusProxyPort,
  registerAbacusProvider,
} from "./abacus_provider.js";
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
 * The environment that connects abacus to the ModelWorks proxy on the
 * fallback path. Pure (testable without a TTY or proxy): given the
 * proxy port and the default model id, produce the three env vars
 * abacus reads.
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

/**
 * The model ref abacus should name: family ids get the [ Router ] badge
 * (matching the `/model` rows) so the header shows what routes; pinned
 * circuit model ids (`family/owner/model`, two-plus slashes) keep
 * their raw id — they are a specific model, not a router.
 */
export function harnessModelRef(defaultModel: string): string {
  return defaultModel.includes("/")
    ? defaultModel
    : `${defaultModel}${ROUTER_BADGE}`;
}

/** Print install hints when the `abacus` binary is missing. */
function printAbacusInstallHint(): void {
  console.error("\n✗ abacus is not installed.\n");
  for (const hint of ABACUS_INSTALL) {
    console.error(`  ${hint}`);
  }
  console.error("");
}

/** The harness's own sessions, via its CLI (bounded by the caller). */
export async function listAbacusSessions(): Promise<HarnessSession[] | null> {
  if (!resolveAbacusBinary()) return null;
  return withHarnessProbe("abacus", ["sessions", "--json"], (raw) =>
    parseAbacusSessions(raw),
  );
}

/** Resolve the abacus binary. Returns null when it is not on PATH. */
export function resolveAbacusBinary(): string | null {
  return hasBinary("abacus") ? "abacus" : null;
}

/** The abacus session target (exported for tests). */
export const abacusTarget: AgentSessionTarget = {
  listSessions: listAbacusSessions,
  name: "abacus",
  resolve: () => resolveAbacusBinary(),
  printInstallHint: printAbacusInstallHint,

  preferredProxyPort: (config) => abacusProxyPort(config),

  prepare(_resolved, runtime, opts): AgentSpawnSpec {
    const pinned = abacusProxyPort(readConfig());
    // Claude-style harnesses speak other wire formats we do not
    // proxy; pin the OpenAI chat-completions shape explicitly so the
    // user's abacus config cannot silently pick another one.
    const args = ["--protocol", "chat-completions"];
    if (runtime.proxyPort === pinned) {
      try {
        registerAbacusProvider(`http://127.0.0.1:${pinned}`);
        // Named-provider mode: abacus resolves modelworks/<model>
        // through its own settings, so its header and /model speak
        // "modelworks" instead of the inline "cli". Passthrough
        // args come after, so a user's own -m still wins.
        return {
          command: "abacus",
          args: [
            ...args,
            "-m",
            `${ABACUS_PROVIDER_ID}/${harnessModelRef(runtime.defaultModel)}`,
            ...opts.args,
          ],
          env: {},
        };
      } catch (err) {
        runtime.debug(
          `abacus provider registration failed (${(err as Error).message}) — inline env mode`,
        );
      }
    } else {
      runtime.debug(
        `pinned proxy port ${pinned} is busy — inline env mode for this launch`,
      );
    }
    return {
      command: "abacus",
      args: [...args, ...opts.args],
      env: buildAbacusEnv(runtime.proxyPort, runtime.defaultModel),
    };
  },

  printRuntime(runtime) {
    const pinned = abacusProxyPort(readConfig());
    console.log(`Proxy: http://localhost:${runtime.proxyPort} → ${runtime.apiBase}`);
    console.log("");
    if (runtime.proxyPort === pinned) {
      console.log("Abacus launch mode: named provider");
      console.log(`  provider: ${ABACUS_PROVIDER_ID} (registered in ${abacusConfigTomlPath()})`);
      console.log(`  model: ${ABACUS_PROVIDER_ID}/${harnessModelRef(runtime.defaultModel)}`);
    } else {
      console.log("Abacus launch mode: inline env (pinned port busy)");
      console.log("Abacus launch settings:");
      for (const [key, value] of Object.entries(
        buildAbacusEnv(runtime.proxyPort, runtime.defaultModel),
      )) {
        console.log(`  ${key}=${value}`);
      }
    }
    console.log("  --protocol chat-completions");
  },
};

/** The Abacus agent plugin. */
export const abacusAgent: Agent = {
  listSessions: listAbacusSessions,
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
