import { test } from "node:test";
import assert from "node:assert/strict";

import {
  printTable,
  printFootnote,
  renderTableLines,
  type TableColumn,
} from "../src/ui/table.js";
import { renderHeader, printHeader } from "../src/ui/header.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";

/** Capture console.log output. */
function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => { console.log = orig; } };
}

/** Pin process.stdout.columns (undefined simulates a pipe). */
function withStdoutColumns(width: number | undefined): { restore: () => void } {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  Object.defineProperty(process.stdout, "columns", {
    value: width,
    configurable: true,
  });
  return {
    restore: () => {
      if (descriptor) Object.defineProperty(process.stdout, "columns", descriptor);
    },
  };
}

test("printTable: piped stdout (no columns) keeps natural widths, no truncation", () => {
  const cols = withStdoutColumns(undefined);
  const log = captureLog();
  try {
    printTable([
      { header: "Txn Id", values: ["uwt-aaaaaaaaaaaaaaaaaaaaaaaa", "uwt-bbbbbbbbbbbbbbbbbbbbbbbb"] },
      { header: "Type", truncatable: true, minWidth: 10, values: ["TRANSACTION_CREDIT_DEBIT", "CREDIT"] },
    ]);
    const out = log.lines.join("\n");
    // Long values survive un-truncated even though they exceed 80 columns.
    assert.ok(out.includes("uwt-aaaaaaaaaaaaaaaaaaaaaaaa"));
    assert.ok(out.includes("TRANSACTION_CREDIT_DEBIT"));
    assert.ok(!out.includes("…"));
  } finally {
    log.restore();
    cols.restore();
  }
});

test("printTable: narrow terminal truncates only truncatable columns", () => {
  const cols = withStdoutColumns(30);
  const log = captureLog();
  try {
    printTable([
      { header: "Txn Id", values: ["uwt-aaaaaaaaaaaaaaaaaaaaaaaa"] },
      { header: "Type", truncatable: true, minWidth: 10, values: ["TRANSACTION_CREDIT_DEBIT"] },
    ]);
    const out = log.lines.join("\n");
    // The never-truncatable uid survives intact; the type column is cut.
    assert.ok(out.includes("uwt-aaaaaaaaaaaaaaaaaaaaaaaa"));
    assert.ok(!out.includes("TRANSACTION_CREDIT_DEBIT"));
    assert.ok(out.includes("…"));
  } finally {
    log.restore();
    cols.restore();
  }
});

test("printTable: renders header, separator, and padded rows", () => {
  const cols = withStdoutColumns(undefined);
  const log = captureLog();
  try {
    printTable([
      { header: "Date", values: ["2026-12-14", "2026-12-13"] },
      { header: "Credits", values: ["+20", "-0.05"] },
    ]);
    const lines = log.lines;
    assert.equal(lines.length, 4); // header, separator, two rows
    assert.equal(lines[0], "Date        Credits");
    assert.equal(lines[1], "──────────  ───────");
    assert.equal(lines[2], "2026-12-14  +20");
    assert.equal(lines[3], "2026-12-13  -0.05");
  } finally {
    log.restore();
    cols.restore();
  }
});

test("printFootnote: blank line above, multiple lines stay one block", () => {
  const log = captureLog();
  try {
    printFootnote("Config file: /home/u/.config/xrouter/config.json", "Second pointer line");
    // One leading blank line, then the lines together — no gap between them.
    assert.equal(log.lines[0], "");
    assert.equal(log.lines[1], "Config file: /home/u/.config/xrouter/config.json");
    assert.equal(log.lines[2], "Second pointer line");
    assert.equal(log.lines.length, 3);
  } finally {
    log.restore();
  }
});

test("printFootnote: --quiet suppresses the footnote entirely", () => {
  const log = captureLog();
  setGlobalFlags({ quiet: true });
  try {
    printFootnote("Config file: /home/u/.config/xrouter/config.json");
    assert.equal(log.lines.length, 0);
  } finally {
    log.restore();
    resetGlobalFlags();
  }
});

test("printFootnote: no lines prints nothing (not even the blank line)", () => {
  const log = captureLog();
  try {
    printFootnote();
    assert.equal(log.lines.length, 0);
  } finally {
    log.restore();
  }
});

// ---------------------------------------------------------------------------
// renderTableLines — the headless core
// ---------------------------------------------------------------------------

test("renderTableLines: pure string lines, same layout as printTable", () => {
  const cols = withStdoutColumns(undefined);
  try {
    const columns: TableColumn[] = [
      { header: "Date", values: ["2026-12-14", "2026-12-13"] },
      { header: "Credits", values: ["+20", "-0.05"] },
    ];
    const lines = renderTableLines(columns);
    assert.deepEqual(lines, [
      "Date        Credits",
      "──────────  ───────",
      "2026-12-14  +20",
      "2026-12-13  -0.05",
    ]);
  } finally {
    cols.restore();
  }
});

test("renderTableLines: right-aligned columns pad on the left", () => {
  const columns: TableColumn[] = [
    { header: "Model", values: ["a", "longer-name"] },
    { header: "Runs", align: "right", values: ["52", "7"] },
  ];
  const lines = renderTableLines(columns);
  assert.equal(lines[0], "Model        Runs");
  assert.equal(lines[2], "a              52");
  assert.equal(lines[3], "longer-name     7");
});

test("renderTableLines: a totals row lands under a second separator", () => {
  const columns: TableColumn[] = [
    { header: "Circuit", values: ["x"] },
    { header: "Runs", align: "right", values: ["3"] },
  ];
  const lines = renderTableLines(columns, {
    totalsValues: ["totals", "3"],
  });
  assert.equal(lines.length, 5); // header, sep, row, sep, totals
  assert.equal(lines[3], "───────  ────");
  // "totals" (6) left-pads in the 7-wide Circuit column; "3" right-pads
  // in the 4-wide Runs column — counting the 2-column gap: 6 spaces.
  assert.equal(lines[4], "totals      3");
  // null totals cells stay empty but keep alignment; trailing spaces are
  // trimmed, leading ones (from the empty cell's padding) are kept.
  const withNull = renderTableLines(columns, { totalsValues: [null, "9"] });
  assert.ok(withNull[4].endsWith("9"));
  assert.ok(!/\s$/.test(withNull[4]), "no trailing whitespace");
});

test("renderTableLines: ANSI values pad by visible width, alignment holds", () => {
  const dim = "\x1b[2m";
  const reset = "\x1b[0m";
  const columns: TableColumn[] = [
    { header: "Uid", values: [`${dim}c-abc${reset}`, "c-definitely-longer"] },
    { header: "Runs", align: "right", values: ["1", "2"] },
  ];
  const lines = renderTableLines(columns);
  // The colored 5-char uid pads to the 18-char column like a plain value.
  assert.ok(lines[2].startsWith(`${dim}c-abc${reset}          `));
});

test("header: bold title, dim subtitle, plain when piped", () => {
  // Tests run with non-TTY stdout: the palette is empty, so headers
  // render plain (and the TTY styling is exercised implicitly).
  assert.equal(renderHeader("Context sessions"), "[xrouter] Context sessions");
  assert.equal(
    renderHeader("Wallet", "balance and earnings in credits"),
    "[xrouter] Wallet — balance and earnings in credits",
  );
});

test("header: printHeader writes one line", () => {
  const log = captureLog();
  try {
    printHeader("Auth status");
    assert.deepEqual(log.lines, ["[xrouter] Auth status"]);
  } finally {
    log.restore();
  }
});
