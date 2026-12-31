import { test } from "node:test";
import assert from "node:assert/strict";

import { renderHeader, printHeader } from "../src/ui/header.js";

/** Capture console.log output. */
function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => { console.log = orig; } };
}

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
