/**
 * Reasoning-control request params: what the harness asked for on the
 * wire, extracted from a chat-completions body for the session log, the
 * exit summary, and per-request receipts.
 *
 * The recognized keys mirror the circuits' declared inputs (llmsync PR
 * #339): `reasoning_effort` (OpenAI spelling; what opencode/abacus send
 * from their effort pickers), `thinking` (z-ai object shape), and
 * `enable_thinking` (vendor bool switch). Extraction is read-only and
 * never mutates the forwarded body.
 *
 * @module
 */

import type { Buffer } from "node:buffer";

/** Reasoning params present on one request body (absent keys omitted). */
export interface ReasoningParams {
  /** Effort level string, e.g. "low" | "medium" | "high". */
  effort?: string;
  /** z-ai object shape, e.g. `{ "type": "enabled" }`. */
  thinking?: unknown;
  /** Vendor bool switch. */
  enable_thinking?: unknown;
}

/**
 * Read the reasoning params from a request body. Returns null when the
 * body is empty, unparseable, or carries no recognized reasoning keys —
 * the caller treats null as "no claim", never as an error. Never
 * throws: a logging concern must not break the wire path.
 */
export function readReasoningParams(body: Buffer | null): ReasoningParams | null {
  if (!body || body.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const out: ReasoningParams = {};
  if (typeof record["reasoning_effort"] === "string") {
    out.effort = record["reasoning_effort"];
  }
  if ("thinking" in record) out.thinking = record["thinking"];
  if ("enable_thinking" in record) out.enable_thinking = record["enable_thinking"];
  if (out.effort === undefined && out.thinking === undefined && out.enable_thinking === undefined) {
    return null;
  }
  return out;
}

/**
 * One-line receipt for logs and the exit summary, e.g. `effort=high` or
 * `thinking={"type":"enabled"}`; null when nothing was set.
 */
export function formatReasoningParams(params: ReasoningParams | null): string | null {
  if (!params) return null;
  const parts: string[] = [];
  if (params.effort !== undefined) parts.push(`effort=${params.effort}`);
  if (params.thinking !== undefined) {
    try {
      parts.push(`thinking=${JSON.stringify(params.thinking)}`);
    } catch {
      parts.push("thinking=<unserializable>");
    }
  }
  if (params.enable_thinking !== undefined) {
    parts.push(`enable_thinking=${String(params.enable_thinking)}`);
  }
  return parts.length > 0 ? parts.join(" ") : null;
}
