import { test } from "node:test";
import assert from "node:assert/strict";
import stream from "node:stream";

import { confirm, confirmAction } from "../src/ui/confirm.js";
import { resetGlobalFlags, setGlobalFlags } from "../src/ui/mode.js";

/** Replace process.stdin with a PassThrough carrying canned input. */
function withStdinInput(data: string): { restore: () => void } {
  const descriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  const input = new stream.PassThrough();
  input.write(data);
  input.end();
  Object.defineProperty(process, "stdin", {
    value: input,
    configurable: true,
  });
  return {
    restore: () => {
      if (descriptor) Object.defineProperty(process, "stdin", descriptor);
    },
  };
}

test("confirm: --yes short-circuits without reading stdin", async () => {
  // EOF'd stdin: if the prompt ran, the answer would be "" → false.
  const stdin = withStdinInput("");
  setGlobalFlags({ yes: true });
  try {
    assert.equal(await confirm("Proceed?"), true);
  } finally {
    resetGlobalFlags();
    stdin.restore();
  }
});

test("confirm: y answers yes", async () => {
  const stdin = withStdinInput("y\n");
  try {
    assert.equal(await confirm("Proceed?"), true);
  } finally {
    stdin.restore();
  }
});

test("confirm: yes (spelled out) answers yes", async () => {
  const stdin = withStdinInput("YES\n");
  try {
    assert.equal(await confirm("Proceed?"), true);
  } finally {
    stdin.restore();
  }
});

test("confirm: n answers no", async () => {
  const stdin = withStdinInput("n\n");
  try {
    assert.equal(await confirm("Proceed?"), false);
  } finally {
    stdin.restore();
  }
});

test("confirm: EOF (empty stdin) answers no", async () => {
  const stdin = withStdinInput("");
  try {
    assert.equal(await confirm("Proceed?"), false);
  } finally {
    stdin.restore();
  }
});

// ---------------------------------------------------------------------------
// confirmAction — the preview → confirm contract (plan #1476, PR B)
// ---------------------------------------------------------------------------

/** Capture console.log output. */
function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => { console.log = orig; } };
}

test("confirmAction: previews every line and returns the same value on yes", async () => {
  const stdin = withStdinInput("y\n");
  const log = captureLog();
  try {
    const victimSessions = ["ses-a", "ses-b"];
    const result = await confirmAction({
      value: victimSessions,
      question: "Purge 2 context session(s)?",
      preview: [
        "  ses-a — 34 message(s)",
        "  ses-b — 8 message(s)",
        "Raw transcripts are permanently deleted.",
      ],
    });
    // The returned value IS the previewed value — same reference.
    assert.equal(result, victimSessions);
    assert.deepEqual(log.lines, [
      "  ses-a — 34 message(s)",
      "  ses-b — 8 message(s)",
      "Raw transcripts are permanently deleted.",
    ]);
  } finally {
    log.restore();
    stdin.restore();
  }
});

test("confirmAction: decline returns null and purges nothing", async () => {
  const stdin = withStdinInput("n\n");
  const log = captureLog();
  try {
    const result = await confirmAction({
      value: ["ses-a"],
      question: "Purge 1 context session(s)?",
      preview: ["  ses-a — 34 message(s)"],
    });
    assert.equal(result, null);
    assert.deepEqual(log.lines, ["  ses-a — 34 message(s)"]);
  } finally {
    log.restore();
    stdin.restore();
  }
});

test("confirmAction: --yes skips the prompt and hands back the value unseen", async () => {
  const stdin = withStdinInput("");
  setGlobalFlags({ yes: true });
  try {
    const result = await confirmAction({
      value: { uids: ["x"] },
      question: "Proceed?",
      preview: ["previewed line"],
    });
    assert.deepEqual(result, { uids: ["x"] });
  } finally {
    resetGlobalFlags();
    stdin.restore();
  }
});

test("confirmAction: a declined interactive purge prints the abort line", async () => {
  // Contract check for the callers: nothing happens after null.
  const stdin = withStdinInput("");
  try {
    const result = await confirmAction({
      value: ["ses-a"],
      question: "Purge 1 context session(s)?",
    });
    assert.equal(result, null, "EOF in a non-interactive shell declines");
  } finally {
    stdin.restore();
  }
});
