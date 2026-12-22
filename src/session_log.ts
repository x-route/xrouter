/**
 * Persistent session logs — one append-only JSONL file per agent session
 * at `~/.config/xrouter/logs/session-<timestamp>-<pid>.log`, so "what did
 * xrouter do?" is answerable after the fact. The ledger owns durable
 * *stats*; this owns the *narrative*: every routed request, failover,
 * miss, token refresh, and stale-catalog warning, in order.
 *
 * Logging is best-effort by construction: any IO failure is swallowed and
 * the session log disables itself — a logging problem must never break
 * routing or the wire path.
 *
 * @module
 */

import fs from "node:fs";
import path from "node:path";

import { getConfigDir } from "./auth.js";

/** Keep the newest N session logs; older ones are pruned at launch. */
const MAX_SESSION_LOGS = 50;

/** A disabled no-op sink for when logging has failed or is unavailable. */
class NullSessionLog {
  readonly file: string | null = null;
  log(): void {
    // Intentionally no-op.
  }
}

/** Append-only JSONL session log. */
class FileSessionLog {
  readonly file: string;

  private failed = false;

  constructor(file: string) {
    this.file = file;
  }

  /** Append one event line. Best-effort: on first failure, disables. */
  log(type: string, data: Record<string, unknown> = {}): void {
    if (this.failed) return;
    try {
      const entry = JSON.stringify({
        ts: new Date().toISOString(),
        type,
        ...data,
      });
      fs.appendFileSync(this.file, entry + "\n");
    } catch {
      // Never let logging break routing; stop trying after the first IO error.
      this.failed = true;
    }
  }
}

export type SessionLog = FileSessionLog | NullSessionLog;

/** The session-logs directory (`~/.config/xrouter/logs/`). */
export function sessionLogsDir(): string {
  return path.join(getConfigDir(), "logs");
}

/**
 * Open a new session log for this process. Creates the directory,
 * prunes old sessions beyond the retention limit, and never throws —
 * an un-loggable environment yields a silent no-op sink.
 */
export function openSessionLog(dir: string = sessionLogsDir()): SessionLog {
  try {
    fs.mkdirSync(dir, { recursive: true });
    pruneOldSessionLogs(dir, MAX_SESSION_LOGS);

    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, `session-${stamp}-${process.pid}.log`);
    // Create the file eagerly so `xrouter logs` can find it even if the
    // session logs nothing.
    fs.writeFileSync(file, "");
    return new FileSessionLog(file);
  } catch {
    return new NullSessionLog();
  }
}

/** Delete the oldest session logs past `keep` newest. Best-effort. */
export function pruneOldSessionLogs(dir: string, keep: number): void {
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("session-") && f.endsWith(".log"))
      .sort();
  } catch {
    return;
  }
  const excess = files.length - keep;
  if (excess <= 0) return;
  for (const file of files.slice(0, excess)) {
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch {
      // Ignore individual prune failures.
    }
  }
}

/** The newest session-log file, or null when none exist. */
export function latestSessionLog(
  dir: string = sessionLogsDir(),
): string | null {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("session-") && f.endsWith(".log"))
      .sort();
    return files.length > 0 ? path.join(dir, files[files.length - 1]) : null;
  } catch {
    return null;
  }
}

/** All session-log files, oldest first. */
export function listSessionLogs(
  dir: string = sessionLogsDir(),
): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("session-") && f.endsWith(".log"))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}
