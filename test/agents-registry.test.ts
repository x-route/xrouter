import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { newlyDetectedAgents } from "../src/agents/registry.js";
import type { Agent } from "../src/agents/types.js";

/** A minimal fake agent for pure-list tests (no binary probing used). */
function fake(name: string): Agent {
  return {
    name,
    binary: name,
    description: `${name} (test)`,
    installHints: [],
    buildConfig: () => ({}),
  } as unknown as Agent;
}

test("newlyDetectedAgents: first run (known undefined) reports nothing new", () => {
  assert.deepEqual(newlyDetectedAgents([fake("opencode"), fake("abacus")], undefined), []);
});

test("newlyDetectedAgents: a harness installed later is reported", () => {
  const fresh = newlyDetectedAgents(
    [fake("opencode"), fake("abacus")],
    ["opencode"],
  );
  assert.deepEqual(fresh.map((a) => a.name), ["abacus"]);
});

test("newlyDetectedAgents: steady state reports nothing", () => {
  assert.deepEqual(
    newlyDetectedAgents([fake("opencode")], ["opencode"]),
    [],
  );
});

test("newlyDetectedAgents: uninstalled rows in known are harmless", () => {
  const fresh = newlyDetectedAgents(
    [fake("opencode")],
    ["opencode", "abacus"], // abacus was uninstalled since
  );
  assert.deepEqual(fresh, []);
});

test("newlyDetectedAgents: multiple new harnesses keep PATH order", () => {
  const fresh = newlyDetectedAgents(
    [fake("opencode"), fake("opencode-desktop"), fake("abacus")],
    ["opencode"],
  );
  assert.deepEqual(fresh.map((a) => a.name), ["opencode-desktop", "abacus"]);
});
