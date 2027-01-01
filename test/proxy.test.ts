/**
 * Tests for proxy.ts: start a real proxy + mock upstream, verify forwarding,
 * auth injection, streaming, and 401 refresh.
 *
 * @module
 */

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";

import { startProxy, stripRouterBadge } from "../src/proxy.js";
import type { Catalog } from "../src/types.js";

/** Start a mock upstream server that records requests. */
function startUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        port,
        close: () => server.close(),
      });
    });
    server.on("error", reject);
  });
}

test("proxy: forwards GET request and injects Authorization header", async () => {
  let receivedAuth = "";
  const upstream = await startUpstream((req, res) => {
    receivedAuth = req.headers.authorization ?? "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "test-token-123",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, { ok: true });
      assert.equal(receivedAuth, "Bearer test-token-123");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: strips client Authorization header and uses its own", async () => {
  let receivedAuth = "";
  const upstream = await startUpstream((req, res) => {
    receivedAuth = req.headers.authorization ?? "";
    res.end("ok");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "proxy-token",
      refreshToken: async () => false,
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`, {
        headers: { authorization: "Bearer client-token-should-be-stripped" },
      });
      assert.equal(receivedAuth, "Bearer proxy-token");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: forwards POST body", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`, {
        method: "POST",
        body: JSON.stringify({ message: "hello" }),
        headers: { "content-type": "application/json" },
      });
      assert.equal(receivedBody, '{"message":"hello"}');
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: strips max_tokens from circuit adaptor query requests", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      await fetch(
        `http://localhost:${proxy.port}/api/circuit-adaptors/ca-test/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "c-test",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
            max_tokens: 100,
          }),
          headers: { "content-type": "application/json" },
        },
      );
      const parsed = JSON.parse(receivedBody);
      assert.equal("max_tokens" in parsed, false, "max_tokens should be stripped");
      assert.equal(parsed.model, "c-test");
      assert.equal(parsed.stream, true);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: does not strip max_tokens from non-adaptor requests", async () => {
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`, {
        method: "POST",
        body: JSON.stringify({ max_tokens: 100, message: "hi" }),
        headers: { "content-type": "application/json" },
      });
      const parsed = JSON.parse(receivedBody);
      assert.equal(parsed.max_tokens, 100, "max_tokens should NOT be stripped");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: refreshes token on 401 and retries", async () => {
  let requestCount = 0;
  let receivedAuth = "";
  const upstream = await startUpstream((req, res) => {
    requestCount++;
    receivedAuth = req.headers.authorization ?? "";
    if (requestCount === 1) {
      res.statusCode = 401;
      res.end("unauthorized");
    } else {
      res.end("ok");
    }
  });

  let token = "expired-token";
  let refreshCalled = false;

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => token,
      refreshToken: async () => {
        refreshCalled = true;
        token = "fresh-token";
        return true;
      },
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 200);
      assert.equal(requestCount, 2, "should have retried");
      assert.equal(refreshCalled, true, "should have refreshed");
      assert.equal(receivedAuth, "Bearer fresh-token");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: passes 401 through when refresh fails", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.statusCode = 401;
    res.end("unauthorized");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "expired-token",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 401);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: streams SSE response chunks", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write("data: chunk1\n\n");
    res.write("data: chunk2\n\n");
    res.end();
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/stream`);
      const text = await res.text();
      assert.equal(res.headers.get("content-type"), "text/event-stream");
      assert.ok(text.includes("chunk1"));
      assert.ok(text.includes("chunk2"));
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: returns 502 when upstream is unreachable", async () => {
  const proxy = await startProxy({
    apiBase: "http://localhost:1", // port 1 should be unreachable
    getAccessToken: () => "tok",
    refreshToken: async () => false,
  });

  try {
    const res = await fetch(`http://localhost:${proxy.port}/api/test`);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.ok(body.error, "should have error field");
  } finally {
    proxy.close();
  }
});

