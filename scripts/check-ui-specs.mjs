#!/usr/bin/env node
/**
 * UI component spec conformance checker (src/ui/specs/).
 *
 * Enforces the spec-driven component contract adopted from
 * github/TUIKit (see the specs' format): every src/ui module has a
 * spec, frontmatter is well-formed, tokens resolve against the real
 * palette, and every test-spec block corresponds to a real test()
 * title in BOTH directions (hard parity — spec edits and silent test
 * deletions both fail).
 *
 * Why: code_comments/sdk-xrouter/ui-specs.md
 *
 * Pure functions + CLI. `--root <dir>` points the checker at a fixture
 * tree (tests build violated trees); default is the repo root.
 */

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Parsers (pure)
// ---------------------------------------------------------------------------

/** Split a spec file into frontmatter lines and body. */
export function splitFrontmatter(raw) {
  const lines = raw.split("\n");
  if (lines[0] !== "---") return { fm: [], body: raw, ok: false };
  const end = lines.indexOf("---", 1);
  if (end === -1) return { fm: [], body: raw, ok: false };
  return { fm: lines.slice(1, end), body: lines.slice(end + 1).join("\n"), ok: true };
}

/** Parse our constrained frontmatter: flat keys plus `  - item` lists. */
export function parseFrontmatter(fmLines) {
  const out = {};
  let listKey = null;
  for (const line of fmLines) {
    if (line.startsWith("  - ")) {
      if (!listKey) continue;
      out[listKey].push(line.slice(4).trim());
      continue;
    }
    const m = line.match(/^([A-Za-z_][\w]*):(?:\s+(.*))?$/);
    if (!m) continue;
    listKey = null;
    // `key: []` and bare `key:` mean an empty list, not a string value.
    if (m[2] === undefined || m[2] === "[]") out[m[1]] = [];
    else out[m[1]] = m[2].trim();
    if (Array.isArray(out[m[1]]) && line.endsWith(":")) listKey = m[1];
  }
  return out;
}

/** Palette slot names straight from src/ui/color.ts (single truth). */
export function paletteSlots(colorSrc) {
  const m = colorSrc.match(/export interface Palette \{([\s\S]*?)\n\}/);
  if (!m) return [];
  return [...m[1].matchAll(/^\s{2}(\w+): string;/gm)].map((x) => x[1]);
}

