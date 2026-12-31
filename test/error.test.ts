/**
 * Tests for the ErrorNotice component (src/ui/error.ts).
 *
 * @module
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  renderErrorNotice,
  printErrorNotice,
  type ErrorNotice,
} from "../src/ui/error.js";

const NOTICE: ErrorNotice = {
  title: "Rate limited",
  detail: "The platform is throttling requests from this connection.",
  hints: [
    "Wait a few minutes, then run `xrouter models list --refresh`.",
    "Light CLI use makes no API calls.",
  ],
  status: 429,
};

/** A stream stub whose color resolution we control by env. */
function fakeStream(): NodeJS.WriteStream {
  const stream = {
    isTTY: undefined,
  } as unknown as NodeJS.WriteStream;
  return stream;
}

test("renders the titled first line with the HTTP status folded in", () => {
  const out = renderErrorNotice(NOTICE);
  const first = out.split("\n")[0];
  assert.ok(first.startsWith("✖ xrouter — Rate limited (HTTP 429)"), first);
});

test("detail renders as its own unstyled line after the title", () => {
  const out = renderErrorNotice(NOTICE);
  const lines = out.split("\n");
  assert.equal(lines[1], NOTICE.detail);
});

test("every hint renders as a →-prefixed line", () => {
  const out = renderErrorNotice(NOTICE);
  const lines = out.split("\n");
  for (const [index, hint] of (NOTICE.hints ?? []).entries()) {
    assert.ok(lines[2 + index].endsWith(hint), lines[2 + index]);
    assert.ok(lines[2 + index].startsWith("→"), lines[2 + index]);
  }
  assert.equal(lines.length, 2 + (NOTICE.hints?.length ?? 0));
});

test("omitting status and hints renders a compact notice", () => {
  const out = renderErrorNotice({ title: "Backend down", detail: "Try later." });
  const lines = out.split("\n");
  assert.equal(lines[0], "✖ xrouter — Backend down");
  assert.equal(lines[1], "Try later.");
  assert.equal(lines.length, 2);
});

test("colorless streams render zero ANSI escapes", () => {
  const saved = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  try {
    const out = renderErrorNotice(NOTICE);
    assert.ok(!out.includes("\u001b"), "must not contain ANSI when NO_COLOR");
    assert.equal(
      out.split("\n")[0],
      "✖ xrouter — Rate limited (HTTP 429)",
    );
  } finally {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
  }
});

test("streams honoring color render red title and dim hints", () => {
  const savedNc = process.env.NO_COLOR;
  const savedFc = process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
  process.env.FORCE_COLOR = "1";
  try {
    const out = renderErrorNotice(NOTICE, { stream: fakeStream() });
    const lines = out.split("\n");
    assert.ok(lines[0].includes("\u001b[31m"), "red on the title");
    assert.ok(lines[0].endsWith("\u001b[0m"), "reset at end of title");
    assert.ok(lines[2].includes("\u001b[2m"), "dim on first hint");
  } finally {
    if (savedNc === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = savedNc;
    if (savedFc === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = savedFc;
  }
});

test("printErrorNotice writes to stderr only", () => {
  const savedErrWrite = process.stderr.write.bind(process.stderr);
  const savedOutWrite = process.stdout.write.bind(process.stdout);
  let stderrText = "";
  let stdoutCalls = 0;
  (process.stderr as unknown as { write: unknown }).write = ((chunk: string | Uint8Array) => {
    stderrText += chunk;
    return true;
  }) as typeof process.stderr.write;
  (process.stdout as unknown as { write: unknown }).write = (() => {
    stdoutCalls += 1;
    return true;
  }) as typeof process.stdout.write;
  try {
    printErrorNotice(NOTICE);
    assert.ok(stderrText.startsWith("✖ xrouter —"), "notice lands on stderr");
    assert.ok(stderrText.endsWith("\n"), "trailing newline");
    assert.equal(stdoutCalls, 0, "stdout untouched");
  } finally {
    (process.stderr as unknown as { write: unknown }).write = savedErrWrite;
    (process.stdout as unknown as { write: unknown }).write = savedOutWrite;
  }
});

test("the stream option is honored for rendering (headless parity)", () => {
  const headless = renderErrorNotice(NOTICE, { stream: fakeStream() });
  assert.ok(headless.includes("Rate limited (HTTP 429)"));
  assert.ok(!headless.includes("callback"), "render is data, not a thunk");
});
