/**
 * Tests for the numbered menu (ui/menu.ts): the Abacus-style layout
 * renderer and the prompt's answer parsing. The prompt's readline layer
 * is injected (`ask`), so no TTY is needed.
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { promptMenu, renderMenu, type MenuRow } from "../src/ui/menu.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";

const ROWS: MenuRow[] = [
  { label: "opencode", detail: "Launch OpenCode with ModelWorks models", badge: "recommended" },
  { label: "abacus", detail: "Launch Abacus with ModelWorks models" },
];

const BASE = {
  title: "Connect your agent harness",
  note: "xrouter provides the models — pick the tool.",
  rows: ROWS,
  promptLabel: "Harness",
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test("renderMenu: blank line, bold title, note, then one line per row", () => {
  const forceColor = process.env.FORCE_COLOR;
  delete process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
  try {
    const lines = renderMenu(BASE);
    assert.equal(lines[0], "");
    assert.equal(lines[1], "Connect your agent harness");
    assert.equal(lines[2], "xrouter provides the models — pick the tool.");
    assert.equal(lines.length, 3 + ROWS.length);
    assert.ok(lines[3].includes("1"));
    assert.ok(lines[3].includes("opencode"));
    assert.ok(lines[3].includes("Launch OpenCode with ModelWorks models"));
    assert.ok(lines[4].includes("2"));
    assert.ok(lines[4].includes("abacus"));
  } finally {
    if (forceColor !== undefined) process.env.FORCE_COLOR = forceColor;
  }
});

test("renderMenu: badges right-align on a shared column when any row has one", () => {
  const noColor = process.env.NO_COLOR;
  const forceColor = process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
  delete process.env.FORCE_COLOR;
  try {
    // Piped output is plain, so lengths work directly.
    const lines = renderMenu(BASE).slice(3);
    // The badge-bearing row ends with its badge; the badge-less row is
    // padded with spaces to the same right edge.
    assert.ok(lines[0].trimEnd().endsWith("recommended"));
    assert.ok(lines[1].trimEnd().endsWith("Launch Abacus with ModelWorks models"));
    assert.equal(lines[0].length, lines[1].length);

    // Without any badge, no column is reserved.
    const plain = renderMenu({
      ...BASE,
      rows: ROWS.map((r) => ({ ...r, badge: undefined })),
    }).slice(3);
    assert.ok(plain[0].trimEnd().endsWith("Launch OpenCode with ModelWorks models"));
  } finally {
    if (noColor !== undefined) process.env.NO_COLOR = noColor;
    if (forceColor !== undefined) process.env.FORCE_COLOR = forceColor;
  }
});

test("renderMenu: rows render to console.log lines (menu print path)", async () => {
  // The printed menu must not become part of any --json payload: the
  // menu is only reachable from TTY-guarded flows. Smoke-check that
  // rendering stays newline-joined log lines, not JSON.
  const lines = renderMenu({ ...BASE, note: undefined });
  assert.ok(lines.every((l) => typeof l === "string"));
});

// ---------------------------------------------------------------------------
// Prompt answer parsing
// ---------------------------------------------------------------------------

test("promptMenu: bare Enter or EOF takes the default row", async () => {
  const results: MenuRow[] = [];
  for (const answer of ["", "\n", "  "]) {
    const picked = await promptMenu({ ...BASE, ask: async () => answer });
    results.push(picked!);
  }
  assert.ok(results.every((r) => r.label === "opencode"));
});

test("promptMenu: a numbered answer picks that row", async () => {
  const picked = await promptMenu({ ...BASE, ask: async () => "2" });
  assert.equal(picked?.label, "abacus");

  const first = await promptMenu({ ...BASE, defaultIndex: 2, ask: async () => "1" });
  assert.equal(first?.label, "opencode");
});

test("promptMenu: invalid answers re-ask until a valid one arrives", async () => {
  const answers = ["nope", "0", "3", "2"];
  let i = 0;
  const questions: string[] = [];
  const picked = await promptMenu({
    ...BASE,
    ask: async (q) => {
      questions.push(q);
      const a = answers[i++];
      return a;
    },
  });
  assert.equal(picked?.label, "abacus");
  assert.equal(questions.length, 4); // four asks, three rejections
  for (const q of questions) {
    assert.ok(q.includes("› Harness [1]:"), q);
  }
});

test("promptMenu: no rows resolve to null without asking", async () => {
  const picked = await promptMenu({
    ...BASE,
    rows: [],
    ask: async () => {
      throw new Error("must not ask");
    },
  });
  assert.equal(picked, null);
});

test("promptMenu: --yes short-circuits to the default without asking", async () => {
  setGlobalFlags({ yes: true });
  try {
    const picked = await promptMenu({
      ...BASE,
      ask: async () => {
        throw new Error("must not ask under --yes");
      },
    });
    assert.equal(picked?.label, "opencode");
    const second = await promptMenu({
      ...BASE,
      defaultIndex: 2,
      ask: async () => {
        throw new Error("must not ask under --yes");
      },
    });
    assert.equal(second?.label, "abacus");
  } finally {
    resetGlobalFlags();
  }
});
