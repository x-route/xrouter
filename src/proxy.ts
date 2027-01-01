/**
 * Local HTTP reverse proxy with model routing.
 *
 * Forwards requests to `apiBase`, injecting the user's Bearer token. When a
 * request targets `/router/query`, the `model` field selects a circuit (or a
 * family, which the router resolves to an ordered candidate list) and the
 * request is rewritten to that circuit's adaptor endpoint.
 *
 * Base-URL conventions: OpenCode posts straight to `/router/query` (its
 * provider baseURL points there). Harnesses whose engines append
 * OpenAI-conventional paths to a host-only base URL (abacus) get the same
 * routing on the `POST /chat/completions` alias, and `GET /models` is
 * answered locally from the catalog so they can list/detect models.
 *
 * @module
 */

import http from "node:http";

import { readReasoningParams } from "./reasoning.js";
import type {
  Catalog,
  ProxyHandle,
  ProxyOptions,
  ProxyRouteTarget,
} from "./types.js";

/**
 * POST paths routed exactly like `/router/query` — OpenAI-conventional
 * chat-completions destinations appended to a host-only base URL.
 */
const OPENAI_CHAT_PATHS = new Set([
  "/chat/completions",
  "/v1/chat/completions",
]);

/** `GET /models` (optionally `/v1/`-prefixed, trailing-slash-tolerant). */
const OPENAI_MODELS_PATH_RE = /^\/(?:v1\/)?models\/?$/;

