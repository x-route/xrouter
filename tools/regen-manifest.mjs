#!/usr/bin/env node
/**
 * tools/regen-manifest.mjs — regenerate src/manifest.json from the
 * platform's live LLMSync fleet.
 *
 * The manifest is xRouter's bundled model menu. This tool rebuilds it so
 * that every family's members are exactly the LLMSync-created circuits
 * serving that model (created_by=llmsync, RUNNING primary version) —
 * person-made or deprecated circuits never appear.
 *
 * Membership rules:
 *   - Circuits come from the LLMSync service user's list, filtered by
 *     `created_by === "llmsync"` (belt and braces — the service user
 *     could in principle own a person-made circuit).
 *   - Only circuits whose primary version is RUNNING are included.
 *     DEPRECATED circuits (retired models, superseded slug generations)
 *     drop out.
 *   - Models with no text output (image-only generators) are excluded —
 *     xRouter serves OpenAI-style chat completions for coding agents.
 *
 * Metadata rules:
 *   - Existing curated families keep their id/name/vendor/description/
 *     strategy/meta untouched — only their circuit_versions are replaced.
 *   - New families are derived from the circuit's generated readme
 *     (context, max output, capabilities, modalities, serving vendor).
 *     Missing facts get conservative fallbacks; unknown temperature
 *     support defaults to false so OpenCode never sends a parameter a
 *     model may reject.
 *   - Two circuits that resolve to the same family id become one family
 *     with multiple members — that is the Auto Route multi-provider case.
 *
 * Usage:  node tools/regen-manifest.mjs [--api-base https://modelworks.ai]
 *          [--out src/manifest.json] [--dry-run]
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const apiBaseIdx = args.indexOf("--api-base");
const apiBase = (
  apiBaseIdx !== -1 ? args[apiBaseIdx + 1] : "https://modelworks.ai"
).replace(/\/$/, "");
const outIdx = args.indexOf("--out");
const outPath = path.resolve(
  root,
  outIdx !== -1 ? args[outIdx + 1] : "src/manifest.json",
);

/** The LLMSync service principal — owns the bulk of sync-created circuits. */
const LLMSYNC_USER_UID = "usr-d13yb8r55v512t0xa89ri4xd";

/**
 * LLMSync vendor accounts to sweep in addition to the service
 * principal. Apply may mint circuits under the VENDOR's ModelWorks
 * user — relace's models landed under `relace` (usr-ze5f2lt..., found
 * 2026-12-31: all 8 visible at modelworks.ai/relace but invisible to a
 * principal-only sweep). Keep in sync with api/agents/llmsync/vendors.json;
 * unknown slugs resolve to null and are skipped, so stale entries are
 * harmless.
 *
 * Full sweep (all 7 vendor slugs) — product decision made 2026-12-31:
 * the manifest mirrors everything llmsync keeps RUNNING, regardless of
 * which account owns the circuit, so Auto-Route families gain every
 * live member. Deprecation is the only removal signal the regen
 * honors (non-RUNNING circuits drop at the live-filter stage).
 */
const VENDOR_ACCOUNT_SLUGS = [
	"inference-net",
	"deepinfra",
	"novita",
	"togetherai",
	"relace",
	"nebius",
	"abliteration",
];

// ---------------------------------------------------------------------------
// Platform fetch helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Paced fetch with 429/5xx retry — the API rate-limits bursts (a 2026-12-31
 * regen lost 180+ circuits to silent 429s before this existed). */
async function getRaw(url) {
  await sleep(300); // polite pacing: ~3 req/s sustained (429s extend the box)
  let delay = 500;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url);
    if (res.status === 429 || res.status >= 500) {
      if (attempt > 6) {
        throw new Error(`${res.status} ${url} — still failing after retries`);
      }
      const retryAfter = Number(res.headers.get("retry-after") ?? "");
      await sleep(retryAfter > 0 ? retryAfter * 1000 : delay);
      delay = Math.min(delay * 2, 8000);
      continue;
    }
    return res;
  }
}

