/**
 * Tests for session_log.ts — the persistent per-session narrative log:
 * file creation, JSONL appends, retention pruning, and best-effort
 * behavior (a logging failure must never throw).
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  latestSessionLog,
  listSessionLogs,
  openSessionLog,
  pruneOldSessionLogs,
  sessionLogsDir,
} from "../src/session_log.js";
import { withTempConfigHome } from "./helpers.js";

test("openSessionLog: creates a JSONL file and appends events", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const log = openSessionLog();
    assert.ok(log.file, "should have a file");
    assert.ok(fs.existsSync(log.file), "file should exist on disk");
    log.log("launch", { strategy: "optimal" });
    log.log("served", { circuit: "glm-5.3/alice/x", status: 200 });
    const lines = fs
      .readFileSync(log.file, "utf8")
      .trim()
      .split("\n");
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]);
    const second = JSON.parse(lines[1]);
    assert.equal(first.type, "launch");
    assert.equal(first.strategy, "optimal");
    assert.match(first.ts, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(second.type, "served");
    assert.equal(second.status, 200);
  } finally {
    cleanup();
  }
});

test("openSessionLog: best-effort — an unwritable dir yields a silent sink", () => {
  const log = openSessionLog("/nonexistent-root/forbidden/logs");
  assert.equal(log.file, null);
  // Must not throw, and log() is a no-op.
  log.log("anything", { x: 1 });
});

test("latestSessionLog / listSessionLogs: find the newest file", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const dir = sessionLogsDir();
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(latestSessionLog(), null);
    assert.deepEqual(listSessionLogs(), []);
    fs.writeFileSync(path.join(dir, "session-2026-01-01T00-00-00-000Z-1.log"), "");
    fs.writeFileSync(path.join(dir, "session-2026-01-02T00-00-00-000Z-2.log"), "");
    fs.writeFileSync(path.join(dir, "not-a-session.txt"), "");
    const listed = listSessionLogs();
    assert.equal(listed.length, 2);
    assert.match(latestSessionLog() ?? "", /session-2026-01-02/);
  } finally {
    cleanup();
  }
});

test("pruneOldSessionLogs: keeps the newest N", () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "slog-"));
  try {
    for (let i = 0; i < 60; i++) {
      fs.writeFileSync(
        path.join(dir, `session-2026-01-${String(i).padStart(2, "0")}-p.log`),
        "",
      );
    }
    pruneOldSessionLogs(dir, 50);
    const remaining = fs.readdirSync(dir).filter((f) => f.endsWith(".log"));
    assert.equal(remaining.length, 50);
    // The newest 50 survive: 2026-01-10 through 2026-01-59.
    assert.ok(remaining.includes("session-2026-01-59-p.log"));
    assert.ok(!remaining.includes("session-2026-01-00-p.log"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openSessionLog: prunes old sessions at launch", () => {
  const { cleanup } = withTempConfigHome();
  try {
    const dir = sessionLogsDir();
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 55; i++) {
      fs.writeFileSync(
        path.join(dir, `session-old-${String(i).padStart(3, "0")}.log`),
        "",
      );
    }
    openSessionLog();
    const remaining = fs.readdirSync(dir).filter((f) => f.endsWith(".log"));
    assert.equal(remaining.length, 51, "50 kept + the new one");
  } finally {
    cleanup();
  }
});
