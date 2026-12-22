/**
 * Tests for proxy.ts: start a real proxy + mock upstream, verify forwarding,
 * auth injection, streaming, and 401 refresh.
 *
 * @module
 */

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";

import { startProxy } from "../src/proxy.js";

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