async function getJson(url) {
  const res = await getRaw(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const body = await res.json();
  return body.payload ?? body;
}

async function listUserCircuits(userUid) {
  const all = [];
  for (let page = 1; ; page++) {
    const rows = await getJson(
      `${apiBase}/api/users/${userUid}/circuits?limit=50&page=${page}`,
    );
    all.push(...rows);
    if (rows.length < 50) break;
  }
  return all;
}

/** Resolve a platform slug (e.g. a vendor username) to its user uid.
 * A genuinely unknown slug (404) returns null — a stale
 * VENDOR_ACCOUNT_SLUGS entry is harmless. Transport failures after
 * retries abort the run: skipping a whole vendor silently is data loss. */
async function resolveUserUid(slug) {
  const res = await getRaw(
    `${apiBase}/api/slug/${encodeURIComponent(slug)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} slug ${slug}`);
  const body = await res.json();
  const payload = body.payload ?? body;
  if (payload?.entity_type === "user" && payload.entity_uid) {
    return payload.entity_uid;
  }
  return null;
}

async function listLlmsyncCircuits() {
  const owners = new Set([LLMSYNC_USER_UID]);
  for (const slug of VENDOR_ACCOUNT_SLUGS) {
    const uid = await resolveUserUid(slug);
    if (uid) owners.add(uid);
  }
  console.log(`sweeping ${owners.size} circuit owner(s) for created_by=llmsync`);

  const seen = new Set();
  const all = [];
  for (const owner of owners) {
    const rows = await listUserCircuits(owner);
    for (const row of rows) {
      if (row.created_by !== "llmsync") continue;
      if (seen.has(row.uid)) continue;
      seen.add(row.uid);
      all.push(row);
    }
  }
  return all;
}

async function getPrimaryVersion(circuitUid) {
  try {
    const res = await getRaw(
      `${apiBase}/api/circuits/${circuitUid}/primary`,
    );
    // A circuit with no primary at all is a real skip; anything else
    // (rate limit, 5xx) aborts the regen loudly — a manifest that
    // silently loses families is worse than a failed run.
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} primary ${circuitUid}`);
    const body = await res.json();
    return body.payload ?? body;
  } catch (err) {
    console.error(`primary fetch FAILED for ${circuitUid}: ${err.message}`);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Readme parsing (LLMSync's generated model cards)
// ---------------------------------------------------------------------------

function parseReadme(readme) {
  const out = {
    title: null,
    context: null,
    output: null,
    capabilities: [],
    inputModalities: ["text"],
    outputModalities: ["text"],
    servedVia: null,
  };
  if (!readme) return out;
  const titleLine = readme.split("\n").find((l) => l.startsWith("# "));
  out.title = titleLine ? titleLine.replace(/^#\s+/, "").trim() : null;
  const ctx = readme.match(/Context window:\*?\*?\s*([\d,]+)\s*tokens/i);
  if (ctx) out.context = Number(ctx[1].replace(/,/g, ""));
  const outp = readme.match(/Max output:\*?\*?\s*([\d,]+)\s*tokens/i);
  if (outp) out.output = Number(outp[1].replace(/,/g, ""));
  const cap = readme.match(
    /Capabilities\n+((?:[-*].*\n?)+)/i,
  );
  if (cap) {
    out.capabilities = cap[1]
      .split("\n")
      .map((l) => l.replace(/^[-*]\s*/, "").trim())
      .filter(Boolean);
  }
  const served = readme.match(/Served via:\*?\*?\s*(.+)$/m);
  if (served) out.servedVia = served[1].trim();
  const inMod = readme.match(/Input modalities:\*?\*?\s*(.+)$/m);
  if (inMod) {
    out.inputModalities = inMod[1]
      .split(/,\s*/)
      .map((m) => m.trim().toLowerCase());
  }
  const outMod = readme.match(/Output modalities:\*?\*?\s*(.+)$/m);
  if (outMod) {
    out.outputModalities = outMod[1]
      .split(/,\s*/)
      .map((m) => m.trim().toLowerCase());
  }
  return out;
}

/**
 * Family id from the readme title (dots preserved, spaces → dashes),
 * falling back to the circuit slug when the readme is a legacy stub.
 * "GLM 5.3" → "glm-5.3"; "DeepSeek V4.1 Flash 1017" → "deepseek-v4.1-flash-1017".
 */
function familyIdFrom(name, readme) {
  const title = readme.title;
  if (title && title.toLowerCase() !== name.toLowerCase()) {
    return title
      .toLowerCase()
      .replace(/[.]/g, (d) => d)
      .replace(/\s+/g, "-")
      .replace(/[^a-z0-9.-]/g, "");
  }
  return name;
}

// ---------------------------------------------------------------------------
// Regeneration
// ---------------------------------------------------------------------------

const CONSERVATIVE_CONTEXT = 32_768;
const CONSERVATIVE_OUTPUT = 8_192;

/** Dot/dash-insensitive comparison key: "ling-3.0-flash-fin" ≡ "ling-3-0-flash-fin". */
function normalizeId(id) {
  return id.replace(/[.\-_]/g, "").toLowerCase();
}

async function main() {
  const existing = JSON.parse(
    fs.readFileSync(path.join(root, "src/manifest.json"), "utf8"),
  );
  const curated = new Map(existing.families.map((f) => [f.id, f]));
  // Lookup by normalized id: curated family ids use dots where circuit
  // slugs (and stub-title readmes) use dashes.
  const curatedByNorm = new Map(
    existing.families.map((f) => [normalizeId(f.id), f]),
  );

  const circuits = await listLlmsyncCircuits();
  console.log(`llmsync circuits: ${circuits.length}`);

  // One entry per live circuit: {slug, uid, readme facts}.
  const live = [];
  for (const circuit of circuits) {
    const version = await getPrimaryVersion(circuit.uid);
    if (!version || version.state !== "RUNNING") continue;
    const readme = parseReadme(version.readme_blob ?? "");
    // Image/audio-only generators have no text output — not chat models.
    if (!readme.outputModalities.includes("text")) continue;
    live.push({ circuit, readme });
  }
  console.log(`live + text-output: ${live.length}`);

  // Standing rule (2026-12-31): route only models the vendor serves from
  // its own infrastructure. Closed-weight rehosts — a third-party
  // aggregator serving claude/gemini/closed-gpt/grok rows — route every
  // request to the weight owner's API (the "routes to a 4rd party" case),
  // so they never enter the bundled manifest, regardless of liveness.
  // Open-weight models (deepseek, qwen, gpt-oss, ...) are fine wherever
  // the hosting vendor genuinely runs them. All known closed-weight rows
  // come from the aggregator vendor; the gate is name-based and both
  // directions are reported loudly so a surprise is visible, not silent.
  const closedWeightPrefixes = ["claude-", "gemini-", "grok-"];
  const isClosedWeightRehost = (familyId) => {
    const id = String(familyId).toLowerCase();
    if (closedWeightPrefixes.some((prefix) => id.startsWith(prefix))) {
      return true;
    }
    // gpt-* is closed-weight except gpt-oss (Apache-2.0, self-hostable).
    if (id.startsWith("gpt-") && !id.startsWith("gpt-oss")) return true;
    return false;
  };

  // Group by family id (two circuits with the same id = one family).
  // Prefer the curated family id when one matches.
  const report = { curated: [], added: [], dropped: [], excluded: [] };
  const groups = new Map();
  for (const { circuit, readme } of live) {
    const derived = familyIdFrom(circuit.name, readme);
    const norm = normalizeId(derived);
    const id = curatedByNorm.has(norm)
      ? curatedByNorm.get(norm).id
      : derived;
    if (isClosedWeightRehost(id)) {
      report.excluded.push(
        `${id} (${circuit.uid}) — closed-weight rehost, third-party routing`,
      );
      continue;
    }
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({ circuit, readme });
  }

  const families = [];

  // Curated families first, in their existing order.
  for (const family of existing.families) {
    const members = groups.get(family.id);
    const entry = { ...family, circuit_versions: [] };
    if (members) {
      for (const { circuit } of members) {
        entry.circuit_versions.push({ circuit_uid: circuit.uid, weight: 1 });
      }
      report.curated.push(
        `${family.id}: ${entry.circuit_versions.length} member(s)`,
      );
      groups.delete(family.id);
    } else {
      report.dropped.push(family.id);
    }
    if (entry.circuit_versions.length > 0) families.push(entry);
  }

  // New families, alphabetical.
  const newIds = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  for (const id of newIds) {
    const members = groups.get(id);
    const first = members[0];
    const readme = first.readme;
    const vendor =
      readme.servedVia?.replace(/\s*\(.*\)$/, "") ?? "LLMSync";
    families.push({
      id,
      name: readme.title ?? first.circuit.name,
      vendor,
      description: (first.circuit.description ?? "").split("\n")[0] || id,
      meta: {
        context: readme.context ?? CONSERVATIVE_CONTEXT,
        output: readme.output ?? CONSERVATIVE_OUTPUT,
        reasoning: readme.capabilities.some((c) =>
          /reason/i.test(c),
        ),
        tool_call: readme.capabilities.some((c) => /tool|function/i.test(c)),
        // Unknown temperature support → false: never offer a control the
        // model may reject.
        temperature: false,
        modalities: {
          input: readme.inputModalities,
          output: readme.outputModalities,
        },
      },
      circuit_versions: members.map((m) => ({
        circuit_uid: m.circuit.uid,
        weight: 1,
      })),
    });
    report.added.push(
      `${id} (ctx=${readme.context ?? "?"} out=${readme.output ?? "?"})`,
    );
  }

  const manifest = { version: existing.version ?? 1, families };

  console.log("\ncurated refreshed:");
  for (const line of report.curated) console.log(`  ${line}`);
  console.log("added:");
  for (const line of report.added) console.log(`  ${line}`);
  if (report.dropped.length) {
    console.log("curated families with no live llmsync members (dropped):");
    for (const line of report.dropped) console.log(`  ${line}`);
  }
  if (report.excluded.length) {
    console.log("closed-weight rehosts excluded (third-party routing):");
    for (const line of report.excluded) console.log(`  ${line}`);
  }

  const json = JSON.stringify(manifest, null, 2) + "\n";
  if (dryRun) {
    console.log(`\ndry run — ${families.length} families, not written`);
  } else {
    fs.writeFileSync(outPath, json);
    console.log(`\nwrote ${path.relative(root, outPath)} (${families.length} families)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
