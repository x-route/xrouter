import { test } from "node:test";
import assert from "node:assert/strict";

import { printBanner, printStepDone } from "../src/ui/banner.js";

/** Capture console.log output. */
function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => { console.log = orig; } };
}

test("banner: printBanner renders bold name + version between blank lines", () => {
  const log = captureLog();
  try {
    // Tests run non-TTY: PLAIN palette, no escapes. printBanner is a
    // single console.log with embedded newlines — compare the whole
    // emitted text.
    printBanner("0.5.3+2026");
    assert.equal(log.lines.join("\n"), "\nxrouter 0.5.3+2026\n");
  } finally {
    log.restore();
  }
});

test("banner: printStepDone renders green check and dim note", () => {
  const log = captureLog();
  try {
    printStepDone("Log in to ModelWorks", "already connected");
    assert.deepEqual(log.lines, ["✓ Log in to ModelWorks (already connected)"]);
    log.restore();
    const bare = captureLog();
    try {
      printStepDone("Pick a model");
      assert.deepEqual(bare.lines, ["✓ Pick a model"]);
    } finally {
      bare.restore();
    }
  } finally {
    log.restore();
  }
});
