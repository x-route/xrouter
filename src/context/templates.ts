/**
 * One-shot call template tracking (registry hygiene, #3810).
 *
 * Harnesses fire recurring single-request background calls — abacus's
 * AUTO-mode permission judge, its user-reply predictor — each with a
 * fresh anchor and no continuation. The optimizer now holds such
 * requests in memory instead of anchoring them (see `index.ts`), and
 * this module keeps the durable bookkeeping: per-template one-shot
 * counts for the `context stats` surface, and the one-time migration
 * sweep that retires the junk sessions already minted by older builds.
 *
 * Template identity is behavioral, not semantic: the sha256 of the
 * first system message (or the head of the first message when there is
 * no system prompt). A template whose calls ever continue simply never
 * reaches the ledger — correct by construction, no self-healing
 * needed, because nothing is ever suppressed on the wire.
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { contextRoot, purgeSession, readIndex, sessionDir } from "./store.js";
import { bumpStats, readJsonl } from "./store.js";
import type { OneShotTable, StoredMessage } from "./types.js";

/** How much of a non-system first message keys the template. */
const HEAD_CHARS = 256;

/** Minimum same-template one-shots before the migration sweep retires them. */
export const LEGACY_SWEEP_MIN = 3;

function stringifyContent(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * The template key for an incoming transcript: the sha256 of the first
 * system message's content when one leads the list (the judge/predictor
 * pattern — long, fixed, distinctive), else the sha256 of the head of
 * the first message.
 */
export function templateKeyFor(messages: readonly unknown[]): string {
  const first = messages[0] as { role?: unknown; content?: unknown } | undefined;
  const role = typeof first?.role === "string" ? first.role : "";
  const content = stringifyContent(first?.content);
  const basis =
    role === "system"
      ? `system:${content}`
      : `${role || "unknown"}:${content.slice(0, HEAD_CHARS)}`;
  return createHash("sha256").update(basis).digest("hex");
}

/** `context/one-shot-templates.json` path. */
export function oneShotTablePath(configHome: string): string {
  return path.join(contextRoot(configHome), "one-shot-templates.json");
}

/** Read the learned table. Missing file = empty table, no sweep yet. */
export function readOneShotTable(configHome: string): OneShotTable {
  try {
    const raw = fs.readFileSync(oneShotTablePath(configHome), "utf8");
    const parsed = JSON.parse(raw) as Partial<OneShotTable>;
    return {
      templates: parsed.templates ?? {},
      sweep_done_at: parsed.sweep_done_at ?? null,
    };
  } catch {
    return { templates: {}, sweep_done_at: null };
  }
}

/** Write the table atomically (small file; plain write is fine here). */
export function writeOneShotTable(configHome: string, table: OneShotTable): void {
  fs.mkdirSync(contextRoot(configHome), { recursive: true });
  fs.writeFileSync(oneShotTablePath(configHome), `${JSON.stringify(table, null, 2)}\n`);
}

/**
 * Record that these templates each produced one more one-shot
 * transcript (held in memory, never anchored). Callers pass one key per
 * abandoned pending request.
 */
export function bumpOneShotTemplates(configHome: string, keys: readonly string[]): void {
  if (keys.length === 0) return;
  const table = readOneShotTable(configHome);
  const now = new Date().toISOString();
  for (const key of keys) {
    const existing = table.templates[key];
    table.templates[key] = {
      template_key: key,
      one_shots: (existing?.one_shots ?? 0) + 1,
      first_seen: existing?.first_seen ?? now,
      last_seen: now,
    };
  }
  writeOneShotTable(configHome, table);
}

/** Count a session's logged turns (0 when unreadable — treated as grown). */
function sessionTurnCount(configHome: string, uid: string): number {
  try {
    const turns = readJsonl<unknown>(
      path.join(sessionDir(configHome, uid), "turns.jsonl"),
    );
    return turns.length;
  } catch {
    return 0;
  }
}

/** The template key for a session on disk (first stored message). */
function sessionTemplateKey(configHome: string, uid: string): string | null {
  try {
    const messages = readJsonl<StoredMessage>(
      path.join(sessionDir(configHome, uid), "messages.jsonl"),
    );
    if (messages.length === 0) return null;
    return templateKeyFor(messages.map((m) => m.content));
  } catch {
    return null;
  }
}

/**
 * The one-time migration sweep (at optimizer startup, until stamped):
 * retire session groups that are proven one-shot junk — ≥
 * {@link LEGACY_SWEEP_MIN} sessions sharing a template key, every one
 * of them single-turn, and *no* session of that template ever grew.
 * Their sessions are purged; their counts fold into the template table
 * and the `one_shot_sessions` ledger so `context stats` keeps telling
 * the truth about what happened. Any template with a grown session is
 * untouchable here, so a false retire is impossible.
 */
export function sweepLegacyOneShots(
  configHome: string,
): { purged: string[]; folded: number } | null {
  const table = readOneShotTable(configHome);
  if (table.sweep_done_at) return null;

  const sessions = readIndex(configHome);
  const groups = new Map<
    string,
    { oneTurn: string[]; grew: boolean }
  >();
  for (const record of sessions) {
    const key = sessionTemplateKey(configHome, record.session_uid);
    if (!key) continue;
    const entry = groups.get(key) ?? { oneTurn: [], grew: false };
    if (sessionTurnCount(configHome, record.session_uid) > 1) {
      entry.grew = true;
    } else {
      entry.oneTurn.push(record.session_uid);
    }
    groups.set(key, entry);
  }

  let folded = 0;
  const purged: string[] = [];
  for (const [key, entry] of groups) {
    if (entry.grew || entry.oneTurn.length < LEGACY_SWEEP_MIN) continue;
    for (const uid of entry.oneTurn) {
      const result = purgeSession(configHome, uid);
      if (result.removed.length > 0) {
        purged.push(uid);
        folded += 1;
      }
    }
    const now = new Date().toISOString();
    const existing = table.templates[key];
    table.templates[key] = {
      template_key: key,
      one_shots: (existing?.one_shots ?? 0) + entry.oneTurn.length,
      first_seen: existing?.first_seen ?? now,
      last_seen: now,
    };
  }

  table.sweep_done_at = new Date().toISOString();
  writeOneShotTable(configHome, table);
  if (folded > 0) {
    bumpStats(configHome, { one_shot_sessions: folded });
  }
  return { purged, folded };
}
