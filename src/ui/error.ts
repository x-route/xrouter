/**
 * Error notice — the shared CLI error surface.
 *
 * A rendered notice is plain printable text (never an interactive or
 * redrawing surface): it must survive piping to files and scripts, so it
 * carries no cursor movement. Red title line, white detail, dim hint lines
 * with a "→" prefix. Color follows the palette contract (NO_COLOR >
 * FORCE_COLOR > TTY on the destination stream).
 *
 * Call sites decide placement; printing goes to stderr — stdout stays
 * reserved for command payloads (tables, JSON) so `xrouter models list >
 * out.txt` stays clean even on failure.
 *
 * @module
 */

import { palette } from "./color.js";

export interface ErrorNotice {
  /** Short human title, e.g. "Rate limited" or "Model catalog unavailable". */
  title: string;
  /** One or two plain sentences: what happened and what state we're in. */
  detail: string;
  /** What the user should do next; rendered as "→" hint lines. */
  hints?: string[];
  /** HTTP status when the cause was an HTTP failure, folded into the title. */
  status?: number;
}

export interface ErrorNoticeRenderOptions {
  /** Stream the notice targets — gates color. Defaults to stderr. */
  stream?: NodeJS.WriteStream;
}

/** Headless render: returns the notice as lines (ANSI-gated, trailing-trimmed). */
export function renderErrorNotice(
  notice: ErrorNotice,
  opts: ErrorNoticeRenderOptions = {},
): string {
  const C = palette(opts.stream ?? process.stderr);
  const title = notice.status
    ? `${notice.title} (HTTP ${notice.status})`
    : notice.title;
  const lines: string[] = [
    `${C.red}✖ xrouter — ${title}${C.reset}`,
    notice.detail,
  ];
  for (const hint of notice.hints ?? []) {
    lines.push(`${C.dim}→ ${hint}${C.reset}`);
  }
  return lines.join("\n");
}

/** Print a notice to stderr. Command payloads never share this stream. */
export function printErrorNotice(
  notice: ErrorNotice,
  opts: ErrorNoticeRenderOptions = {},
): void {
  const text = renderErrorNotice(notice, {
    stream: opts.stream ?? process.stderr,
  });
  process.stderr.write(text + "\n");
}
