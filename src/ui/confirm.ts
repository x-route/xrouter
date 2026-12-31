/**
 * A yes/no terminal prompt.
 *
 * Extracted from bin.ts so other command modules (e.g. wallet.ts) can
 * ask for confirmation without importing bin.ts (which would be a cycle).
 *
 * @module
 */

import { isYesMode } from "./mode.js";
import { palette } from "./color.js";

/**
 * Ask a yes/no question on the terminal. Returns the answer. The global
 * `--yes` flag short-circuits the prompt and assumes yes (no TTY check —
 * piped stdin still answers the prompt by design). EOF on stdin (e.g.
 * `xrouter … < /dev/null` or a closed pipe) answers no rather than
 * hanging on a prompt that can never be answered.
 */
export async function confirm(question: string): Promise<boolean> {
  if (isYesMode()) return true;
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    if (process.stdin.readableEnded) return false;
    let answer: string | null = null;
    await Promise.race([
      rl
        .question(`${question} (y/n): `)
        .then((a: string) => {
          answer = a;
        })
        // If close wins the race the pending question promise is abandoned;
        // swallow the rejection so it doesn't surface as unhandled.
        .catch(() => {}),
      new Promise<void>((resolve) => rl.once("close", resolve)),
    ]);
    const normalized = (answer ?? "").trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

/**
 * Preview → confirm (the tui-kit runner contract): show the caller
 * exactly what will happen, then hand back **the same value** that was
 * previewed. The caller must consume the returned value — by
 * construction, what the user confirmed is what runs; nothing can
 * re-derive a different value between the prompt and the action
 * (plan #1476, PR B).
 *
 * Decline (or EOF, or non-`--yes` piped runs) returns null.
 */
export interface ConfirmAction<T> {
  /** The exact value the caller acts on. Returned unchanged on yes. */
  value: T;
  /** The yes/no question. */
  question: string;
  /** One dim line per previewed fact, printed above the question. */
  preview?: string[];
}

export async function confirmAction<T>(
  action: ConfirmAction<T>,
): Promise<T | null> {
  if (action.preview && action.preview.length > 0) {
    const C = palette(process.stdout);
    for (const line of action.preview) {
      console.log(`${C.dim}${line}${C.reset}`);
    }
  }
  const yes = await confirm(action.question);
  return yes ? action.value : null;
}