/** Start a local HTTP reverse proxy on a random port (`127.0.0.1`). */
export function startProxy(opts: ProxyOptions): Promise<ProxyHandle> {
  // Ephemeral session counter: one per routed chat-completion query
  // (attempts, including aborted ones). Never persisted — the ledger
  // owns durable facts; this counts what never became one.
  let routedRequests = 0;
  /**
   * Session summary tally (#3811): per-circuit wire bytes seen by this
   * proxy. Input bytes counted after the optimizer slot (the true wire
   * bytes); output bytes counted as the response streams. Approx
   * tokens ≈ bytes/4 — the same heuristic the context store uses.
   */
  const servedTally = new Map<
    string,
    { requests: number; inputBytes: number; outputBytes: number }
  >();

  /**
   * Reasoning-effort receipts for the exit summary: per-effort-level
   * request counts (the harness picker's choice) plus a bucket for the
   * other control keys (thinking / enable_thinking).
   */
  const reasoningEffortCounts = new Map<string, number>();
  let reasoningOtherRequests = 0;
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const startTime = Date.now();
      const debug = (line: string) => {
        if (opts.onDebug) opts.onDebug(line);
      };

      if (opts.onDebug) {
        opts.onDebug(
          `[tcp] ${new Date().toISOString()} ${req.method} ${req.url} from ${req.socket.remoteAddress}:${req.socket.remotePort}`,
        );
      }

      try {
        const incomingUrl = new URL(req.url ?? "/", opts.apiBase);
        const pathName = incomingUrl.pathname;
        const isRouterQuery =
          !!opts.router &&
          req.method === "POST" &&
          (/^\/router\/query(?:\/|$)/.test(pathName) ||
            OPENAI_CHAT_PATHS.has(pathName));
        const isAdaptorQuery =
          req.method === "POST" &&
          (isRouterQuery ||
            /\/api\/circuit-adaptors\/[^/]+\/query/.test(pathName));

        debug(`=== ${new Date().toISOString()} ===`);
        debug(`${req.method} ${req.url}`);
        debug(`content-length: ${req.headers["content-length"] ?? "(none)"}`);
        debug(`transfer-encoding: ${req.headers["transfer-encoding"] ?? "(none)"}`);

        // Read the full body (needed for routing and 401 retries).
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        let body = chunks.length > 0 ? Buffer.concat(chunks) : null;
        debug(`body read: ${body ? body.length + " bytes" : "(empty)"}`);

        // OpenCode sends low output-token defaults that break reasoning models.
        // Strip them so the circuit's own default applies.
        if (isAdaptorQuery && body) {
          try {
            const parsed = JSON.parse(body.toString("utf8"));
            let stripped = false;
            for (const key of [
              "max_tokens",
              "max_completion_tokens",
              "max_output_tokens",
              "maxOutputTokens",
            ]) {
              if (key in parsed) {
                delete parsed[key];
                stripped = true;
              }
            }
            if (stripped) {
              body = Buffer.from(JSON.stringify(parsed), "utf8");
              debug("stripped output token limit from request body");
            }
          } catch {
            // Not JSON — forward as-is.
          }
        }

        // `GET /models` — answered locally from the catalog, never
        // forwarded: harnesses with host-only base URLs fetch a model
        // list on connect (abacus uses it to auto-detect settings).
        if (
          req.method === "GET" &&
          OPENAI_MODELS_PATH_RE.test(pathName) &&
          opts.catalog
        ) {
          debug(`serving local models list (${pathName})`);
          sendJson(res, 200, openAiModelsList(opts.catalog));
          return;
        }

        // Resolve the route (if this is a router request).
        let routeTargets: ProxyRouteTarget[] = [];
        let targetUrl: URL;
        let routedModel: string | null = null;
        if (isRouterQuery) {
          const model = extractModel(body);
          if (!model) {
            sendJson(res, 400, {
              error: "invalid_request",
              message: "Missing `model` in request body",
            });
            return;
          }
          // The badge is presentation-only (harness /model rows);
          // routing sees the raw family/circuit id.
          const harnessModel = stripRouterBadge(model);
          routedModel = harnessModel;
          // Usage-aware routing hint: the request's approximate input size.
          // Computed, never injected — the wire stays untouched.
          const approxInputTokens = body
            ? Math.ceil(body.length / 4)
            : undefined;
          const plan = await opts.router!.resolve(
            harnessModel,
            approxInputTokens !== undefined ? { approxInputTokens } : undefined,
          );
          if (!plan) {
            sendJson(res, 400, {
              error: "unknown_model",
              message: `Unknown model '${harnessModel}'. Run \`xrouter models list\`.`,
            });
            return;
          }
          if (plan.targets.length === 0) {
            sendJson(res, 503, {
              error: "no_route",
              message: `No available circuit for '${harnessModel}'.`,
            });
            return;
          }
          // Counted once per request, not per failover attempt.
          routedRequests++;
          routeTargets = plan.targets;
          targetUrl = buildRouteUrl(
            opts.apiBase,
            routeTargets[0],
            routerTail(incomingUrl),
            incomingUrl.search,
          );
          debug(
            `route ${harnessModel} → ${routeTargets
              .map(
                (t) => `${t.model_id}${t.version_state ? ` [${t.version_state}]` : ""}`,
              )
              .join(", ")}`,
          );
        } else {
          targetUrl = incomingUrl;
        }

        // Optimize the request body after route selection so the router sees
        // the original model/request shape. Fail open on any optimizer error.
        // The router context optimizer and the llmtrim optimizer are
        // mutually exclusive per body (#3770/#3781): when the context
        // optimizer is active it owns the wire bytes — its shadow store
        // records the exact body it returned, and any further trimming
        // would both bust the provider prompt cache (the body is
        // cache-stable by construction) and desync the store's
        // wire_body_sha from the bytes actually sent.
        let optimizerRequestId: string | null = null;
        // First forwarded response byte (for the upstream timing sidecar).
        let firstByteAt: number | null = null;
        const markTtfb = (): void => {
          if (firstByteAt === null) firstByteAt = Date.now();
        };
        if (isAdaptorQuery && body && opts.contextOptimizer) {
          const optimizeStart = Date.now();
          try {
            const optimized = await opts.contextOptimizer.optimize(body);
            body = Buffer.from(optimized.body);
            optimizerRequestId = optimized.requestId ?? null;
            const elapsed = Date.now() - optimizeStart;
            debug(
              `context optimizer (${opts.contextOptimizer.name}): ` +
                `${optimized.inputTokensBefore} → ${optimized.inputTokensAfter} tokens ` +
                `(frozen ${optimized.frozenInputTokens}), ` +
                `${optimized.changed ? "applied" : "unchanged"} ` +
                `[${optimized.appliedStages.join(", ")}] (${elapsed}ms)`,
            );
          } catch (err) {
            debug(
              `context optimizer (${opts.contextOptimizer.name}) failed, forwarding original: ${
                (err as Error).message
              }`,
            );
          }
        } else if (isAdaptorQuery && body && opts.optimizer) {
          const optimizeStart = Date.now();
          try {
            const optimized = await opts.optimizer.optimize(body);
            body = Buffer.from(optimized.body);
            optimizerRequestId = optimized.requestId ?? null;
            const elapsed = Date.now() - optimizeStart;
            debug(
              `input optimizer (${opts.optimizer.name}): ` +
                `${optimized.inputTokensBefore} → ${optimized.inputTokensAfter} tokens, ` +
                `${optimized.changed ? "applied" : "unchanged"} ` +
                `[${optimized.appliedStages.join(", ")}] (${elapsed}ms)`,
            );
          } catch (err) {
            debug(
              `input optimizer (${opts.optimizer.name}) failed, forwarding original: ${
                (err as Error).message
              }`,
            );
          }
        }

        // Reasoning receipt (effort picker etc): read from the final
        // wire body, after any optimizer rewrite — log-only, the body
        // is never touched here.
        const reasoningParams = readReasoningParams(body);
        const reasoningReceipt =
          reasoningParams?.effort !== undefined
            ? reasoningParams.effort
            : reasoningParams
              ? "(set)"
              : null;

        debug(`→ forwarded to ${targetUrl.href}`);

        // Build forwarded headers — strip client auth + host, inject our own.
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          const lower = key.toLowerCase();
          if (lower === "authorization" || lower === "host") continue;
          // Adaptor queries must not forward `accept` (an upstream adaptor
          // bug re-wraps the already-SSE stream when it sees
          // `accept: text/event-stream`, doubling every `data:` prefix —
          // hit by clients like abacus that send accept; the body's
          // `stream` field is what selects the response format).
          // Why: code_comments/sdk-xrouter/proxy-adaptor-accept-strip.md
          if (lower === "accept" && isAdaptorQuery) continue;
          headers[key] = Array.isArray(value) ? value.join(", ") : value ?? "";
        }
        headers.authorization = `Bearer ${opts.getAccessToken()}`;
        headers.host = targetUrl.host;
        if (body !== null) headers["content-length"] = String(body.length);

        if (opts.onDebug) {
          debug("--- request headers (incoming) ---");
          for (const [k, v] of Object.entries(req.headers)) {
            const val = Array.isArray(v) ? v.join(", ") : v ?? "";
            const masked =
              k.toLowerCase() === "authorization"
                ? `Bearer ${val.slice(7, 12)}...`
                : val;
            debug(`  ${k}: ${masked}`);
          }
          debug("--- request body ---");
          debug(body ? body.toString("utf8").slice(0, 2000) : "(empty)");
        }

        // Forward. For family routes, try candidates in order on pre-stream
        // failures (connection errors, 429/5xx, or an error SSE payload).
        let upstream: Response | null = null;
        let usedTarget: ProxyRouteTarget | null = null;
        let bodyReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        let firstChunk: Uint8Array | null = null;
        // Index of the candidate that served (0 = first choice).
        let servedIndex = 0;

        const attempts: Array<ProxyRouteTarget | null> =
          routeTargets.length > 0 ? routeTargets : [null];

        if (routeTargets.length > 0 && isRouterQuery) {
          opts.onSessionEvent?.("route", {
            model: routedModel,
            targets: routeTargets.map((t) => t.model_id),
            ...(reasoningReceipt ? { reasoning: reasoningReceipt } : {}),
          });
        }

        for (let i = 0; i < attempts.length; i++) {
          const target = attempts[i];
          if (target) {
            targetUrl = buildRouteUrl(
              opts.apiBase,
              target,
              routerTail(incomingUrl),
              incomingUrl.search,
            );
          }
          const isLast = i === attempts.length - 1;

          try {
            let candidate = await fetch(targetUrl, {
              method: req.method,
              headers,
              body: body ?? undefined,
            });

            let authRefreshFailed = false;
            if (candidate.status === 401) {
              debug("--- 401 received, refreshing token and retrying ---");
              const refreshed = await opts.refreshToken();
              opts.onSessionEvent?.("token_refresh", {
                ok: refreshed,
                circuit: target?.model_id ?? null,
              });
              if (refreshed) {
                headers.authorization = `Bearer ${opts.getAccessToken()}`;
                candidate = await fetch(targetUrl, {
                  method: req.method,
                  headers,
                  body: body ?? undefined,
                });
              } else {
                authRefreshFailed = true;
              }
            }

            // Circuit-fatal upstream statuses for family routes:
            // rate limits, server errors, and vendor-side auth/model
            // failures. A 401 only counts as vendor-side when our own
            // token refresh succeeded and the upstream still refused —
            // otherwise it is our auth problem, not the circuit's health,
            // and failing over would bench every circuit for no reason.
            const vendorAuthDead =
              candidate.status === 401 && !authRefreshFailed;
            const circuitFatal =
              candidate.status === 429 ||
              candidate.status >= 500 ||
              vendorAuthDead ||
              candidate.status === 403 ||
              candidate.status === 404;

            if (target && circuitFatal) {
              const reason =
                candidate.status === 429
                  ? "http_429"
                  : candidate.status >= 500
                    ? "http_5xx"
                    : "http_4xx";
              // Record the miss even on the last attempt (single-circuit
              // family): the ledger's bench derivation needs the signal,
              // and a pinned failing circuit should bench like any other.
              opts.router?.report?.(target.circuit_uid, false, reason);
              opts.onSessionEvent?.("miss", {
                circuit: target.model_id,
                circuit_uid: target.circuit_uid,
                reason,
                status: candidate.status,
                served_index: i,
                last_attempt: isLast,
              });
              if (!isLast) {
                debug(
                  `--- ${target.model_id} returned ${candidate.status} (${reason}), trying next ---`,
                );
                await candidate.body?.cancel().catch(() => {});
                continue;
              }
              // Last attempt: pass the failure through — nothing to
              // fail over to, but the miss is on the ledger now.
              debug(
                `--- ${target.model_id} returned ${candidate.status} (${reason}) on the last attempt ---`,
              );
            }

            // Peek at the first chunk so an SSE error payload can fail over.
            if (target && !isLast && candidate.body && candidate.status < 400) {
              const reader = candidate.body.getReader();
              const first = await reader.read();
              const text = first.done
                ? ""
                : new TextDecoder().decode(first.value);
              if (!first.done && isUpstreamErrorPayload(text)) {
                debug(
                  `--- ${target.model_id} returned an error payload, trying next ---`,
                );
                await reader.cancel().catch(() => {});
                opts.router?.report?.(target.circuit_uid, false, "sse_error");
                opts.onSessionEvent?.("miss", {
                  circuit: target.model_id,
                  circuit_uid: target.circuit_uid,
                  reason: "sse_error",
                  served_index: i,
                  last_attempt: false,
                });
                continue;
              }
              bodyReader = reader;
              firstChunk = first.done ? null : first.value;
            }

            upstream = candidate;
            usedTarget = target;
            servedIndex = i;
            break;
          } catch (err) {
            if (target) {
              opts.router?.report?.(target.circuit_uid, false, "connection");
              opts.onSessionEvent?.("miss", {
                circuit: target.model_id,
                circuit_uid: target.circuit_uid,
                reason: "connection",
                error: (err as Error).message,
                served_index: i,
                last_attempt: isLast,
              });
            }
            if (isLast) throw err;
            debug(
              `--- ${target?.model_id ?? "upstream"} failed: ${(err as Error).message}; trying next ---`,
            );
          }
        }

        if (!upstream) {
          throw new Error("No upstream available");
        }
        if (usedTarget) {
          opts.router?.report?.(usedTarget.circuit_uid, upstream.status < 400);
        }
        opts.onSessionEvent?.("served", {
          circuit: usedTarget?.model_id ?? null,
          circuit_uid: usedTarget?.circuit_uid ?? null,
          served_index: servedIndex,
          status: upstream.status,
          duration_ms: Date.now() - startTime,
          ...(reasoningReceipt ? { reasoning: reasoningReceipt } : {}),
        });
        if (reasoningParams) {
          if (reasoningParams.effort !== undefined) {
            reasoningEffortCounts.set(
              reasoningParams.effort,
              (reasoningEffortCounts.get(reasoningParams.effort) ?? 0) + 1,
            );
          } else {
            reasoningOtherRequests += 1;
          }
        }

        // Tally the served circuit for the exit summary (#3811).
        let tallyRow: { requests: number; inputBytes: number; outputBytes: number } | null = null;
        if (usedTarget) {
          tallyRow =
            servedTally.get(usedTarget.circuit_uid) ?? {
              requests: 0,
              inputBytes: 0,
              outputBytes: 0,
            };
          tallyRow.requests += 1;
          tallyRow.inputBytes += body?.length ?? 0;
          servedTally.set(usedTarget.circuit_uid, tallyRow);
        }
        let outputBytes = 0;

        // Forward response status + headers.
        res.statusCode = upstream.status;
        for (const [key, value] of upstream.headers) {
          if (
            key.toLowerCase() === "content-type" &&
            isAdaptorQuery &&
            value.includes("application/stream+json")
          ) {
            res.setHeader(key, "text/event-stream; charset=utf-8");
            continue;
          }
          res.setHeader(key, value);
        }

        const runUid = upstream.headers.get("x-circuit-run-uid");
        const onRunComplete = opts.onRunComplete;

        if (opts.onDebug) {
          const elapsed = Date.now() - startTime;
          debug(`--- response ${upstream.status} (${elapsed}ms) ---`);
          debug("--- response headers ---");
          for (const [k, v] of upstream.headers) {
            debug(`  ${k}: ${v}`);
          }
        }

        const finish = () => {
          if (tallyRow) {
            tallyRow.outputBytes += outputBytes;
          }
          const onUpstreamComplete = opts.onUpstreamComplete;
          if (onUpstreamComplete && isAdaptorQuery) {
            onUpstreamComplete({
              ttfbMs: firstByteAt !== null ? firstByteAt - startTime : null,
              totalMs: Date.now() - startTime,
              runUid,
              requestId: optimizerRequestId,
              status: upstream.status,
            });
          }
          if (runUid && onRunComplete) onRunComplete(runUid, servedIndex);
        };

        // Stream the response body (SSE, NDJSON, JSON).
        const reader =
          bodyReader ?? (upstream.body ? upstream.body.getReader() : null);
        if (reader) {
          if (opts.onDebug) {
            let bodyBytes = 0;
            let debugBody = "";
            const decoder = new TextDecoder();
            const pump = async () => {
              try {
                if (firstChunk) {
                  bodyBytes += firstChunk.length;
                  outputBytes += firstChunk.length;
                  debugBody += decoder.decode(firstChunk, { stream: true });
                  res.write(firstChunk);
                  markTtfb();
                }
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  bodyBytes += value.length;
                  outputBytes += value.length;
                  if (debugBody.length < 2000) {
                    debugBody += decoder.decode(value, { stream: true });
                  }
                  res.write(value);
                  markTtfb();
                }
                res.end();
              } catch (err) {
                debug(`--- stream error: ${(err as Error).message} ---`);
                if (!res.writableEnded) res.end();
              }
              debug(`--- response body (${bodyBytes} bytes) ---`);
              debug(debugBody.slice(0, 2000) + (bodyBytes > 2000 ? "..." : ""));
              const totalMs = Date.now() - startTime;
              debug(
                `=== END ${req.method} ${req.url} ${upstream!.status} (${totalMs}ms) ===\n`,
              );
              finish();
            };
            void pump();
          } else {
            const pumpPlain = async () => {
              try {
                if (firstChunk) {
                  outputBytes += firstChunk.length;
                  res.write(firstChunk);
                  markTtfb();
                }
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  outputBytes += value.length;
                  res.write(value);
                  markTtfb();
                }
                res.end();
              } catch {
                if (!res.writableEnded) res.end();
              }
              finish();
            };
            void pumpPlain();
          }
        } else {
          res.end();
          if (opts.onDebug) {
            debug("--- response body (empty) ---");
            const totalMs = Date.now() - startTime;
            debug(
              `=== END ${req.method} ${req.url} ${upstream.status} (${totalMs}ms) ===\n`,
            );
          }
          finish();
        }

        opts.onLog?.(req.method ?? "?", targetUrl.pathname, upstream.status);
      } catch (err) {
        debug(`--- proxy error: ${(err as Error).message} ---`);
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: "proxy_error",
            message: (err as Error).message,
          });
        }
      }
    });

    const onListening = () => {
      const addr = server.address();
      if (!addr || (typeof addr === "object" && !("port" in addr))) {
        reject(new Error("Could not bind proxy port"));
        return;
      }
      const port = (addr as { port: number }).port;
      resolve({
        port,
        close: () => server.close(),
        routedRequests: () => routedRequests,
        servedTally: () =>
          [...servedTally.entries()].map(([circuitUid, row]) => ({
            circuitUid,
            requests: row.requests,
            inputTokens: Math.ceil(row.inputBytes / 4),
            outputTokens: Math.ceil(row.outputBytes / 4),
          })),
        reasoningCounts: () => ({
          effort: Object.fromEntries(reasoningEffortCounts),
          other: reasoningOtherRequests,
        }),
      });
    };

    if (opts.port) {
      // The preferred port is a convention, not a contract — anything
      // else on this machine may hold it. One EADDRINUSE attempt falls
      // back to a random port (the affected launch degrades to inline
      // env mode); every other error rejects. A single handler, or
      // the rejecter and the fallback would both fire on the same
      // error and the re-listen would outlive the settled promise,
      // holding the process open forever.
      let fellBack = false;
      server.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE" && !fellBack) {
          fellBack = true;
          server.listen(0, "127.0.0.1", onListening);
          return;
        }
        reject(err);
      });
    } else {
      server.on("error", reject);
    }
    server.listen(opts.port ?? 0, "127.0.0.1", onListening);
  });
}

