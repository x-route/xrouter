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

/** The LLMSync service principal — owns every sync-created circuit. */
const LLMSYNC_USER_UID = "usr-d13yb8r55v512t0xa89ri4xd";

// ---------------------------------------------------------------------------
// Platform fetch helpers
// ---------------------------------------------------------------------------

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const body = await res.json();
  return body.payload ?? body;
}

async function listLlmsyncCircuits() {
  const all = [];
  for (let page = 1; ; page++) {
    const rows = await getJson(
      `${apiBase}/api/users/${LLMSYNC_USER_UID}/circuits?limit=50&page=${page}`,
    );
    all.push(...rows);
    if (rows.length < 50) break;
  }
  return all.filter((c) => c.created_by === "llmsync");
}

async function getPrimaryVersion(circuitUid) {
  try {
    return await getJson(`${apiBase}/api/circuits/${circuitUid}/primary`);
  } catch {
    return null;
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

  // Group by family id (two circuits with the same id = one family).
  // Prefer the curated family id when one matches.
  const groups = new Map();
  for (const { circuit, readme } of live) {
    const derived = familyIdFrom(circuit.name, readme);
    const norm = normalizeId(derived);
    const id = curatedByNorm.has(norm)
      ? curatedByNorm.get(norm).id
      : derived;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({ circuit, readme });
  }

  const families = [];
  const report = { curated: [], added: [], dropped: [], excluded: [] };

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
