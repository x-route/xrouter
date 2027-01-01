import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatReasoningParams,
  readReasoningParams,
} from "../src/reasoning.js";

test("readReasoningParams extracts the effort level", () => {
  const body = Buffer.from(
    JSON.stringify({ model: "glm-5.3", messages: [], reasoning_effort: "high" }),
  );
  assert.deepEqual(readReasoningParams(body), { effort: "high" });
});

test("readReasoningParams extracts z-ai thinking and enable_thinking", () => {
  const body = Buffer.from(
    JSON.stringify({ thinking: { type: "enabled" }, enable_thinking: true }),
  );
  const params = readReasoningParams(body);
  assert.deepEqual(params, { thinking: { type: "enabled" }, enable_thinking: true });
});

test("readReasoningParams returns null when nothing recognized", () => {
  const body = Buffer.from(JSON.stringify({ model: "x", messages: [], temperature: 0.7 }));
  assert.equal(readReasoningParams(body), null);
});

test("readReasoningParams never throws on garbage or empties", () => {
  assert.equal(readReasoningParams(null), null);
  assert.equal(readReasoningParams(Buffer.alloc(0)), null);
  assert.equal(readReasoningParams(Buffer.from("not json")), null);
  assert.equal(readReasoningParams(Buffer.from("[1,2,3]")), null);
  assert.equal(readReasoningParams(Buffer.from('"a string"')), null);
});

test("readReasoningParams ignores non-string effort values", () => {
  const body = Buffer.from(JSON.stringify({ reasoning_effort: 3 }));
  assert.equal(readReasoningParams(body), null);
});

test("formatReasoningParams renders single and combined receipts", () => {
  assert.equal(formatReasoningParams({ effort: "high" }), "effort=high");
  assert.equal(
    formatReasoningParams({ thinking: { type: "enabled" } }),
    'thinking={"type":"enabled"}',
  );
  assert.equal(
    formatReasoningParams({ effort: "low" }),
    "effort=low",
  );
  assert.equal(formatReasoningParams(null), null);
});
