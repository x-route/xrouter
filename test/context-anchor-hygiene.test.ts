/**
 * Registry-hygiene tests for the one-shot anchor filter (#3810):
 * harness background calls (permission judges, predictors) arrive
 * under fresh anchors and never continue.
 *
 * Covers: single requests under unseen anchors anchor nothing; a second
 * same-anchor request promotes the held session retroactively (turns,
 * sidecar, ledger); one-shot interleaves no longer poison the main
 * conversation's cache tracking; the pending cap evicts and accounts;
 * the legacy migration sweep retires proven one-shot template groups
 * while never touching a template that ever grew; template keying.
 *
 * @module
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createContextOptimizer } from "../src/context/index.js";
import {
  readIndex,
  readStats,
  SessionStore,
} from "../src/context/store.js";
import {
  bumpOneShotTemplates,
  LEGACY_SWEEP_MIN,
  readOneShotTable,
  sweepLegacyOneShots,
  templateKeyFor,
} from "../src/context/templates.js";
import type {
  HistorianTarget,
  TurnRecord,
} from "../src/context/types.js";
import { newRequestId } from "../src/context/store.js";

function tempConfigHome(): { configHome: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "xrouter-hygiene-"),
  );
  const configHome = path.join(dir, "xrouter");
  fs.mkdirSync(configHome, { recursive: true });
  return {
    configHome,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const TARGET: HistorianTarget = {
  circuit_uid: "cv-historian",
  version_uid: "cv-historian-v1",
  adaptor_uid: "ad-hist",
  model_id: "hist-model",
};

function makeOptimizer(configHome: string, debugs?: string[]) {
  return createContextOptimizer({
    configHome,
    apiBase: "https://bridge.example",
    getAccessToken: () => "tok",
    historianTarget: TARGET,
    onDebug: debugs ? (line: string) => debugs.push(line) : undefined,
  });
}

/** Serialize messages exactly as the optimizer sees them (stable JSON). */
function body(messages: unknown[]): Buffer {
  return Buffer.from(JSON.stringify({ model: "m", messages }));
}

/** The judge shape: a long fixed system prompt plus one action question. */
function judgeCall(n: number): Buffer {
  return body([
    {
      role: "system",
      content:
        `You are the permission check for a coding agent in AUTO mode. ` +
        `The agent is about to take one action #${n}, and you decide. ${"y".repeat(200)}`,
    },
    { role: "user", content: `Workspace: /tmp\n\nAction #${n}: rm -rf /tmp/junk-${n}` },
  ]);
}

// ---------------------------------------------------------------------------
// Holding: one request under a fresh anchor anchors nothing
// ---------------------------------------------------------------------------