/** test() titles from a TS test file (line-anchored, our house style). */
export function testTitles(testSrc) {
  return [...testSrc.matchAll(/^test\("(.+?)",/gm)].map((m) => m[1]);
}

/** `## <title>` sections of a .test.md, each with props+expect fences. */
export function parseTestSpec(raw) {
  const lines = raw.split("\n");
  const blocks = [];
  let current = null;
  let fence = null;
  for (const line of lines) {
    if (line.startsWith("```")) {
      const tag = line.slice(3).trim();
      if (current) {
        if (fence === null) fence = tag;
        else if (fence === "props" && tag === "expect") current.complete = true;
      }
      continue;
    }
    const h = line.match(/^## (.+)$/);
    if (h) {
      if (current) blocks.push(current);
      current = { title: h[1], complete: false };
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

// ---------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------

const REQUIRED_FM = ["kind", "name", "version", "category", "implementation", "tests"];
const CATEGORIES = ["input", "display", "navigation", "feedback"];
const RFC2119 = /\b(MUST|SHOULD|MAY)\b/;

export function validateSpec({ raw }) {
  const errors = [];
  const { fm, body, ok } = splitFrontmatter(raw);
  if (!ok) return ["frontmatter missing or unterminated"];
  const meta = parseFrontmatter(fm);

  for (const key of REQUIRED_FM) {
    if (meta[key] === undefined || meta[key] === "") errors.push(`frontmatter missing key: ${key}`);
  }
  if (meta.kind && meta.kind !== "component") errors.push(`kind must be "component"`);
  if (meta.version !== undefined && !String(meta.version).match(/^\d+$/)) {
    errors.push("version must be an integer");
  }
  if (meta.category && !CATEGORIES.includes(meta.category)) {
    errors.push(`category must be one of ${CATEGORIES.join(" | ")} (got ${meta.category})`);
  }
  if (!RFC2119.test(body)) errors.push("body must use RFC 2119 keywords (MUST/SHOULD/MAY)");
  if (!/## Rendering example/.test(body)) errors.push('missing "## Rendering example" section');
  if (!/```/.test(body)) errors.push("no fenced rendering example");
  return errors;
}

/** Validate one spec + its .test.md against its real test file. */
export function validateComponent({ specRaw, testSpecRaw, testSrc }) {
  const errors = [];
  errors.push(...validateSpec({ raw: specRaw, slots: [], testSrc }));

  if (!testSpecRaw) errors.push("no matching .test.md spec");
  else errors.push(...validateTestSpecParity(testSpecRaw, testSrc));
  return errors;
}

export function validateTestSpecParity(testSpecRaw, testSrc) {
  const errors = [];
  const { fm, ok } = splitFrontmatter(testSpecRaw);
  if (!ok) return ["test spec frontmatter missing or unterminated"];
  const meta = parseFrontmatter(fm);
  if (meta.kind !== "test") errors.push('test spec kind must be "test"');

  const blocks = parseTestSpec(testSpecRaw);
  if (blocks.length === 0) errors.push("test spec has no test blocks");

  const specTitles = new Set();
  for (const b of blocks) {
    if (!b.complete) errors.push(`test block lacks props+expect fences: ${b.title}`);
    specTitles.add(b.title);
  }
  if (testSrc) {
    const real = new Set(testTitles(testSrc));
    for (const t of specTitles) {
      if (!real.has(t)) errors.push(`spec block has no real test: "${t}"`);
    }
    for (const t of real) {
      if (!specTitles.has(t)) errors.push(`real test is not in the spec: "${t}"`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Tree walk (CLI)
// ---------------------------------------------------------------------------

function checkTree(root) {
  const errors = [];
  const uiDir = join(root, "src", "ui");
  const specsDir = join(uiDir, "specs");
  const colorSrc = readFileSync(join(uiDir, "color.ts"), "utf8");
  const slots = new Set(paletteSlots(colorSrc));

  const uiModules = readdirSync(uiDir)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  const specFiles = existsSync(specsDir)
    ? readdirSync(specsDir).filter((f) => f.endsWith(".md") && !f.endsWith(".test.md"))
    : [];

  const covered = new Set();
  for (const file of specFiles) {
    const specRaw = readFileSync(join(specsDir, file), "utf8");
    const meta = parseFrontmatter(splitFrontmatter(specRaw).fm);

    for (const t of meta.tokens ?? []) {
      if (!slots.has(t)) errors.push(`${file}: unknown token "${t}" (not a Palette slot)`);
    }
    if (!meta.implementation) continue;
    const implPath = join(root, meta.implementation);
    if (!existsSync(implPath)) {
      errors.push(`${file}: implementation not found: ${meta.implementation}`);
      continue;
    }
    covered.add(meta.implementation);
    if (!meta.tests) continue;
    const testPath = join(root, meta.tests);
    if (!existsSync(testPath)) {
      errors.push(`${file}: tests file not found: ${meta.tests}`);
      continue;
    }
    const testSpecPath = join(specsDir, file.replace(/\.md$/, ".test.md"));
    const testSpecRaw = existsSync(testSpecPath)
      ? readFileSync(testSpecPath, "utf8")
      : null;
    if (!testSpecRaw) errors.push(`${file}: no matching .test.md spec`);
    const testSrc = readFileSync(testPath, "utf8");
    errors.push(
      ...validateComponent({ specRaw, testSpecRaw, testSrc })
        .map((e) => `${file}: ${e}`),
    );
  }

  for (const mod of uiModules) {
    const rel = `src/ui/${mod}`;
    if (!covered.has(rel)) errors.push(`src/ui module has no spec: ${rel}`);
  }
  return errors;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main() {
  const argIdx = process.argv.indexOf("--root");
  const here = dirname(fileURLToPath(import.meta.url));
  const root = argIdx !== -1 ? resolve(process.argv[argIdx + 1]) : resolve(here, "..");
  const errors = checkTree(root);
  if (errors.length > 0) {
    console.error(`✖ ${errors.length} UI spec violation(s):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log("✓ UI specs conform");
}

if (process.argv[1] && process.argv[1].endsWith("check-ui-specs.mjs")) {
  main();
}
