/**
 * `xrouter optimize` — the offline AI advisor.
 *
 * One cheap, user-invoked structured-output call to a circuit from the
 * user's own catalog, over their real ledger stats. It can only suggest
 * routing knobs (`routing_strategy`, `default_circuit`); every suggestion
 * passes a validation gauntlet (known enum values, circuit exists,
 * respects `prefer_zdr` / `preferred_country`) before it is shown, and
 * nothing is applied without `--apply`. The deterministic router never
 * depends on it — there is no per-request AI anywhere (that would break
 * upstream prefix caches).
 *
 * @module
 */

import type { Catalog, CatalogCircuit } from "./types.js";
import type { MetricsEvent } from "./metrics.js";
import { readEvents, totals, usageProfile, isBenched } from "./metrics.js";
import { expectedCost, platformHealthy } from "./router.js";
import type { UsageProfile } from "./metrics.js";
import { ROUTING_STRATEGIES } from "./config_keys.js";

/** Everything the caller resolved for one advisor run. */
export interface AdvisorContext {
  catalog: Catalog;
  /** Live access token for the judge call. */
  token: string;
  /** API base, e.g. `https://modelworks.ai`. */
  apiBase: string;
  /** Current config values the advisor suggests against. */
  current: {
    routing_strategy: string;
    default_circuit: string;
    prefer_zdr: boolean;
    preferred_country: string;
  };
  /** Ledger override for tests; defaults to the real ledger. */
  events?: MetricsEvent[];
  /** Fetch override for tests; defaults to the global. */
  fetchImpl?: typeof fetch;
}

/** What the judge said, after the validation gauntlet. */
export interface AdvisorResult {
  /** Accepted strategy suggestion (validated, in-enum). */
  strategy: string | null;
  /** Accepted circuit suggestion (validated, exists, respects prefs). */
  circuitUid: string | null;
  /** The judge's human-readable rationale (shown even when refusals exist). */
  rationale: string | null;
  /** Why each suggested field was refused (shown to the user, never applied). */
  refusals: string[];
  /** The circuit that judged (for display). */
  judgeUid: string | null;
  /** The judge call itself failed (nothing to show but the error). */
  error: string | null;
}

// ---------------------------------------------------------------------------
// Judge selection
// ---------------------------------------------------------------------------

/**
 * Pick the judge: the cheapest healthy circuit in the family the user
 * actually uses most (by ledger `run` count), else the default family,
 * else the first family with a healthy member. `null` when nothing is
 * judgeable.
 */
export function selectJudge(
  catalog: Catalog,
  events: MetricsEvent[],
  profile: UsageProfile | null,
): CatalogCircuit | null {
  // Most-used family by run count.
  const runsByFamily = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "run") continue;
    const family = event.family_id;
    if (!family) continue;
    runsByFamily.set(family, (runsByFamily.get(family) ?? 0) + 1);
  }
  const rankedFamilies = [...catalog.families].sort(
    (a, b) =>
      (runsByFamily.get(b.id) ?? 0) - (runsByFamily.get(a.id) ?? 0) ||
      (b.default ? 1 : 0) - (a.default ? 1 : 0),
  );

  for (const family of rankedFamilies) {
    const judge = cheapestHealthy(family.circuits, events, profile);
    if (judge) return judge;
  }
  return null;
}