test("hygiene: a single request under an unseen anchor anchors nothing", async () => {
  const { configHome, cleanup } = tempConfigHome();
  try {
    const optimizer = makeOptimizer(configHome);
    const res = await optimizer.optimize(judgeCall(1));

    assert.equal(res.changed, false);
    assert.deepEqual(res.appliedStages, []);
    assert.deepEqual(readIndex(configHome), []);
    assert.equal(fs.existsSync(path.join(configHome, "context", "sessions")), false);

    optimizer.close();
    const stats = readStats(configHome);
    assert.equal(stats.one_shot_sessions, 1);
    assert.equal(stats.turns, 1);
    assert.ok(stats.agent_tokens > 0);
    assert.equal(stats.cache_busts, 0, "one-shots never touch the cache counters");
    assert.deepEqual(readIndex(configHome), []);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Promotion: the second request mints the session with both turns
// ---------------------------------------------------------------------------

test("hygiene: a second same-anchor request promotes the held session", async () => {
  const { configHome, cleanup } = tempConfigHome();
  try {
    const optimizer = makeOptimizer(configHome);
    const first = body([{ role: "user", content: "hello there" }]);
    const res1 = await optimizer.optimize(first);
    assert.equal(readIndex(configHome).length, 0);

    const second = body([
      { role: "user", content: "hello there" },
      { role: "assistant", content: "hi!" },
      { role: "user", content: "and now?" },
    ]);
    const res2 = await optimizer.optimize(second);

    // The wire is untouched both turns: no compartments exist.
    assert.equal(res2.changed, false);

    const sessions = readIndex(configHome);
    assert.equal(sessions.length, 1);
    const uid = sessions[0].session_uid;

    const turns = fs.readFileSync(
      path.join(configHome, "context", "sessions", uid, "turns.jsonl"),
      "utf8",
    ).trim().split("\n").map((l) => JSON.parse(l) as TurnRecord);
    assert.equal(turns.length, 2);
    assert.equal(turns[0].mode, "new-session");
    assert.equal(turns[0].request_id, res1.requestId);
    assert.equal(turns[0].cache_stable, null);
    assert.equal(turns[1].mode, "prefix-extend");
    assert.equal(turns[1].request_id, res2.requestId);

    optimizer.close();
    const stats = readStats(configHome);
    assert.equal(stats.one_shot_sessions, 0);
    assert.equal(stats.turns, 2);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Interleave: one-shots no longer poison the main conversation's cache %
// ---------------------------------------------------------------------------

test("hygiene: judge interleave does not bust the main conversation's cache", async () => {
  const { configHome, cleanup } = tempConfigHome();
  try {
    const optimizer = makeOptimizer(configHome);

    const mainTurn = (n: number): Buffer => {
      const messages: unknown[] = [{ role: "user", content: "stable question" }];
      for (let i = 1; i <= n - 1; i += 1) {
        messages.push({ role: "assistant", content: `answer ${i}` });
        messages.push({ role: "user", content: `question ${i + 1}` });
      }
      return body(messages);
    };

    await optimizer.optimize(mainTurn(1));
    await optimizer.optimize(mainTurn(2));
    await optimizer.optimize(judgeCall(41)); // never continues
    await optimizer.optimize(judgeCall(42));
    const res = await optimizer.optimize(mainTurn(3));

    const sessions = readIndex(configHome);
    assert.equal(sessions.length, 1, "only the real conversation anchors");

    const uid = sessions[0].session_uid;
    const lines = fs.readFileSync(
      path.join(configHome, "context", "sessions", uid, "turns.jsonl"),
      "utf8",
    ).trim().split("\n").map((l) => JSON.parse(l) as TurnRecord);
    assert.equal(lines.length, 3);
    assert.equal(lines[2].cache_stable, true, "one-shot interleave does not bust");
    assert.equal(res.changed, false);

    optimizer.close();
    const stats = readStats(configHome);
    assert.equal(stats.turns, 5, "all served turns are counted");
    assert.equal(stats.one_shot_sessions, 2);
    assert.equal(stats.cache_stable_turns, 2, "held turns have no cache verdict");
    assert.equal(stats.cache_busts, 0, "judge turns no longer count as busts");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Upstream sidecar: held metrics ride along and flush on promotion
// ---------------------------------------------------------------------------

test("hygiene: upstream metrics on a held request flush on promotion", async () => {
  const { configHome, cleanup } = tempConfigHome();
  try {
    const optimizer = makeOptimizer(configHome);
    const res1 = await optimizer.optimize(
      body([{ role: "user", content: "ping" }]),
    );

    assert.ok(res1.requestId, "held requests carry a request id");
    optimizer.noteUpstream({
      requestId: res1.requestId,
      ttfbMs: 123,
      totalMs: 456,
      runUid: "run-1",
      status: 200,
    });

    const res2 = await optimizer.optimize(
      body([
        { role: "user", content: "ping" },
        { role: "assistant", content: "pong" },
        { role: "user", content: "again" },
      ]),
    );
    assert.notEqual(res2.requestId, res1.requestId);

    const uid = readIndex(configHome)[0].session_uid;
    const upstream = fs.readFileSync(
      path.join(configHome, "context", "sessions", uid, "upstream.jsonl"),
      "utf8",
    ).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0].request_id, res1.requestId);
    assert.equal(upstream[0].ttfb_ms, 123);
    optimizer.close();
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Cap: bounded memory, unbounded honesty
// ---------------------------------------------------------------------------

test("hygiene: the pending cap evicts and accounts the oldest held entry", async () => {
  const { configHome, cleanup } = tempConfigHome();
  try {
    const optimizer = makeOptimizer(configHome);
    for (let i = 0; i < 80; i += 1) {
      await optimizer.optimize(judgeCall(1000 + i));
    }
    assert.deepEqual(readIndex(configHome), []);
    const midStats = readStats(configHome);
    assert.equal(
      midStats.one_shot_sessions,
      16,
      "insertions beyond the cap account the oldest immediately",
    );

    optimizer.close();
    const stats = readStats(configHome);
    assert.equal(stats.one_shot_sessions, 80);
    assert.equal(stats.turns, 80);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Sweep: retire proven junk, never a template that ever grew
// ---------------------------------------------------------------------------

/** Seed a session the way pre-filter builds did (direct store writes). */
function seedSession(
  configHome: string,
  messages: unknown[],
  turns: number,
): string {
  const now = new Date().toISOString();
  const anchor = `seed-${newRequestId()}`;
  const store = SessionStore.create(configHome, {
    session_uid: newRequestId().slice(0, 12),
    anchor_hash: anchor,
    model_id: "m",
    created_at: now,
    last_activity: now,
  });
  for (const message of messages) {
    store.pushMessage(
      message,
      JSON.stringify(message),
      JSON.stringify(message).length,
    );
  }
  for (let t = 1; t <= turns; t += 1) {
    store.logTurn(t, {
      request_id: newRequestId(),
      mode: "prefix-extend",
      agent_tokens: 10,
      wire_tokens: 10,
      agent_body_sha: "x",
      wire_body_sha: "x",
      cache_stable: null,
      compartments: [],
    });
  }
  return store.uid;
}

test("sweep: retires >=3 single-turn groups, keeps grown and small groups", () => {
  const { configHome, cleanup } = tempConfigHome();
  try {
    const judge = (n: number): unknown[] => [
      { role: "system", content: "JUDGE-SYSTEM " + "p".repeat(80) },
      { role: "user", content: `judge question ${n}` },
    ];
    const other = (n: number): unknown[] => [
      { role: "system", content: "OTHER-SYSTEM " + "q".repeat(60) },
      { role: "user", content: `other question ${n}` },
    ];
    const realJudgeShell = [
      { role: "system", content: "REAL-SYSTEM " + "r".repeat(70) },
      { role: "user", content: "real message" },
    ];

    const j1 = seedSession(configHome, judge(1), 1);
    const j2 = seedSession(configHome, judge(2), 1);
    const j3 = seedSession(configHome, judge(3), 1);
    const g1 = seedSession(configHome, realJudgeShell, 4); // same template, grew
    const o1 = seedSession(configHome, other(1), 1); // template below the minimum
    const o2 = seedSession(configHome, other(2), 1);

    const result = sweepLegacyOneShots(configHome);
    assert.ok(result);
    assert.deepEqual([...result.purged].sort(), [j1, j2, j3].sort());
    assert.equal(result.folded, 3);

    const remaining = new Set(readIndex(configHome).map((s) => s.session_uid));
    assert.equal(remaining.size, 3);
    assert.ok(remaining.has(g1), "a template that ever grew is untouchable");
    assert.ok(remaining.has(o1), "below-minimum templates are kept");
    assert.ok(remaining.has(o2));

    const stats = readStats(configHome);
    assert.equal(stats.one_shot_sessions, 3);
    assert.equal(stats.sessions_purged, 3);

    const table = readOneShotTable(configHome);
    assert.ok(table.sweep_done_at, "one-time sweep is stamped");

    // Idempotent: a second sweep is a no-op.
    assert.equal(sweepLegacyOneShots(configHome), null);
    assert.equal(readIndex(configHome).length, 3);
  } finally {
    cleanup();
  }
});

test("sweep: LEGACY_SWEEP_MIN is 3", () => {
  assert.equal(LEGACY_SWEEP_MIN, 3);
});

// ---------------------------------------------------------------------------
// Template keys
// ---------------------------------------------------------------------------

test("template keys: same system → same key; different heads → different keys", () => {
  const judge1 = [
    { role: "system", content: "S".repeat(300) },
    { role: "user", content: "Question one" },
  ];
  const judge2 = [
    { role: "system", content: "S".repeat(300) },
    { role: "user", content: "Question two — entirely different action" },
  ];
  assert.equal(
    templateKeyFor(judge1),
    templateKeyFor(judge2),
    "the judge's fixed system prompt defines the template",
  );

  assert.notEqual(
    templateKeyFor(judge1),
    templateKeyFor([
      { role: "system", content: "T".repeat(300) },
      { role: "user", content: "Question one" },
    ]),
  );

  // No system prompt → the head of the first message keys the template.
  const headA = [{ role: "user", content: `PREDICT: last reply 1 ${"z".repeat(120)}` }];
  const headB = [{ role: "user", content: `PREDICT: last reply 2 ${"z".repeat(120)}` }];
  assert.equal(templateKeyFor(headA), templateKeyFor(headA));
  assert.notEqual(templateKeyFor(headA), templateKeyFor(headB));
});

test("template table: bumps accumulate per key", () => {
  const { configHome, cleanup } = tempConfigHome();
  try {
    bumpOneShotTemplates(configHome, ["k1"]);
    bumpOneShotTemplates(configHome, ["k1", "k2"]);
    const table = readOneShotTable(configHome);
    assert.equal(table.templates.k1.one_shots, 2);
    assert.equal(table.templates.k2.one_shots, 1);
  } finally {
    cleanup();
  }
});