function extractModel(body: Buffer | null): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { model?: unknown };
    return typeof parsed.model === "string" && parsed.model.length > 0
      ? parsed.model
      : null;
  } catch {
    return null;
  }
}

/**
 * Tail preserved after the routable prefix: `/router/query/<tail>` keeps
 * its tail (the adaptor endpoint accepts it); OpenAI-conventional alias
 * paths route to the bare adaptor query with no tail.
 */
function routerTail(incoming: URL): string {
  return incoming.pathname.startsWith("/router/query")
    ? incoming.pathname.replace(/^\/router\/query/, "")
    : "";
}

function buildRouteUrl(
  apiBase: string,
  target: ProxyRouteTarget,
  tail: string,
  search: string,
): URL {
  const url = new URL(
    `/api/circuit-adaptors/${target.adaptor_uid}/query${tail}`,
    apiBase,
  );
  url.search = search;
  return url;
}

/**
 * The harness-facing badge for auto-route families: a family row in
 * `/model` is a router — xrouter picks the serving circuit — and a
 * plain model id is indistinguishable from one. Stripped by the proxy
 * before routing (see {@link stripRouterBadge}).
 */
export const ROUTER_BADGE = " [ Router ]";

/**
 * Remove the harness-facing [ Router ] badge from a request model id.
 * The badge is presentation-only; the wire model is the raw family id.
 * The original `(Router)` spelling still strips so recents saved by
 * earlier builds keep routing.
 */
