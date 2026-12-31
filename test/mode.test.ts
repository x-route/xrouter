import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isJsonMode,
  isQuietMode,
  isYesMode,
  resetGlobalFlags,
  setGlobalFlags,
} from "../src/ui/mode.js";

test("mode: all flags default to false", () => {
  try {
    assert.equal(isJsonMode(), false);
    assert.equal(isQuietMode(), false);
    assert.equal(isYesMode(), false);
  } finally {
    resetGlobalFlags();
  }
});

test("mode: setGlobalFlags merges partials, last call wins", () => {
  try {
    setGlobalFlags({ json: true });
    setGlobalFlags({ quiet: true });
    assert.equal(isJsonMode(), true);
    assert.equal(isQuietMode(), true);
    assert.equal(isYesMode(), false);
  } finally {
    resetGlobalFlags();
  }
});

test("mode: resetGlobalFlags restores the all-false defaults", () => {
  try {
    setGlobalFlags({ json: true, quiet: true, yes: true });
    resetGlobalFlags();
    assert.equal(isJsonMode(), false);
    assert.equal(isQuietMode(), false);
    assert.equal(isYesMode(), false);
  } finally {
    resetGlobalFlags();
  }
});
