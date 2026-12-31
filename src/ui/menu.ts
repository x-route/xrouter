/**
 * A numbered one-of-few menu — the Abacus-style picker for short lists
 * where fuzzy search would be ceremony: a title, a dim reassurance
 * note, one compact line per option (index, name, description,
 * right-aligned badge), and a `› Prompt [N]:` question that takes the
 * index — Enter accepts the preselected default.
 *
 * Short lists a person reads at a glance belong here; anything long or
 * name-searchable (the model catalog) belongs in the fuzzy picker
 * (`ui/picker.ts`) instead.
 *
 * @module
 */

import { isYesMode } from "./mode.js";
import { palette } from "./color.js";

/** One selectable option in a numbered menu. */
export interface MenuRow {
  /** The option's name (`opencode`, `abacus`, …). */
  label: string;
  /** Short human line describing it. */
  detail: string;
  /** Right-aligned status column (`recommended`, `✓ running`, …). */
  badge?: string;
}

export interface MenuOptions {
  /** Heading line above the options. */
  title: string;
  /** Dim reassurance line under the title (first-run trust copy). */
  note?: string;
  rows: MenuRow[];
  /** Prompt noun, e.g. `Harness` renders as `› Harness [1]:`. */
  promptLabel: string;
  /** 1-based index accepted by a bare Enter. Defaults to 1. */
  defaultIndex?: number;
}

// ---------------------------------------------------------------------------
// Rendering (pure, testable without a TTY)
// ---------------------------------------------------------------------------

/**
 * Lay the menu out as console lines — no I/O, so tests can assert the
 * shape. Rows render as `  N  name  description  [badge]` with the name
 * and description padded so badges share a right edge; the badge column
 * is omitted entirely when no row carries one.
 */
export function renderMenu(opts: MenuOptions): string[] {
  const C = palette(process.stdout);
  const indent = "    ";
  const idxWidth = String(opts.rows.length).length;
  const labelWidth = Math.max(0, ...opts.rows.map((r) => r.label.length)) + 3;
  const detailWidth = Math.max(0, ...opts.rows.map((r) => r.detail.length));
  const badges = opts.rows.some((r) => r.badge);
  const badgeWidth = Math.max(0, ...opts.rows.map((r) => r.badge?.length ?? 0));

  const lines: string[] = ["", `${C.bold}${opts.title}${C.reset}`];
  if (opts.note) lines.push(`${C.dim}${opts.note}${C.reset}`);

  for (const [i, row] of opts.rows.entries()) {
    const index = String(i + 1).padStart(idxWidth);
    const label = row.label.padEnd(labelWidth);
    // Details pad to a common width so the badge column aligns.
    let line = `${index}  ${C.bold}${label}${C.reset}${C.dim}${row.detail.padEnd(detailWidth)}${C.reset}`;
    if (badges) {
      const badge = (row.badge ?? "").padStart(badgeWidth + 2);
      // A "recommended" badge is the one accent a row can carry — green,
      // not dim, so the default choice is findable at a glance.
      const badgeColor = row.badge ? C.green : C.dim;
      line += `${badgeColor}${badge}${C.reset}`;
    }
    lines.push(`${indent}${line}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// The prompt
// ---------------------------------------------------------------------------

/**
 * Print the menu and ask for a choice by number. A bare Enter (or EOF
 * on a closed stdin) takes `defaultIndex`; `--yes` short-circuits to it
 * without asking. Returns the chosen row, or `null` when there are no
 * rows to choose from. An invalid answer re-prints the question.
 */
export async function promptMenu(
  opts: MenuOptions & { ask?: (question: string) => Promise<string> },
): Promise<MenuRow | null> {
  if (opts.rows.length === 0) return null;
  const defaultIndex = Math.min(
    Math.max(1, opts.defaultIndex ?? 1),
    opts.rows.length,
  );

  const lines = renderMenu(opts);
  console.log(lines.join("\n"));

  if (isYesMode()) return opts.rows[defaultIndex - 1];

  const ask =
    opts.ask ??
    (async (question: string): Promise<string> => {
      const readline = await import("node:readline/promises");
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        if (process.stdin.readableEnded) return "";
        let answer: string | null = null;
        await Promise.race([
          rl
            .question(question)
            .then((a: string) => {
              answer = a;
            })
            .catch(() => {}),
          new Promise<void>((resolve) => rl.once("close", resolve)),
        ]);
        return answer ?? "";
      } finally {
        rl.close();
      }
    });

  for (;;) {
    const answer = (await ask(`\n  › ${opts.promptLabel} [${defaultIndex}]: `)).trim();
    if (answer === "") return opts.rows[defaultIndex - 1];
    const index = Number(answer);
    if (Number.isInteger(index) && index >= 1 && index <= opts.rows.length) {
      return opts.rows[index - 1];
    }
    console.log(`  "${answer}" is not a choice — enter 1-${opts.rows.length}.`);
  }
}