export function stripRouterBadge(model: string): string {
  return model.replace(/ (?:\[ Router \]|\(Router\))$/, "");
}

/**
 * OpenAI `GET /models` payload: router families (badged) and, under
 * each, the specific circuits a user can pin instead.
 *
 * A family is a router — xrouter picks the serving circuit — so its
 * id carries the {@link ROUTER_BADGE} to separate it at a glance from
 * the plain rows. The per-circuit rows beneath it (raw
 * `family/user/model` ids, one per available wiring) are the
 * pin-specific-model escape hatch: picking one bypasses routing.
 * Both shapes are legitimate picks in one list; the badge is what
 * tells them apart, which a doubled unmarked list never could.
 *
 * The name/description fields ride along in the ModelCard fields
 * harnesses render around the id (vendor rundown for routers, the
 * owning user for circuits). Families with no available/enabled
 * circuit are skipped rather than listed dead.
 */
function openAiModelsList(catalog: Catalog): {
  object: "list";
  data: Array<Record<string, unknown>>;
} {
  const data: Array<Record<string, unknown>> = [];
  for (const family of catalog.families) {
    const routable = family.circuits.filter(
      (c) => c.available && c.enabled && c.adaptor_uid,
    );
    if (routable.length === 0) continue;
    const vendors = [...new Set(routable.map((c) => c.owner_username))];
    // Reasoning effort support, from the circuits' declared inputs (the
    // snapshot carries it). Emitting `supported_parameters` incl.
    // "reasoning" makes abacus tag the model and offer its effort
    // stepper; the chosen reasoning_effort then bridges to the vendor
    // via the circuit's own param inputs.
    const familyReasoning = routable.some((c) => c.reasoning === true);
    data.push({
      id: `${family.id}${ROUTER_BADGE}`,
      object: "model",
      owned_by: "modelworks",
      name: family.name,
      description: `auto-routes ${routable.length} circuit${routable.length === 1 ? "" : "s"} from: ${vendors.join(", ")}`,
      ...(familyReasoning ? { supported_parameters: ["reasoning"] } : {}),
    });
    for (const circuit of routable) {
      data.push({
        id: circuit.model_id,
        object: "model",
        owned_by: "modelworks",
        name: `${circuit.owner_username}/${circuit.name}`,
        description: "specific circuit — bypasses auto-route",
        ...(circuit.reasoning === true
          ? { supported_parameters: ["reasoning"] }
          : {}),
      });
    }
  }
  return { object: "list", data };
}

/** Detect the circuit platform's error payloads inside an SSE stream. */
function isUpstreamErrorPayload(text: string): boolean {
  return (
    text.includes('"type":"circuit_execution_error"') ||
    text.includes('"status":"exception"') ||
    text.includes('data: {"error"')
  );
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}