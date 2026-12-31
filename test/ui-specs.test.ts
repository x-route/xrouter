/**
 * Tests for scripts/check-ui-specs.mjs — the UI spec conformance
 * checker. Each test builds a minimal healthy spec tree in a temp dir,
 * breaks exactly one thing, and asserts the checker fails with the
 * right complaint; the happy path must exit 0. The checker also runs
 * against the REAL repo tree (below), which enforces hard parity for
 * the actual src/ui/specs/ set every suite run.
 *
 * @module
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CHECKER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/check-ui-specs.mjs",
);

/** Source strings for a minimal healthy fixture tree. */
type FixtureFiles = Record<string, string | undefined>;

function healthyFixture(): FixtureFiles {
  const paletteSpec = [
    "---",
    "kind: component",
    "name: Palette",
    "version: 1",
    "category: display",
    "implementation: src/ui/color.ts",
    "tests: test/palette.test.ts",
    "tokens:",
    "  - a",
    "  - b",
    "---",
    "",
    "# Palette",
    "",
    "Slots MUST mean something.",
    "",
    "## Rendering example",
    "",
    "```",
    "a",
    "```",
    "",
  ].join("\n");
  const paletteTestSpec = [
    "---",
    "kind: test",
    "component: Palette",
    "version: 1",
    "---",
    "",
    "## palette: slots exist",
    "",
    "```props",
    "none",
    "```",
    "",
    "```expect",
    "slots render",
    "```",
    "",
  ].join("\n");
  return {
    "src/ui/color.ts":
      "export interface Palette {\n  a: string;\n  b: string;\n}\n",
    "src/ui/widget.ts": "export function widget(): string {\n  return 'w';\n}\n",
    "src/ui/specs/Palette.md": paletteSpec,
    "src/ui/specs/Palette.test.md": paletteTestSpec,
    "test/palette.test.ts":
      'import { test } from "node:test";\ntest("palette: slots exist", () => {});\n',
    "src/ui/specs/Widget.md": [
      "---",
      "kind: component",
      "name: Widget",
      "version: 1",
      "category: display",
      "implementation: src/ui/widget.ts",
      "tests: test/widget.test.ts",
      "tokens:",
      "  - a",
      "---",
      "",
      "# Widget",
      "",
      "The widget MUST render.",
      "",
      "## Rendering example",
      "",
      "```",
      "w",
      "```",
      "",
    ].join("\n"),
    "src/ui/specs/Widget.test.md": [
      "---",
      "kind: test",
      "component: Widget",
      "version: 1",
      "---",
      "",
      "## widget: works",
      "",
      "```props",
      "nothing",
      "```",
      "",
      "```expect",
      "works",
      "```",
      "",
    ].join("\n"),
    "test/widget.test.ts": 'import { test } from "node:test";\ntest("widget: works", () => {});\n',
  };
}

/** Materialize a fixture tree in a fresh temp dir; `mutate` may edit it. */
function buildTree(
  mutate?: (files: FixtureFiles) => void,
): string {
  const root = mkdtempSync(join(tmpdir(), "ui-specs-"));
  const files = healthyFixture();
  if (mutate) mutate(files);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, String(rel));
    if (content === undefined) continue;
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

/** Run the checker against a tree; capture both streams (never throws). */
function run(root: string): { code: number; output: string } {
  const res = spawnSync(process.execPath, [CHECKER, "--root", root], {
    encoding: "utf8",
  });
  return {
    code: res.status ?? 1,
    output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
  };
}

test("ui-specs: healthy fixture tree passes", () => {
  const res = run(buildTree());
  assert.equal(res.code, 0, res.output);
  assert.match(res.output, /conform/);
});

test("ui-specs: body without RFC 2119 keywords fails", () => {
  const res = run(
    buildTree((files) => {
      files["src/ui/specs/Widget.md"] = (
        files["src/ui/specs/Widget.md"] ?? ""
      ).replace("MUST", "shall definitely");
    }),
  );
  assert.equal(res.code, 1);
  assert.match(res.output, /RFC 2119/);
});

test("ui-specs: unknown token fails", () => {
  const res = run(
    buildTree((files) => {
      files["src/ui/specs/Widget.md"] = (
        files["src/ui/specs/Widget.md"] ?? ""
      ).replace("  - a", "  - zz");
    }),
  );
  assert.equal(res.code, 1);
  assert.match(res.output, /unknown token "zz"/);
});

test("ui-specs: spec block with no real test fails (parity forward)", () => {
  const res = run(
    buildTree((files) => {
      files["test/widget.test.ts"] =
        'import { test } from "node:test";\ntest("widget: other name", () => {});\n';
    }),
  );
  assert.equal(res.code, 1);
  assert.match(res.output, /spec block has no real test/);
});

test("ui-specs: real test missing from the spec fails (parity backward)", () => {
  const res = run(
    buildTree((files) => {
      files["test/widget.test.ts"] =
        'import { test } from "node:test";\n\ntest("widget: works", () => {});\ntest("widget: extra", () => {});\n';
    }),
  );
  assert.equal(res.code, 1);
  assert.match(res.output, /real test is not in the spec/);
});

test("ui-specs: test block without props+expect fences fails", () => {
  const res = run(
    buildTree((files) => {
      files["src/ui/specs/Widget.test.md"] = (
        files["src/ui/specs/Widget.test.md"] ?? ""
      ).replace("```props", "```input");
    }),
  );
  assert.equal(res.code, 1);
  assert.match(res.output, /lacks props\+expect fences/);
});

test("ui-specs: spec naming a missing implementation fails", () => {
  const res = run(
    buildTree((files) => {
      files["src/ui/widget.ts"] = undefined;
      delete files["src/ui/widget.ts"];
    }),
  );
  assert.equal(res.code, 1);
  assert.match(res.output, /implementation not found/);
});

test("ui-specs: src/ui module without a spec fails (coverage)", () => {
  const res = run(
    buildTree((files) => {
      files["src/ui/orphan.ts"] = "export const o = 1;\n";
    }),
  );
  assert.equal(res.code, 1);
  assert.match(res.output, /has no spec: src\/ui\/orphan.ts/);
});

test("ui-specs: the real repo tree conforms (hard parity on src/ui/specs)", () => {
  // Runs the checker at the repo root — this is the enforcement hook
  // for the actual spec set, inside the normal suite.
  const repoRoot = resolve(dirname(CHECKER), "..");
  const res = run(repoRoot);
  assert.equal(res.code, 0, res.output);
});
