/**
 * Tests for harness-session resume: the id-shape gate for bare
 * `xrouter <session-id>`, the session-table/JSON parsers for both
 * harnesses, ref resolution (exact / unique-prefix / miss / ambiguous),
 * resume argv fragments, and the quit-time block renderer.
 *
 * Pure logic only — the exec glue in withHarnessProbe is exercised by
 * the live E2E (a real harness quit prints a real session id).
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isSessionRefLike,
  parseAbacusSessions,
  parseOpencodeSessions,
  renderResumeBlock,
  resolveSessionRef,
  resumeArgsFor,
  sessionRefPattern,
  type HarnessSession,
} from "../src/agents/resume.js";

// ---------------------------------------------------------------------------
// Id-shape gate
// ---------------------------------------------------------------------------

test("sessionRefPattern: opencode shape accepts ses_ ids only", () => {
  assert.ok(isSessionRefLike("ses_db10d18ebffe2KH2GRCJGX8LZt", "opencode"));
  assert.ok(isSessionRefLike("ses_X", "opencode"));
  assert.ok(!isSessionRefLike("models", "opencode"));
  assert.ok(!isSessionRefLike("db10d18ebffe2", "opencode")); // hex, not ses_
  assert.ok(!isSessionRefLike("ses_", "opencode")); // empty id tail
  assert.ok(!isSessionRefLike("ses_abc-def", "opencode")); // dash not allowed
  assert.ok(isSessionRefLike("ses_abc", "opencode-desktop"));
});

test("sessionRefPattern: abacus shape accepts 8+ hex chars only", () => {
  assert.ok(isSessionRefLike("93c3fdf8", "abacus"));
  assert.ok(
    isSessionRefLike("93c3fdf8-53dc-4ad5-9368-298a79758c31", "abacus"),
  );
  assert.ok(!isSessionRefLike("93c3fd", "abacus")); // 6 hex — too short
  assert.ok(!isSessionRefLike("zzzzzzzz", "abacus")); // not hex
  assert.ok(!isSessionRefLike("session", "abacus"));
  // Case tolerance: abacus ids are lowercase UUIDs, users may type caps.
  assert.ok(isSessionRefLike("93C3FDF8", "abacus"));
});

test("sessionRefPattern: the gate can never swallow a real command name", () => {
  const commands = [
    "models", "model", "auth", "wallet", "metrics", "context", "config",
    "agent", "history", "init", "update", "resume", "stats", "report",
  ];
  for (const harness of ["opencode", "abacus", "opencode-desktop"]) {
    for (const cmd of commands) {
      for (const shape of [cmd, cmd.toUpperCase()]) {
        const pattern = sessionRefPattern(harness);
        assert.ok(pattern !== null && !pattern.test(shape));
      }
    }
  }
});

test("sessionRefPattern: unknown harness has no resume story", () => {
  assert.equal(sessionRefPattern("goose"), null);
  assert.equal(isSessionRefLike("ses_abc", "goose"), false);
  assert.equal(resumeArgsFor("goose", "ses_abc"), null);
});

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

const OPENCODE_TABLE = `Session ID                      Title                                                               Updated
────────────────────────────────────────────────────────────────────────────────────────────────────────
ses_e4f41d45dffeAUS3Ubqw2fxImC  Thought experiment: WEF globalist takeover                          6:43 AM · 11/6/2026
ses_08a8bacb7ffewYbU2AUJ561dVT  Auditing together.ai keys for removal                               12:58 AM · 11/6/2026
ses_db10d18ebffe2KH2GRCJGX8LZt  hi                                                                  9:21 PM · 12/6/2026
`;

test("parseOpencodeSessions: table rows become id/title/epoch", () => {
  const rows = parseOpencodeSessions(OPENCODE_TABLE);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].id, "ses_e4f41d45dffeAUS3Ubqw2fxImC");
  assert.equal(rows[0].title, "Thought experiment: WEF globalist takeover");
  // The CLI prints LOCAL wall-clock: the parser applies the machine's
  // UTC offset, so expected values do too.
  const off = new Date().getTimezoneOffset() * 60_000;
  assert.equal(rows[0].updatedAtMs, Date.UTC(2026, 10, 6, 6, 43) + off);
  // 9:21 PM = 21:21
  assert.equal(rows[2].updatedAtMs, Date.UTC(2026, 11, 6, 21, 21) + off);
  // 12:58 AM = 0:58
  assert.equal(rows[1].updatedAtMs, Date.UTC(2026, 10, 6, 0, 58) + off);
});

const OPENCODE_V2_ROWS = [
  "ses_d3c1eef01ffepCSo1C4Vke9O4u\tXrouter first-run harness menu\t1/1/2027, 1:07:53 AM",
  "ses_dadd0e322ffenFfP0O1OlPWwBz\tLearning about API agents\t1/1/2027, 1:07:51 AM",
  "ses_d41037f8fffeoCjqFyOFBLPccq\tBlog and changelog with markdown files\t12/31/2026, 11:07:45 PM",
].join("\n");

test("parseOpencodeSessions: V2 tab-separated rows parse too", () => {
  const rows = parseOpencodeSessions(OPENCODE_V2_ROWS);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].id, "ses_d3c1eef01ffepCSo1C4Vke9O4u");
  assert.equal(rows[0].title, "Xrouter first-run harness menu");
  const off = new Date().getTimezoneOffset() * 60_000;
  assert.equal(rows[0].updatedAtMs, Date.UTC(2027, 0, 1, 1, 7, 53) + off);
  // 11:07:45 PM = 23:07:45
  assert.equal(rows[2].updatedAtMs, Date.UTC(2026, 11, 31, 23, 7, 45) + off);
});

test("parseOpencodeSessions: mixed-generation payloads parse both", () => {
  const mixed = OPENCODE_TABLE + "\n" + OPENCODE_V2_ROWS;
  const rows = parseOpencodeSessions(mixed);
  assert.equal(rows.length, 6);
});

test("parseOpencodeSessions: headers/dividers/noise yield nothing", () => {
  assert.deepEqual(parseOpencodeSessions("No sessions yet."), []);
  assert.deepEqual(parseOpencodeSessions(""), []);
  assert.deepEqual(parseOpencodeSessions("garbage line\nsome other text\n"), []);
});

const ABACUS_JSON = JSON.stringify({
  workspaces: [
    {
      workspace: "/tmp/demo",
      sessions: [
        {
          id: "93c3fdf8-53dc-4ad5-9368-298a79758c31",
          title: "Reply with only the word: ACK",
          updatedAt: "2026-12-31T14:48:00.242573+00:00",
        },
        { id: "7075babe-0f86-4237-9b38-8e5565bfb3b6", updatedAt: null },
      ],
    },
  ],
});

test("parseAbacusSessions: --json payload becomes rows", () => {
  const rows = parseAbacusSessions(ABACUS_JSON);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, "93c3fdf8-53dc-4ad5-9368-298a79758c31");
  assert.equal(rows[0].title, "Reply with only the word: ACK");
  assert.equal(
    rows[0].updatedAtMs,
    Date.parse("2026-12-31T14:48:00.242573+00:00"),
  );
  // Missing/null updatedAt degrades to null, not a crash.
  assert.equal(rows[1].updatedAtMs, null);
  assert.equal(rows[1].title, undefined);
});

test("parseAbacusSessions: malformed json and empty payloads", () => {
  assert.deepEqual(parseAbacusSessions("{ not json"), []);
  assert.deepEqual(parseAbacusSessions("{}"), []);
  assert.deepEqual(parseAbacusSessions('{"workspaces":[]}'), []);
  assert.deepEqual(
    parseAbacusSessions('{"workspaces":[{"sessions":[{"title":"no id"}]}]}'),
    [],
  );
});

// ---------------------------------------------------------------------------
// Ref resolution
// ---------------------------------------------------------------------------

const SESSIONS: HarnessSession[] = [
  { id: "ses_abc123", title: "first", updatedAtMs: 1 },
  {
    id: "93c3fdf8-53dc-4ad5-9368-298a79758c31",
    title: "abacus one",
    updatedAtMs: 2,
  },
  {
    id: "93c3f999-1111-2222-3333-444455556666",
    title: "abacus two",
    updatedAtMs: 3,
  },
];

test("resolveSessionRef: exact id wins", () => {
  const out = resolveSessionRef("ses_abc123", SESSIONS);
  assert.deepEqual(out, { kind: "hit", id: "ses_abc123", title: "first" });
});

test("resolveSessionRef: unique prefix (abacus semantics) resolves to the full id", () => {
  const out = resolveSessionRef("93c3f999", SESSIONS);
  assert.deepEqual(out, {
    kind: "hit",
    id: "93c3f999-1111-2222-3333-444455556666",
    title: "abacus two",
  });
});

test("resolveSessionRef: no match is a miss, never a guess", () => {
  const out = resolveSessionRef("aaaaaaaa", SESSIONS);
  assert.deepEqual(out, { kind: "miss" });
});

test("resolveSessionRef: ambiguous prefix reports both ids — never resumes on a guess", () => {
  const out = resolveSessionRef("93c3f", SESSIONS);
  assert.equal(out.kind, "ambiguous");
  if (out.kind === "ambiguous") {
    assert.equal(out.ids.length, 2);
  }
});

// ---------------------------------------------------------------------------
// Resume args + quit block
// ---------------------------------------------------------------------------

test("resumeArgsFor: harness-native resume flags", () => {
  assert.deepEqual(resumeArgsFor("opencode", "ses_x"), ["-s", "ses_x"]);
  assert.deepEqual(resumeArgsFor("opencode-desktop", "ses_x"), ["-s", "ses_x"]);
  assert.deepEqual(resumeArgsFor("abacus", "93c3"), ["-r", "93c3"]);
});

test("renderResumeBlock: section style with id, title, and the resume gesture", () => {
  const block = renderResumeBlock("opencode", {
    id: "ses_x",
    title: "hi",
    updatedAtMs: 1,
  });
  assert.ok(block);
  // Own section: opens with a blank line, label column like the
  // optimizer block (22-char continuation indent).
  assert.ok(block.startsWith("\n"));
  assert.match(block, /^  session resume {6}last opencode session ses_x · hi$/m);
  assert.match(block, /^ {22}xrouter ses_x$/m);
});

test("renderResumeBlock: untitled sessions still render", () => {
  const block = renderResumeBlock("abacus", {
    id: "93c3fdf8",
    updatedAtMs: null,
  });
  assert.ok(block);
  assert.match(block, /last abacus session 93c3fdf8/);
  assert.doesNotMatch(block, /·/);
});
