/**
 * Harness-native session resume: surface the conversation id the harness
 * itself keeps (NOT our shadow context session — that re-attaches by
 * anchor on its own), at quit, and resolve a bare `xrouter <id>` launch
 * into the harness's own resume flag.
 *
 * Pure logic only — the probes that exec the harness CLIs live in the
 * plugins (opencode.ts / abacus.ts), everything here is testable against
 * fixture payloads.
 *
 * Wire shapes (verified against the installed CLIs, 2026-01-01):
 * - opencode: `opencode session list` (table: `ses_…  Title  H:MM · M/D/YYYY`),
 *   resume via `-s <id>`; `-c` continues the last session.
 * - abacus: `abacus sessions --json` (workspaces[].sessions[], UUID ids),
 *   resume via `-r <id>` (unique prefix accepted); `-c` continues.
 */

import { palette } from "../ui/color.js";

// Render targets stderr (like the exit summary), so the palette is
// resolved against it once at module scope.
const C = palette(process.stderr);

/** One harness-native conversation as our probes see it. */
export interface HarnessSession {
  id: string;
  /** Session title as the harness stores it (abacus: first message). */
  title?: string;
  /** Best-effort ms-since-epoch of the session's last update; null when the
   *  harness didn't tell us. Quit-time attribution filters on this. */
  updatedAtMs: number | null;
}