function cheapestHealthy(
  circuits: CatalogCircuit[],
  events: MetricsEvent[],
  profile: UsageProfile | null,
): CatalogCircuit | null {
  const eligible = circuits.filter(
    (c) =>
      c.available &&
      c.enabled &&
      c.adaptor_uid !== null &&
      platformHealthy(c) &&
      !isBenched(c.circuit_uid, events),
  );
  if (eligible.length === 0) return null;
  return [...eligible].sort(
    (a, b) => expectedCost(a, profile) - expectedCost(b, profile),
  )[0];
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

/** Build the compact facts JSON embedded in the judge prompt. */
export function buildAdvisorPayload(
  catalog: Catalog,
  events: MetricsEvent[],
  current: AdvisorContext["current"],
): Record<string, unknown> {
  const profile = usageProfile(events);
  const summary = totals(events);
  const benched = new Set(
    catalog.families
      .flatMap((f) => f.circuits)
      .filter((c) => isBenched(c.circuit_uid, events))
      .map((c) => c.circuit_uid),
  );

  const circuits = catalog.families.flatMap((family) =>
    family.circuits
      .filter((c) => c.available && c.enabled && c.adaptor_uid !== null)
      .map((c) => {
        const runs = events.filter(
          (e) => e.type === "run" && e.circuit_uid === c.circuit_uid,
        );
        const misses = events.filter(
          (e) => e.type === "miss" && e.circuit_uid === c.circuit_uid,
        );
        const failovers = runs.filter((e) => e.type === "run" && e.served_index > 0)
          .length;
        return {
          circuit_uid: c.circuit_uid,
          family: family.id,
          model_id: c.model_id,
          zdr: c.zero_data_retention,
          declared_countries: c.declared_countries,
          detected_countries: c.detected_countries,
          input_per_token: c.pricing?.input_per_token ?? null,
          output_per_token: c.pricing?.output_per_token ?? null,
          avg_response_time_ms: c.stats?.avg_response_time_ms ?? null,
          error_rate: c.stats?.error_rate ?? null,
          availability_status: c.stats?.availability_status ?? null,
          local_runs: runs.length,
          local_misses: misses.length,
          served_as_failover: failovers,
          benched: benched.has(c.circuit_uid),
        };
      }),
  );

  return {
    current_config: current,
    usage_profile: profile,
    ledger_totals: summary,
    candidate_circuits: circuits,
  };
}

/** The judge prompt: facts in, strict JSON out. */
export function buildPrompt(payload: Record<string, unknown>): string {
  return [
    "You are a routing advisor for a model-routing CLI. The user routes requests to circuit",
    "adaptors and wants the best routing configuration given their own usage statistics below.",
    "",
    "Suggest, as strict JSON with no other text:",
    '{"suggested_routing_strategy": "<one of: optimal, balanced, cheapest, fastest, reliable, weighted, random, round-robin>", "suggested_default_circuit": "<circuit_uid or null>", "rationale": "<one short paragraph citing the numbers>"}',
    "",
    "Rules:",
    "- suggested_default_circuit must be a circuit_uid from candidate_circuits, or null (keep Auto Route).",
    "- Respect current_config.prefer_zdr: if true, only suggest a zero-data-retention circuit (zdr: true).",
    "- Respect current_config.preferred_country: if not \"any\", only suggest a circuit whose declared_countries or detected_countries include it.",
    "- Prefer the cheapest option that matches the user's usage profile; explain your reasoning in the rationale.",
    "",
    "USER DATA (JSON):",
    JSON.stringify(payload),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Judge call + response parsing
// ---------------------------------------------------------------------------

/**
 * Collect an OpenAI-style SSE stream (or plain JSON response body) into
 * the completion text.
 */
export function collectCompletion(body: string, isSse: boolean): string {
  if (!isSse) {
    try {
      const parsed = JSON.parse(body) as {
        choices?: Array<{
          message?: { content?: string } | null;
          text?: string;
        }>;
      };
      return parsed.choices?.[0]?.message?.content ?? parsed.choices?.[0]?.text ?? "";
    } catch {
      return "";
    }
  }
  let out = "";
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data.length === 0 || data === "[DONE]") continue;
    try {
      const chunk = JSON.parse(data) as {
        choices?: Array<{
          delta?: { content?: string } | null;
          message?: { content?: string } | null;
          text?: string;
        }>;
      };
      out += chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? chunk.choices?.[0]?.text ?? "";
    } catch {
      // Skip non-JSON keepalive lines.
    }
  }
  return out;
}

/** Extract the JSON object from the judge's text (tolerates fences/prose). */
export function extractJson(text: string): Record<string, unknown> | null {
  const stripped = text.replace(/```(?:json)?/gi, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(stripped.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Run the advisor end-to-end. Returns the validated result. */
export async function runOptimize(
  ctx: AdvisorContext,
  opts?: { judgeUid?: string },
): Promise<AdvisorResult> {
  const events = ctx.events ?? readEvents();
  const profile = usageProfile(events);
  const fetchImpl = ctx.fetchImpl ?? fetch;

  // Judge: pinned by the caller, else auto-selected.
  let judge: CatalogCircuit | null = null;
  if (opts?.judgeUid) {
    judge =
      ctx.catalog.families
        .flatMap((f) => f.circuits)
        .find((c) => c.circuit_uid === opts.judgeUid) ?? null;
    if (!judge || !judge.adaptor_uid) {
      return {
        strategy: null,
        circuitUid: null,
        rationale: null,
        refusals: [],
        judgeUid: null,
        error: `Judge circuit '${opts.judgeUid}' not found in the catalog.`,
      };
    }
  } else {
    judge = selectJudge(ctx.catalog, events, profile);
    if (!judge || !judge.adaptor_uid) {
      return {
        strategy: null,
        circuitUid: null,
        rationale: null,
        refusals: [],
        judgeUid: null,
        error: "No healthy circuit available to run the advisor.",
      };
    }
  }

  // One structured-output call to the judge circuit.
  const payload = buildAdvisorPayload(ctx.catalog, events, ctx.current);
  const prompt = buildPrompt(payload);
  let response: Response;
  try {
    response = await fetchImpl(
      `${ctx.apiBase.replace(/\/$/, "")}/api/circuit-adaptors/${judge.adaptor_uid}/query/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.token}`,
        },
        body: JSON.stringify({
          model: judge.model_id,
          messages: [{ role: "user", content: prompt }],
          stream: true,
          max_tokens: 1500,
        }),
      },
    );
  } catch (err) {
    return {
      strategy: null,
      circuitUid: null,
      rationale: null,
      refusals: [],
      judgeUid: judge.circuit_uid,
      error: `Advisor call failed: ${(err as Error).message}`,
    };
  }
  if (!response.ok) {
    return {
      strategy: null,
      circuitUid: null,
      rationale: null,
      refusals: [],
      judgeUid: judge.circuit_uid,
      error: `Advisor judge returned HTTP ${response.status}.`,
    };
  }

  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();
  const completion = collectCompletion(bodyText, contentType.includes("text/event-stream"));
  if (!completion) {
    return {
      strategy: null,
      circuitUid: null,
      rationale: null,
      refusals: [],
      judgeUid: judge.circuit_uid,
      error: "Advisor judge returned an empty response.",
    };
  }

  const parsed = extractJson(completion);
  if (!parsed) {
    return {
      strategy: null,
      circuitUid: null,
      rationale: null,
      refusals: [],
      judgeUid: judge.circuit_uid,
      error: "Advisor response was not valid JSON; nothing was applied.",
    };
  }

  return validateSuggestion(parsed, ctx.catalog, ctx.current, judge.circuit_uid);
}

// ---------------------------------------------------------------------------
// Validation gauntlet
// ---------------------------------------------------------------------------

const VALID_STRATEGIES: ReadonlySet<string> = new Set(ROUTING_STRATEGIES);

/**
 * Validate the judge's suggestion field by field. Anything failing is
 * refused with a reason (reported, never applied).
 */
export function validateSuggestion(
  parsed: Record<string, unknown>,
  catalog: Catalog,
  current: AdvisorContext["current"],
  judgeUid: string,
): AdvisorResult {
  const refusals: string[] = [];
  const allCircuits = catalog.families.flatMap((f) => f.circuits);

  // --- strategy ---
  let strategy: string | null = null;
  const suggestedStrategy = parsed.suggested_routing_strategy;
  if (typeof suggestedStrategy === "string" && suggestedStrategy.length > 0) {
    if (!VALID_STRATEGIES.has(suggestedStrategy)) {
      refusals.push(
        `Suggested strategy '${suggestedStrategy}' is not a valid routing strategy — refused.`,
      );
    } else if (suggestedStrategy === current.routing_strategy) {
      refusals.push(
        `Strategy is already '${suggestedStrategy}' — nothing to change.`,
      );
    } else {
      strategy = suggestedStrategy;
    }
  }

  // --- default circuit ---
  let circuitUid: string | null = null;
  const suggestedCircuit = parsed.suggested_default_circuit;
  if (typeof suggestedCircuit === "string" && suggestedCircuit.length > 0) {
    const circuit = allCircuits.find((c) => c.circuit_uid === suggestedCircuit);
    if (!circuit) {
      refusals.push(
        `Suggested circuit '${suggestedCircuit}' is not in the catalog — refused.`,
      );
    } else if (suggestedCircuit === current.default_circuit) {
      refusals.push(
        `Default circuit is already '${suggestedCircuit}' — nothing to change.`,
      );
    } else if (current.prefer_zdr && !circuit.zero_data_retention) {
      refusals.push(
        `Suggested circuit '${suggestedCircuit}' retains data, but prefer_zdr is on — refused.`,
      );
    } else if (
      current.preferred_country !== "any" &&
      !circuit.declared_countries.includes(current.preferred_country) &&
      !circuit.detected_countries.includes(current.preferred_country)
    ) {
      refusals.push(
        `Suggested circuit '${suggestedCircuit}' is not hosted in '${current.preferred_country}' — refused.`,
      );
    } else if (!circuit.available || !circuit.enabled || !circuit.adaptor_uid) {
      refusals.push(
        `Suggested circuit '${suggestedCircuit}' is not currently routable — refused.`,
      );
    } else {
      circuitUid = suggestedCircuit;
    }
  }

  const rationale =
    typeof parsed.rationale === "string" && parsed.rationale.length > 0
      ? parsed.rationale
      : null;

  return {
    strategy,
    circuitUid,
    rationale,
    refusals,
    judgeUid,
    error: null,
  };
}