test("proxy: forwards response status and headers", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.statusCode = 201;
    res.setHeader("x-custom-header", "custom-value");
    res.end("created");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      const res = await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(res.status, 201);
      assert.equal(res.headers.get("x-custom-header"), "custom-value");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: onLog callback receives method, path, status", async () => {
  const upstream = await startUpstream((_req, res) => res.end("ok"));
  const logs: Array<{ method: string; path: string; status: number }> = [];

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      onLog: (method, path, status) => logs.push({ method, path, status }),
    });

    try {
      await fetch(`http://localhost:${proxy.port}/api/test`);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].method, "GET");
      assert.equal(logs[0].path, "/api/test");
      assert.equal(logs[0].status, 200);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// Model routing
// ---------------------------------------------------------------------------

test("proxy: routes a family model to the first healthy target", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream((req, res) => {
    seen.push(req.url ?? "");
    if (req.url?.includes("ca-bad")) {
      res.statusCode = 500;
      res.end("nope");
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            {
              circuit_uid: "c-bad",
              version_uid: "cv-bad",
              adaptor_uid: "ca-bad",
              model_id: "family/alice/bad",
            },
            {
              circuit_uid: "c-good",
              version_uid: "cv-good",
              adaptor_uid: "ca-good",
              model_id: "family/alice/good",
            },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "family",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 100,
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "data: ok\n\n");
      assert.deepEqual(seen, [
        "/api/circuit-adaptors/ca-bad/query/chat/completions",
        "/api/circuit-adaptors/ca-good/query/chat/completions",
      ]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: fails over when the first target streams an error payload", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream((req, res) => {
    seen.push(req.url ?? "");
    res.setHeader("content-type", "text/event-stream");
    if (req.url?.includes("ca-bad")) {
      res.end('data: {"type":"circuit_execution_error"}\n\n');
      return;
    }
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            {
              circuit_uid: "c-bad",
              version_uid: "cv-bad",
              adaptor_uid: "ca-bad",
              model_id: "family/alice/bad",
            },
            {
              circuit_uid: "c-good",
              version_uid: "cv-good",
              adaptor_uid: "ca-good",
              model_id: "family/alice/good",
            },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "family",
            messages: [{ role: "user", content: "hi" }],
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "data: ok\n\n");
      assert.equal(seen.length, 2);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: returns 400 for an unknown model", async () => {
  const upstream = await startUpstream((_req, res) => res.end("ok"));
  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: { resolve: async () => null },
    });
    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "nope", messages: [] }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error, "unknown_model");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});


