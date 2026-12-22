/**
 * Local HTTP reverse proxy with model routing.
 *
 * Forwards requests to `apiBase`, injecting the user's Bearer token. When a
 * request targets `/router/query`, the `model` field selects a circuit (or a
 * family, which the router resolves to an ordered candidate list) and the
 * request is rewritten to that circuit's adaptor endpoint.
 *
 * @module
 */

import http from "node:http";

import type {
  ProxyHandle,
  ProxyOptions,
  ProxyRouteTarget,
} from "./types.js";

/** Start a local HTTP reverse proxy on a random port (`127.0.0.1`). */
export function startProxy(opts: ProxyOptions): Promise<ProxyHandle> {
  // Ephemeral session counter: one per routed chat-completion query
  // (attempts, including aborted ones). Never persisted — the ledger
  // owns durable facts; this counts what never became one.
  let routedRequests = 0;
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
          /^\/router\/query(?:\/|$)/.test(pathName);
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

        // Resolve the route (if this is a router request).
        let routeTargets: ProxyRouteTarget[] = [];
        let targetUrl: URL;
        if (isRouterQuery) {
          const model = extractModel(body);
          if (!model) {
            sendJson(res, 400, {
              error: "invalid_request",
              message: "Missing `model` in request body",
            });
            return;
          }
          // Usage-aware routing hint: the request's approximate input size.
          // Computed, never injected — the wire stays untouched.
          const approxInputTokens = body
            ? Math.ceil(body.length / 4)
            : undefined;
          const plan = await opts.router!.resolve(
            model,
            approxInputTokens !== undefined ? { approxInputTokens } : undefined,
          );
          if (!plan) {
            sendJson(res, 400, {
              error: "unknown_model",
              message: `Unknown model '${model}'. Run \`xrouter models list\`.`,
            });
            return;
          }
          if (plan.targets.length === 0) {
            sendJson(res, 503, {
              error: "no_route",
              message: `No available circuit for '${model}'.`,
            });
            return;
          }
          // Counted once per request, not per failover attempt.
          routedRequests++;
          routeTargets = plan.targets;
          targetUrl = buildRouteUrl(opts.apiBase, routeTargets[0], incomingUrl);
          debug(
            `route ${model} → ${routeTargets
              .map(
                (t) => `${t.model_id}${t.version_state ? ` [${t.version_state}]` : ""}`,
              )
              .join(", ")}`,
          );
        } else {
          targetUrl = incomingUrl;
        }

        // The wire is never touched: xrouter routes, bills, and records.
        // Request bodies are forwarded byte-identical; context management
        // belongs to the agent harness.
        debug(`→ forwarded to ${targetUrl.href}`);

        // Build forwarded headers — strip client auth + host, inject our own.
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          const lower = key.toLowerCase();
          if (lower === "authorization" || lower === "host") continue;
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
            model: extractModel(body),
            targets: routeTargets.map((t) => t.model_id),
          });
        }

        for (let i = 0; i < attempts.length; i++) {
          const target = attempts[i];
          if (target) {
            targetUrl = buildRouteUrl(opts.apiBase, target, incomingUrl);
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
        });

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
                  debugBody += decoder.decode(firstChunk, { stream: true });
                  res.write(firstChunk);
                }
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  bodyBytes += value.length;
                  if (debugBody.length < 2000) {
                    debugBody += decoder.decode(value, { stream: true });
                  }
                  res.write(value);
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
                  res.write(firstChunk);
                }
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  res.write(value);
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

    server.listen(0, "127.0.0.1", () => {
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
      });
    });

    server.on("error", reject);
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

function buildRouteUrl(
  apiBase: string,
  target: ProxyRouteTarget,
  incoming: URL,
): URL {
  const tail = incoming.pathname.replace(/^\/router\/query/, "");
  const url = new URL(
    `/api/circuit-adaptors/${target.adaptor_uid}/query${tail}`,
    apiBase,
  );
  url.search = incoming.search;
  return url;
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