/** The id-shapes a bare `xrouter <ref>` will consider, per harness. */
const SESSION_REF_PATTERNS: Record<string, RegExp> = {
  // opencode session ids: ses_<opaque alnum>
  opencode: /^ses_[A-Za-z0-9]+$/,
  "opencode-desktop": /^ses_[A-Za-z0-9]+$/,
  // abacus session ids are UUIDs; its own `--resume` accepts unique
  // prefixes — we demand 8+ so an alphabetic command typo can never
  // masquerade as a session id. The full canonical UUID (what the
  // quit block prints) passes too.
  abacus:
    /^(?:[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
};

/** Which id-shape applies to a harness; null when it has no resume story. */
export function sessionRefPattern(harness: string): RegExp | null {
  return SESSION_REF_PATTERNS[harness] ?? null;
}

/** Pure shape gate — no probing, just "could this be a session id". */
export function isSessionRefLike(
  input: string,
  harness: string,
): boolean {
  const pattern = sessionRefPattern(harness);
  return pattern !== null && pattern.test(input);
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

// V1 (`opencode`): `ses_…  Title  H:MM · M/D/YYYY` — two-space columns.
const OPENCODE_ROW_V1 =
  /^(ses_[A-Za-z0-9]+)\s+(.+?)\s+(\d{1,2}):(\d{2})\s+(AM|PM)\s+·\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/;
// V2 (`opencode2`): `ses_…\tTitle\tM/D/YYYY, H:MM:SS AM` — tab-separated
// with a comma date and seconds (verified against a live V2 list,
// 2027-01-01).
const OPENCODE_ROW_V2 =
  /^(ses_[A-Za-z0-9]+)\t+(.+?)\t+(\d{1,2})\/(\d{1,2})\/(\d{4}),\s*(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)\s*$/;

/**
 * Parse `opencode session list` output. Rows look like:
 *   ses_db10d18ebffe2KH2GRCJGX8LZt  hi                       9:21 PM · 12/6/2026
 * Headers/dividers don't match and are ignored. A payload with zero
 * recognized rows is "no sessions" (valid); malformed input nulls come
 * from the probe layer, not the parser.
 */
export function parseOpencodeSessions(raw: string): HarnessSession[] {
  const out: HarnessSession[] = [];
  // opencode prints LOCAL wall-clock rows: shift by the machine's UTC
  // offset so parsed epochs compare against real epoch stamps (our
  // session start). Without this, every fresh session reads hours stale
  // on a UTC-offset machine and quit-time attribution drops them all.
  // getTimezoneOffset returns UTC−local in minutes (UTC-8 → 480), so
  // local wall-clock → true epoch is Date.UTC(parts) + offset.
  const off = new Date().getTimezoneOffset() * 60_000;
  const epoch = (year: string, month: string, day: string, hours: number, min: string, sec = "0") =>
    Date.UTC(Number(year), Number(month) - 1, Number(day), hours, Number(min), Number(sec)) + off;
  const to24 = (h: string, ampm: string) => (Number(h) % 12) + (ampm === "PM" ? 12 : 0);
  for (const line of raw.split("\n")) {
    const v1 = OPENCODE_ROW_V1.exec(line);
    if (v1) {
      const [, id, title, h, min, ampm, month, day, year] = v1;
      out.push({
        id,
        title: title.trim(),
        updatedAtMs: epoch(year, month, day, to24(h, ampm), min),
      });
      continue;
    }
    const v2 = OPENCODE_ROW_V2.exec(line);
    if (v2) {
      const [, id, title, month, day, year, h, min, sec, ampm] = v2;
      out.push({
        id,
        title: title.trim(),
        updatedAtMs: epoch(year, month, day, to24(h, ampm), min, sec),
      });
    }
  }
  return out;
}

/** Parse `abacus sessions --json` — every workspace's sessions, flattened
 *  (the caller passes cwd so abacus already scopes to this workspace). */
export function parseAbacusSessions(raw: string): HarnessSession[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const workspaces =
    (parsed as { workspaces?: unknown[] })?.workspaces ?? [];
  const out: HarnessSession[] = [];
  for (const ws of workspaces) {
    const sessions = (ws as { sessions?: unknown[] })?.sessions ?? [];
    for (const s of sessions) {
      const row = s as { id?: unknown; title?: unknown; updatedAt?: unknown };
      if (typeof row.id !== "string" || row.id.length === 0) continue;
      const ts = typeof row.updatedAt === "string" ? Date.parse(row.updatedAt) : NaN;
      out.push({
        id: row.id,
        title: typeof row.title === "string" ? row.title : undefined,
        updatedAtMs: Number.isFinite(ts) ? ts : null,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reference resolution
// ---------------------------------------------------------------------------

/** Result of matching a user-typed ref against the harness's sessions. */
export type RefResolution =
  | { kind: "hit"; id: string; title?: string }
  | { kind: "miss" }
  | { kind: "ambiguous"; ids: string[] };

/**
 * Exact id first, then unique prefix (abacus's own resume semantics).
 * Never guesses on ambiguity — the caller relaunches fresh instead.
 */
export function resolveSessionRef(
  ref: string,
  sessions: HarnessSession[],
): RefResolution {
  const exact = sessions.find((s) => s.id === ref);
  if (exact) return { kind: "hit", id: exact.id, title: exact.title };
  const lower = ref.toLowerCase();
  const prefixed = sessions.filter((s) =>
    s.id.toLowerCase().startsWith(lower),
  );
  if (prefixed.length === 1) {
    return { kind: "hit", id: prefixed[0].id, title: prefixed[0].title };
  }
  if (prefixed.length > 1) return { kind: "ambiguous", ids: prefixed.map((s) => s.id) };
  return { kind: "miss" };
}

/** Resume argv fragment per harness. Null when it has no resume story. */
export function resumeArgsFor(harness: string, id: string): string[] | null {
  switch (harness) {
    case "opencode":
    case "opencode-desktop":
      return ["-s", id];
    case "abacus":
      return ["-r", id];
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The quit-time block. Null when there is nothing to show. */
export function renderResumeBlock(
  harness: string,
  session: HarnessSession,
): string | null {
  const id = session.id;
  const title = session.title ? ` · ${session.title}` : "";
  // Exit-summary section style (session_summary.ts): two-space label
  // column at the same 22-char continuation indent the optimizer block
  // uses, blank line before so it reads as its own section.
  const label = `  ${C.green}session resume${C.reset}      `;
  const wrap = "                      ";
  return [
    "",
    `${label}${C.dim}last ${harness} session${C.reset} ${id}${C.dim}${title}${C.reset}`,
    `${wrap}${C.green}xrouter ${id}${C.reset}`,
  ].join("\n");
}


// ---------------------------------------------------------------------------
// Probe harness (exec glue)
// ---------------------------------------------------------------------------

/**
 * Run one harness CLI listing, captured and bounded. Any failure —
 * non-zero exit, missing binary, runtime timeout, parse throw — means
 * "can't tell" (null), never a crash: probes feed cosmetic features.
 */
export async function withHarnessProbe(
  command: string,
  args: string[],
  parse: (raw: string) => HarnessSession[],
): Promise<HarnessSession[] | null> {
  const { execFile } = await import("node:child_process");
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      execFile(
        command,
        args,
        { timeout: 1500, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err) reject(err);
          else resolve(String(stdout));
        },
      );
    });
    return parse(raw);
  } catch {
    return null;
  }
}