test("proxy: adaptor query bodies are forwarded byte-identical (no optimizer)", async () => {
  // xrouter routes, bills, and records — it never touches the wire.
  // A body without output-token caps must arrive at the upstream exactly
  // as the agent sent it (the max_tokens strip is covered above).
  let receivedBody = "";
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      receivedBody = data;
      res.end("ok");
    });
  });

  const body =
    JSON.stringify({
      model: "c-test",
      messages: [
        { role: "system", content: "x".repeat(500) },
        { role: "user", content: "please forward me untouched" },
      ],
      stream: true,
    }) + "\n";

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
    });

    try {
      await fetch(
        `http://localhost:${proxy.port}/api/circuit-adaptors/ca-test/query/chat/completions`,
        {
          method: "POST",
          body,
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(receivedBody, body);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// Metrics wiring: miss reasons, routing hint, served index
// ---------------------------------------------------------------------------

function familyPlan() {
  return {
    model: "family",
    targets: [
      {
        circuit_uid: "c-429",
        version_uid: "cv-1",
        adaptor_uid: "ca-429",
        model_id: "family/alice/a",
      },
      {
        circuit_uid: "c-500",
        version_uid: "cv-2",
        adaptor_uid: "ca-500",
        model_id: "family/alice/b",
      },
      {
        circuit_uid: "c-sse",
        version_uid: "cv-3",
        adaptor_uid: "ca-sse",
        model_id: "family/alice/c",
      },
      {
        circuit_uid: "c-good",
        version_uid: "cv-4",
        adaptor_uid: "ca-good",
        model_id: "family/alice/d",
      },
    ],
  };
}

test("proxy: reports each failover reason and the serving index", async () => {
  const reports: Array<{ uid: string; ok: boolean; reason?: string }> = [];
  const completions: Array<{ uid: string; servedIndex: number }> = [];
  const upstream = await startUpstream((req, res) => {
    if (req.url?.includes("ca-429")) {
      res.statusCode = 429;
      res.end("rate limited");
      return;
    }
    if (req.url?.includes("ca-500")) {
      res.statusCode = 500;
      res.end("boom");
      return;
    }
    if (req.url?.includes("ca-sse")) {
      res.setHeader("content-type", "text/event-stream");
      res.end('data: {"error":"circuit down"}\n\n');
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.setHeader("x-circuit-run-uid", "cr-metrics-test");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => familyPlan(),
        report: (uid, ok, reason) => reports.push({ uid, ok, reason }),
      },
      onRunComplete: (uid, servedIndex) => completions.push({ uid, servedIndex }),
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "family",
            messages: [{ role: "user", content: "hi" }],
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(reports, [
        { uid: "c-429", ok: false, reason: "http_429" },
        { uid: "c-500", ok: false, reason: "http_5xx" },
        { uid: "c-sse", ok: false, reason: "sse_error" },
        { uid: "c-good", ok: true, reason: undefined },
      ]);
      // The fourth candidate served → index 3 (0-based).
      assert.deepEqual(completions, [{ uid: "cr-metrics-test", servedIndex: 3 }]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: a connection failure reports a connection miss", async () => {
  const reports: Array<{ uid: string; ok: boolean; reason?: string }> = [];
  // Grab a port that is guaranteed closed.
  const probe = http.createServer(() => {});
  const closedPort: number = await new Promise((resolve) => {
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });

  const proxy = await startProxy({
    apiBase: `http://localhost:${closedPort}`,
    getAccessToken: () => "tok",
    refreshToken: async () => false,
    router: {
      resolve: async () => familyPlan(),
      report: (uid, ok, reason) => reports.push({ uid, ok, reason }),
    },
  });

  try {
    await fetch(
      `http://localhost:${proxy.port}/router/query/chat/completions`,
      {
        method: "POST",
        body: JSON.stringify({
          model: "family",
          messages: [{ role: "user", content: "hi" }],
        }),
        headers: { "content-type": "application/json" },
      },
    );
  } catch {
    // Every candidate failed — the proxy returns 502; the fetch resolves.
  }
  assert.ok(reports.length >= 1);
  assert.equal(reports[0].uid, "c-429");
  assert.equal(reports[0].reason, "connection");
  proxy.close();
});

test("proxy: passes the approx-input-tokens hint to the router", async () => {
  let capturedHint: { approxInputTokens: number } | undefined;
  const upstream = await startUpstream((req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async (_model, hint) => {
          capturedHint = hint;
          return familyPlan();
        },
      },
    });

    try {
      const body = JSON.stringify({
        model: "family",
        messages: [{ role: "user", content: "hi" }],
      });
      await fetch(`http://localhost:${proxy.port}/router/query/chat/completions`, {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
      });
      assert.ok(capturedHint, "resolve must receive the hint");
      assert.equal(capturedHint!.approxInputTokens, Math.ceil(body.length / 4));
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// Routed-request counter (session summary input)
// ---------------------------------------------------------------------------

test("proxy: routed request counter counts router queries once, not passthrough", async () => {
  const upstream = await startUpstream((req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            {
              circuit_uid: "c-a",
              version_uid: "cv-a",
              adaptor_uid: "ca-a",
              model_id: "family/alice/a",
            },
          ],
        }),
      },
    });

    try {
      const post = () =>
        fetch(
          `http://localhost:${proxy.port}/router/query/chat/completions`,
          {
            method: "POST",
            body: JSON.stringify({
              model: "family",
              messages: [{ role: "user", content: "hi" }],
            }),
            headers: { "content-type": "application/json" },
          },
        );
      await post();
      await post();
      // A non-router request (no router involvement) must not count.
      await fetch(`http://localhost:${proxy.port}/api/users/me`);
      assert.equal(proxy.routedRequests(), 2);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: a failover chain counts one routed request, not one per attempt", async () => {
  const upstream = await startUpstream((req, res) => {
    if (req.url?.includes("ca-bad")) {
      res.statusCode = 500;
      res.end("nope");
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            {
              circuit_uid: "c-bad",
              version_uid: "cv-bad",
              adaptor_uid: "ca-bad",
              model_id: "family/alice/bad",
            },
            {
              circuit_uid: "c-good",
              version_uid: "cv-good",
              adaptor_uid: "ca-good",
              model_id: "family/alice/good",
            },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "family",
            messages: [{ role: "user", content: "hi" }],
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      // One request, one failover inside it — still a single routed request.
      assert.equal(proxy.routedRequests(), 1);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: an aborted request still counts as routed", async () => {
  // Upstream responds after a delay; the client aborts before that, but
  // the routing decision already happened, so the attempt is counted.
  const upstream = await startUpstream((req, res) => {
    setTimeout(() => {
      res.setHeader("content-type", "text/event-stream");
      res.end("data: ok\n\n");
    }, 250);
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            {
              circuit_uid: "c-hang",
              version_uid: "cv-hang",
              adaptor_uid: "ca-hang",
              model_id: "family/alice/hang",
            },
          ],
        }),
      },
    });

    try {
      const controller = new AbortController();
      const fetchPromise = fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "family",
            messages: [{ role: "user", content: "hi" }],
          }),
          headers: { "content-type": "application/json" },
          signal: controller.signal,
        },
      );
      // Give the request time to route, then abort it.
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      await fetchPromise.catch(() => undefined);
      assert.equal(proxy.routedRequests(), 1);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// http_4xx failover + session events
// ---------------------------------------------------------------------------

test("proxy: vendor-dead 401 (refresh ok, still 401) fails over and records http_4xx", async () => {
  const misses: Array<{ uid: string; reason: string }> = [];
  const upstream = await startUpstream((req, res) => {
    if (req.url?.includes("ca-dead")) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: "FAILED_TO_AUTH" }));
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => true,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            { circuit_uid: "c-dead", version_uid: "cv", adaptor_uid: "ca-dead", model_id: "family/a/dead" },
            { circuit_uid: "c-good", version_uid: "cv", adaptor_uid: "ca-good", model_id: "family/a/good" },
          ],
        }),
        report: (uid, ok, reason) => {
          if (!ok && reason) misses.push({ uid, reason });
        },
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "family", messages: [{ role: "user", content: "hi" }] }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(misses, [{ uid: "c-dead", reason: "http_4xx" }]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: 401 with failed refresh passes through and records nothing", async () => {
  const misses: Array<{ uid: string; reason: string }> = [];
  const upstream = await startUpstream((req, res) => {
    res.statusCode = 401;
    res.end("unauthorized");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            { circuit_uid: "c-a", version_uid: "cv", adaptor_uid: "ca-a", model_id: "family/a/x" },
            { circuit_uid: "c-b", version_uid: "cv", adaptor_uid: "ca-b", model_id: "family/a/y" },
          ],
        }),
        report: (uid, ok, reason) => {
          if (!ok && reason) misses.push({ uid, reason });
        },
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "family", messages: [{ role: "user", content: "hi" }] }),
          headers: { "content-type": "application/json" },
        },
      );
      // Our auth is broken (refresh failed): pass through, no circuit
      // misses — this is not a circuit-health signal.
      assert.equal(res.status, 401);
      assert.deepEqual(misses, []);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: 403 fails over with http_4xx", async () => {
  const misses: Array<{ uid: string; reason: string }> = [];
  const upstream = await startUpstream((req, res) => {
    if (req.url?.includes("ca-bad")) {
      res.statusCode = 403;
      res.end("forbidden");
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => true,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            { circuit_uid: "c-bad", version_uid: "cv", adaptor_uid: "ca-bad", model_id: "family/a/bad" },
            { circuit_uid: "c-good", version_uid: "cv", adaptor_uid: "ca-good", model_id: "family/a/good" },
          ],
        }),
        report: (uid, ok, reason) => {
          if (!ok && reason) misses.push({ uid, reason });
        },
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "family", messages: [{ role: "user", content: "hi" }] }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(misses, [{ uid: "c-bad", reason: "http_4xx" }]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: a single-circuit family records the miss even without failover", async () => {
  const misses: Array<{ uid: string; reason: string }> = [];
  const upstream = await startUpstream((req, res) => {
    res.statusCode = 500;
    res.end("boom");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => true,
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            { circuit_uid: "c-only", version_uid: "cv", adaptor_uid: "ca-only", model_id: "family/a/only" },
          ],
        }),
        report: (uid, ok, reason) => {
          if (!ok && reason) misses.push({ uid, reason });
        },
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "family", messages: [{ role: "user", content: "hi" }] }),
          headers: { "content-type": "application/json" },
        },
      );
      // No failover possible — the 500 passes through, but the miss is
      // on the ledger so the bench derivation sees it.
      assert.equal(res.status, 500);
      assert.deepEqual(misses, [{ uid: "c-only", reason: "http_5xx" }]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: session events narrate route, served, and misses", async () => {
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const upstream = await startUpstream((req, res) => {
    if (req.url?.includes("ca-bad")) {
      res.statusCode = 429;
      res.end("slow down");
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.end("data: ok\n\n");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => true,
      onSessionEvent: (type, data) => events.push({ type, data }),
      router: {
        resolve: async () => ({
          model: "family",
          targets: [
            { circuit_uid: "c-bad", version_uid: "cv", adaptor_uid: "ca-bad", model_id: "family/a/bad" },
            { circuit_uid: "c-good", version_uid: "cv", adaptor_uid: "ca-good", model_id: "family/a/good" },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/router/query/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "family", messages: [{ role: "user", content: "hi" }] }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      const types = events.map((e) => e.type);
      assert.ok(types.includes("route"), "route event");
      assert.ok(types.includes("miss"), "miss event");
      assert.ok(types.includes("served"), "served event");
      const miss = events.find((e) => e.type === "miss");
      assert.equal(miss?.data.reason, "http_429");
      const served = events.find((e) => e.type === "served");
      assert.equal(served?.data.circuit, "family/a/good");
      assert.equal(served?.data.served_index, 1);
      assert.equal(typeof served?.data.duration_ms, "number");
      const route = events.find((e) => e.type === "route");
      assert.deepEqual(route?.data.targets, ["family/a/bad", "family/a/good"]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// OpenAI-conventional alias paths (host-only base URLs, e.g. abacus)
// ---------------------------------------------------------------------------

/** Minimal catalog for the local /models list. */
function aliasCatalog(): Catalog {
  return {
    version: 1,
    manifest_hash: "hash",
    api_base: "https://api.test",
    generated_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-01T00:15:00Z",
    families: [
      {
        id: "glm-5.3",
        name: "GLM 5.3",
        vendor: "z-ai",
        default: true,
        circuits: [
          {
            circuit_uid: "c-glm",
            version_uid: "cv-glm",
            version_state: "RUNNING",
            adaptor_uid: "ca-glm",
            zero_data_retention: true,
            reasoning: true,

            declared_countries: [],
            detected_countries: [],
            name: "glm",
            owner_username: "alice",
            description: "",
            family_id: "glm-5.3",
            model_id: "glm-5.3/alice/glm",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: true,
          },
        ],
      },
      {
        // A family whose only circuit is unavailable must not be
        // offered as a pickable model.
        id: "glm-5.3-flash",
        name: "GLM 5.3 Flash",
        vendor: "z-ai",
        default: false,
        circuits: [
          {
            circuit_uid: "c-flash",
            version_uid: "cv-flash",
            version_state: "STOPPED",
            adaptor_uid: "ca-flash",
            zero_data_retention: true,
            declared_countries: [],
            detected_countries: [],
            name: "flash",
            owner_username: "alice",
            description: "",
            family_id: "glm-5.3-flash",
            model_id: "glm-5.3-flash/alice/flash",
            weight: 1,
            enabled: true,
            pricing: null,
            stats: null,
            available: false,
          },
        ],
      },
    ],
  };
}

test("proxy: OpenAI alias POST /chat/completions routes like /router/query", async () => {
  const seen: string[] = [];
  let receivedModel = "";
  let receivedMaxTokens: unknown = "present";
  const upstream = await startUpstream((req, res) => {
    seen.push(req.url ?? "");
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(data);
      receivedModel = parsed.model;
      receivedMaxTokens = "max_tokens" in parsed ? parsed.max_tokens : "stripped";
      res.setHeader("content-type", "text/event-stream");
      res.end("data: ok\n\n");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "glm-5.3",
          targets: [
            {
              circuit_uid: "c-glm",
              version_uid: "cv-glm",
              adaptor_uid: "ca-glm",
              model_id: "glm-5.3/alice/glm",
            },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "glm-5.3",
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 100,
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      // Routed to the adaptor query endpoint with NO tail (alias paths
      // are not part of the upstream URL), model preserved, max_tokens
      // stripped exactly like /router/query requests.
      assert.deepEqual(seen, ["/api/circuit-adaptors/ca-glm/query"]);
      assert.equal(receivedModel, "glm-5.3");
      assert.equal(receivedMaxTokens, "stripped");
      assert.ok(
        (res.headers.get("content-type") ?? "").startsWith("text/event-stream"),
      );
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: OpenAI alias POST /v1/chat/completions routes too", async () => {
  const seen: string[] = [];
  const upstream = await startUpstream((req, res) => {
    seen.push(req.url ?? "");
    res.end("ok");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "glm-5.3",
          targets: [
            {
              circuit_uid: "c-glm",
              version_uid: "cv-glm",
              adaptor_uid: "ca-glm",
              model_id: "glm-5.3/alice/glm",
            },
          ],
        }),
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/v1/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "glm-5.3",
            messages: [{ role: "user", content: "hi" }],
          }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 200);
      assert.deepEqual(seen, ["/api/circuit-adaptors/ca-glm/query"]);
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: strips client accept header on adaptor-query forwards", async () => {
  // Emulates the live platform: an adaptor that double-wraps its SSE
  // stream when it sees the client's `accept: text/event-stream`.
  const seenAccept: string[] = [];
  const upstream = await startUpstream((req, res) => {
    seenAccept.push(req.headers.accept ?? "(none)");
    const doubled = req.headers.accept === "text/event-stream";
    res.setHeader("content-type", "text/event-stream");
    if (doubled) {
      res.end('data: data: {"choices":[{"delta":{"content":"ACK"}}]}\n\n');
    } else {
      res.end('data: {"choices":[{"delta":{"content":"ACK"}}]}\n\n');
    }
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async () => ({
          model: "glm-5.3",
          targets: [
            {
              circuit_uid: "c-glm",
              version_uid: "cv-glm",
              adaptor_uid: "ca-glm",
              model_id: "glm-5.3/alice/glm",
            },
          ],
        }),
      },
    });

    try {
      // Abacus sends `accept: text/event-stream` — the proxy must strip
      // it so the adaptor's double-wrap bug never fires.
      const res = await fetch(
        `http://localhost:${proxy.port}/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({
            model: "glm-5.3",
            stream: true,
            messages: [{ role: "user", content: "hi" }],
          }),
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
          },
        },
      );
      await res.text();
      // The offending value must not survive the forward; undici
      // substitutes a default `*/*` when accept is missing.
      assert.notEqual(seenAccept[0], "text/event-stream");
      // Non-adaptor pass-throughs keep the client's accept untouched.
      const pass = await fetch(`http://localhost:${proxy.port}/api/test`, {
        headers: { accept: "application/json" },
      });
      await pass.text();
      assert.equal(seenAccept[1], "application/json");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: alias POST with an unknown model returns the 400 error", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.end("ok");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: { resolve: async () => null },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/chat/completions`,
        {
          method: "POST",
          body: JSON.stringify({ model: "nope", messages: [] }),
          headers: { "content-type": "application/json" },
        },
      );
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "unknown_model");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: GET /models answers locally from the catalog", async () => {
  let hits = 0;
  const upstream = await startUpstream((_req, res) => {
    hits += 1;
    res.end("ok");
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      catalog: aliasCatalog(),
    });

    try {
      for (const path of ["/models", "/v1/models"]) {
        const res = await fetch(`http://localhost:${proxy.port}${path}`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          object: string;
          data: Array<{
            id: string;
            name?: string;
            description?: string;
            owned_by?: string;
          }>;
        };
        assert.equal(body.object, "list");
        // The router row first, then its specific circuits under it:
        // badged family, then the pin-target `family/user/model` ids.
        // Dead families are absent (the fixture's second family has
        // no available circuit).
        assert.deepEqual(
          body.data.map((m) => m.id),
          ["glm-5.3 [ Router ]", "glm-5.3/alice/glm"],
        );
        const [routerRow, circuitRow] = body.data;
        assert.equal(routerRow.name, "GLM 5.3");
        assert.match(routerRow.description ?? "", /alice/);
        // Reasoning-capable rows (per the circuit's declared inputs)
        // carry supported_parameters — abacus tags these and offers its
        // effort stepper.
        assert.deepEqual(
          (routerRow as { supported_parameters?: string[] }).supported_parameters,
          ["reasoning"],
        );
        assert.deepEqual(
          (circuitRow as { supported_parameters?: string[] }).supported_parameters,
          ["reasoning"],
        );
        assert.equal(circuitRow.name, "alice/glm");
        assert.match(circuitRow.description ?? "", /bypasses/);
      }
      assert.equal(hits, 0, "no request may reach the upstream");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

test("proxy: a [ Router ]-badged model id routes like the bare family id", async () => {
  // The badge is presentation-only. Routing sees the stripped id; the
  // request body is never touched (the wire stays untouched), so the
  // adaptor sees exactly what the harness sent.
  const resolvedModels: string[] = [];
  const sentModels: string[] = [];
  const upstream = await startUpstream((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(data);
      sentModels.push(parsed.model);
      res.setHeader("content-type", "text/event-stream");
      res.end("data: ok\n\n");
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: `http://localhost:${upstream.port}`,
      getAccessToken: () => "tok",
      refreshToken: async () => false,
      router: {
        resolve: async (model) => {
          resolvedModels.push(model);
          return {
            model,
            targets: [
              {
                circuit_uid: "c-glm",
                version_uid: "cv-glm",
                adaptor_uid: "ca-glm",
                model_id: "glm-5.3/alice/glm",
              },
            ],
          };
        },
      },
    });

    try {
      const res = await fetch(
        `http://localhost:${proxy.port}/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "glm-5.3 [ Router ]", stream: true }),
        },
      );
      assert.equal(res.status, 200);
      // The router resolved the bare family id…
      assert.deepEqual(resolvedModels, ["glm-5.3"]);
      // …and the forwarded body is byte-untouched, badge and all.
      assert.deepEqual(sentModels, ["glm-5.3 [ Router ]"]);

      // The strip is harmless on ids that never carried it, and still
      // removes the original `(Router)` spelling older recents carry.
      assert.equal(stripRouterBadge("glm-5.3"), "glm-5.3");
      assert.equal(
        stripRouterBadge("glm-5.3/novita/glm-5-3"),
        "glm-5.3/novita/glm-5-3",
      );
      assert.equal(stripRouterBadge("glm-5.3 (Router)"), "glm-5.3");
    } finally {
      proxy.close();
    }
  } finally {
    upstream.close();
  }
});

// ---------------------------------------------------------------------------
// Port preference (pinned ports for registered harness providers)
// ---------------------------------------------------------------------------
test("proxy: binds the preferred port when it is free", async () => {
  // Reserve-then-release a port to find one that is free right now.
  const probe = http.createServer((_req, res) => res.end("{}"));
  const probePort = await new Promise<number>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      if (typeof addr === "object" && addr) resolve(addr.port);
      else reject(new Error("no port"));
    });
  });
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const proxy = await startProxy({
    apiBase: "https://api.test",
    port: probePort,
    getAccessToken: () => "t",
    refreshToken: async () => false,
  });
  try {
    assert.equal(proxy.port, probePort);
  } finally {
    proxy.close();
  }
});

test("proxy: a busy preferred port falls back to a random one", async () => {
  const blocker = http.createServer((_req, res) => res.end("{}"));
  const busyPort = await new Promise<number>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", () => {
      const addr = blocker.address();
      if (typeof addr === "object" && addr) resolve(addr.port);
      else reject(new Error("no port"));
    });
  });

  try {
    const proxy = await startProxy({
      apiBase: "https://api.test",
      port: busyPort,
      getAccessToken: () => "t",
      refreshToken: async () => false,
    });
    try {
      assert.notEqual(proxy.port, busyPort);
      assert.ok(proxy.port > 0);
    } finally {
      proxy.close();
    }
  } finally {
    blocker.close();
  }
});

test("proxy: without a preferred port keeps binding a random one", async () => {
  const a = await startProxy({
    apiBase: "https://api.test",
    getAccessToken: () => "t",
    refreshToken: async () => false,
  });
  const b = await startProxy({
    apiBase: "https://api.test",
    getAccessToken: () => "t",
    refreshToken: async () => false,
  });
  try {
    assert.notEqual(a.port, b.port);
  } finally {
    a.close();
    b.close();
  }
});

