/**
 * Tests for ui/color.ts — the palette and its gating. The key-set
 * parity check is the guard for the "missing colors" bug class: a slot
 * added to FULL but not PLAIN (or vice versa) silently breaks piped
 * output.
 *
 * @module
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { palette, shouldColor, type Palette } from "../src/ui/color.js";

/** A fake stream with a controllable isTTY. */
function fakeStream(isTTY: boolean): NodeJS.WriteStream {
  return { isTTY } as unknown as NodeJS.WriteStream;
}

test("palette: every slot is present in both FULL and PLAIN (key parity)", () => {
  const colored = palette(fakeStream(true));
  const plain = palette(fakeStream(false));
  const coloredKeys = Object.keys(colored).sort();
  const plainKeys = Object.keys(plain).sort();
  assert.deepEqual(plainKeys, coloredKeys);
  // The full slot list a theme kit needs — grows only deliberately.
  assert.deepEqual(coloredKeys, [
    "blue",
    "bold",
    "brightBlue",
    "brightCyan",
    "brightGreen",
    "brightMagenta",
    "cyan",
    "dim",
    "gray",
    "green",
    "magenta",
    "red",
    "reset",
    "underline",
    "white",
    "yellow",
  ]);
});

test("palette: colored on a TTY — every slot non-empty", () => {
  const p = palette(fakeStream(true)) as Palette;
  for (const [slot, value] of Object.entries(p)) {
    assert.ok(value.length > 0, `slot ${slot} must carry an escape when colored`);
    assert.match(value, /^\x1b\[/, `slot ${slot} must be an ANSI escape`);
  }
});

test("palette: plain off-TTY — every slot empty (clean pipes)", () => {
  const p = palette(fakeStream(false));
  for (const [slot, value] of Object.entries(p)) {
    assert.equal(value, "", `slot ${slot} must be empty when not colored`);
  }
});

test("gate: NO_COLOR wins over everything (clig precedence)", () => {
  const prevNo = process.env.NO_COLOR;
  const prevForce = process.env.FORCE_COLOR;
  process.env.NO_COLOR = "1";
  process.env.FORCE_COLOR = "1";
  try {
    assert.equal(shouldColor(fakeStream(true)), false);
    assert.equal(shouldColor(fakeStream(false)), false);
  } finally {
    if (prevNo === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNo;
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
  }
});

test("gate: FORCE_COLOR forces color even off-TTY", () => {
  const prevNo = process.env.NO_COLOR;
  const prevForce = process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
  process.env.FORCE_COLOR = "1";
  try {
    assert.equal(shouldColor(fakeStream(false)), true);
    const p = palette(fakeStream(false));
    assert.ok(p.magenta.length > 0, "the new slots force-color too");
    assert.ok(p.brightCyan.length > 0);
  } finally {
    if (prevNo === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNo;
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
  }
});
