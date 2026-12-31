/**
 * Table printing helpers — dynamic column widths based on terminal width.
 *
 * Extracted from bin.ts so other command modules (e.g. wallet.ts) can
 * render tables without importing bin.ts (which would be a cycle).
 *
 * @module
 */

import { palette } from "./color.js";
import { isQuietMode } from "./mode.js";

/**
 * Dim trailing hint under a command's output — the footnote style guide:
 *
 * - one blank line above, never running into the table/rows
 * - always dim — it's metadata, not data
 * - suppressed by `--quiet` (scripts and `--json` consumers don't see it)
 *
 * Multiple lines stay together as one footnote block (single blank line
 * above). Keep footnotes short pointer lines (`Config file: <path>`);
 * prose belongs in `--help`.
 */
export function printFootnote(...lines: string[]): void {
  if (isQuietMode() || lines.length === 0) return;
  const C = palette(process.stdout);
  console.log("");
  for (const line of lines) console.log(`${C.dim}${line}${C.reset}`);
}

/** Strip ANSI escape codes to measure the visible text length. */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export interface TableColumn {
  header: string;
  values: string[];
  truncatable?: boolean;
  minWidth?: number;
  /** Right-align the column (numerics). Default is left. */
  align?: "left" | "right";
}

/** Options for the headless table renderer. */
export interface RenderTableOptions {
  /**
   * Terminal width for truncation. Piped streams have no `columns`, so
   * the default of `Infinity` keeps natural widths — machines and
   * `less` get the full data.
   */
  termWidth?: number;
  /**
   * Values for a summary row appended after a second separator (the
   * `totals` row): one per column, null to leave a cell empty. Padded
   * with the same widths and alignment as the data rows.
   */
  totalsValues?: (string | null)[];
}

/**
 * Render a table into plain lines (the headless core every surface
 * shares — stdout prints, stderr summaries, tests). No printing, no
 * stream access; colors come from the caller when a surface wants them.
 */
export function renderTableLines(
  columns: TableColumn[],
  opts: RenderTableOptions = {},
): string[] {
  const termWidth = opts.termWidth ?? Number.POSITIVE_INFINITY;
  const gap = 2;
  const numCols = columns.length;
  const totalGap = (numCols - 1) * gap;

  const naturalWidths = columns.map((col, i) => {
    const valMax =
      col.values.length > 0
        ? Math.max(...col.values.map((v) => stripAnsi(v).length))
        : 0;
    // Totals cells widen their columns rather than being truncated —
    // "0.207 cr billed (wallet)" must not lose its tail to a dial
    // column that only ever held "—".
    const totalsCell = opts.totalsValues?.[i];
    const totalsMax =
      totalsCell != null ? stripAnsi(totalsCell).length : 0;
    return Math.max(col.header.length, valMax, totalsMax);
  });

  const totalNatural = naturalWidths.reduce((a, b) => a + b, 0) + totalGap;
  const widths = [...naturalWidths];

  if (totalNatural > termWidth) {
    let deficit = totalNatural - termWidth;
    const truncatableIndices = columns
      .map((c, i) => (c.truncatable ? i : -1))
      .filter((i) => i >= 0)
      .reverse();

    for (const idx of truncatableIndices) {
      if (deficit <= 0) break;
      const minW = columns[idx].minWidth ?? 10;
      const available = widths[idx] - minW;
      if (available > 0) {
        const shrink = Math.min(available, deficit);
        widths[idx] -= shrink;
        deficit -= shrink;
      }
    }
  }

  const truncate = (s: string, maxLen: number): string => {
    const plain = stripAnsi(s);
    if (plain.length <= maxLen) return s;
    const cut = maxLen - 1;
    return plain.slice(0, cut) + "…";
  };

  // Trailing whitespace helps nobody: piped output stays clean and diffable.
  const trimTrail = (s: string): string => s.replace(/\s+$/, "");

  // ANSI-aware: pad by the *visible* length, so colored values (uid
  // dimmed, states flagged) keep column alignment — String.padEnd would
  // count escape bytes and under-pad.
  const padCell = (value: string, i: number): string => {
    const w = widths[i];
    const plain = stripAnsi(value);
    if (plain.length > w) {
      return truncate(value, w);
    }
    const pad = " ".repeat(w - plain.length);
    return columns[i].align === "right" ? pad + value : value + pad;
  };

  const rows: string[][] = [
    columns.map((col, i) => padCell(col.header, i)),
    ...columns[0].values.map((_, row) =>
      columns.map((col, i) => padCell(col.values[row] ?? "", i)),
    ),
  ];
  if (opts.totalsValues) {
    rows.push(columns.map((col, i) => padCell(opts.totalsValues![i] ?? "", i)));
  }

  const separator = trimTrail(widths.map((w) => "─".repeat(w)).join("  "));

  const lines: string[] = [trimTrail(rows[0].join("  "))];
  lines.push(separator);
  const dataRows = rows.length - (opts.totalsValues ? 2 : 1);
  for (let row = 1; row < rows.length; row += 1) {
    if (opts.totalsValues && row === dataRows + 1) {
      // The totals row sits under a second, full separator.
      lines.push(separator);
    }
    lines.push(trimTrail(rows[row].join("  ")));
  }
  return lines;
}

/** Print a formatted table with dynamic column widths that fit the terminal. */
export function printTable(columns: TableColumn[]): void {
  for (const line of renderTableLines(columns, {
    termWidth: process.stdout.columns,
  })) {
    console.log(line);
  }
}
