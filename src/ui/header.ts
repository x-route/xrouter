/**
 * The `[xrouter] Title — subtitle` header — the one opening style shared
 * by every command's output (modeled on the tui-kit family's ui.Header
 * contract, ported to xrouter in plan #1476).
 *
 * Bold title, dim subtitle, plain when piped (palette-gated). Pairs
 * with the footnote style at the bottom of a command's output
 * (`printFootnote`).
 *
 * @module
 */

import { palette } from "./color.js";

/** Render the header line (headless — no printing). */
export function renderHeader(title: string, subtitle?: string): string {
  const C = palette(process.stdout);
  const head = `${C.bold}[xrouter] ${title}${C.reset}`;
  if (!subtitle) return head;
  return `${head} ${C.dim}— ${subtitle}${C.reset}`;
}

/** Print the header line to stdout. */
export function printHeader(title: string, subtitle?: string): void {
  console.log(renderHeader(title, subtitle));
}
