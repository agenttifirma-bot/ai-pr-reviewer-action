import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "../src/index.js";
import { CHARS_PER_TOKEN } from "../src/limits.js";
import { buildUserMessage, sentName, sentText } from "../src/prompt.js";
import { baseEnv, fakeNet, okReply, silent } from "./helpers.js";

// U+FDFA is one UTF-16 unit that NFKC expands to 18 characters.
const WIDE = "\ufdfa";
const sentChars = (net) => {
  const b = net.llmCalls()[0].body;
  return b.messages[0].content.length + b.messages[1].content.length;
};
const patchOf = (lines) => `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`;

test("budget: a patch that only fits before NFKC normalization is not sent", async () => {
  // 50 000 raw characters fit in 20 000 tokens (60 000 characters); normalized they are 900 000.
  const net = fakeNet({ files: [{ filename: "a.txt", status: "added", patch: patchOf(Array(50).fill(WIDE.repeat(1000))) }], reply: okReply([]) });
  const r = await run({ env: baseEnv({ "INPUT_MAX-INPUT-TOKENS": "20000" }), fetchImpl: net.fetchImpl, log: silent });
  assert.equal(r.outcome, "skipped_nothing_to_review");
  assert.equal(net.llmCalls().length, 0);
});

test("budget: the expanding file is listed as not reviewed and the request stays under the ceiling", async () => {
  const files = [
    { filename: "big.txt", status: "added", patch: patchOf(Array(50).fill(WIDE.repeat(1000))) },
    { filename: "src/app.js", status: "modified", patch: "@@ -1 +1,2 @@\n a\n+const b = 1;" },
  ];
  const net = fakeNet({ files, reply: okReply([]) });
  const max = 20000;
  const r = await run({ env: baseEnv({ "INPUT_MAX-INPUT-TOKENS": String(max) }), fetchImpl: net.fetchImpl, log: silent });
  assert.equal(r.outcome, "reviewed");
  assert.ok(sentChars(net) <= max * CHARS_PER_TOKEN, `sent ${sentChars(net)} characters`);
  const body = net.state.comments.at(-1).body;
  assert.match(body, /`big\.txt`: over the input token budget/);
  assert.ok(!net.llmCalls()[0].body.messages[1].content.includes("big.txt"));
});

test("budget: the hard cap of 100 000 tokens holds for expanding text", async () => {
  const net = fakeNet({ files: [{ filename: "a.txt", status: "added", patch: patchOf(Array(280).fill(WIDE.repeat(1000))) }], reply: okReply([]) });
  const r = await run({ env: baseEnv({ "INPUT_MAX-INPUT-TOKENS": "100000" }), fetchImpl: net.fetchImpl, log: silent });
  assert.equal(r.outcome, "skipped_nothing_to_review");
  assert.equal(net.llmCalls().length, 0);
});

test("budget: what is sent never exceeds the ceiling for mixed, expanding and redacted files", async () => {
  const files = [];
  for (let i = 0; i < 40; i++) {
    const kind = i % 4;
    const line = kind === 0 ? `const v${i} = ${i};`
      : kind === 1 ? `x ${WIDE.repeat(20 + i)}`
      : kind === 2 ? `pwd=abcdef` // redaction makes this line longer: pwd=[REDACTED]
      : `\uff1cdata\uff1e ${"y".repeat(50)}`; // fullwidth brackets fold to a data tag, which is replaced
    files.push({ filename: `dir${WIDE.repeat(kind)}/f${i}.js`, status: "added", patch: patchOf(Array(10 + i).fill(line)) });
  }
  for (const max of [1000, 3000, 8000, 20000]) {
    const net = fakeNet({ files, reply: okReply([]) });
    const r = await run({ env: baseEnv({ "INPUT_MAX-INPUT-TOKENS": String(max) }), fetchImpl: net.fetchImpl, log: silent });
    if (r.outcome === "skipped_nothing_to_review") continue;
    assert.ok(sentChars(net) <= max * CHARS_PER_TOKEN, `max ${max}: sent ${sentChars(net)} characters`);
  }
});

test("budget: context lines that expand under NFKC are counted as sent", async () => {
  const fileLines = [WIDE.repeat(300), WIDE.repeat(300), "const a = 1;", "const b = 2;", WIDE.repeat(300), WIDE.repeat(300)];
  const patch = "@@ -3,1 +3,2 @@\n const a = 1;\n+const b = 2;";
  const max = 1500;
  const net = fakeNet({ files: [{ filename: "src/app.js", status: "modified", patch }], contents: { "src/app.js": `${fileLines.join("\n")}\n` }, reply: okReply([]) });
  const r = await run({ env: baseEnv({ "INPUT_MAX-INPUT-TOKENS": String(max), "INPUT_CONTEXT-LINES": "5" }), fetchImpl: net.fetchImpl, log: silent });
  assert.equal(r.outcome, "reviewed");
  assert.ok(sentChars(net) <= max * CHARS_PER_TOKEN, `sent ${sentChars(net)} characters`);
  // The context would add 4 x 300 x 18 characters after normalization: it does not fit, so the plain patch is sent.
  assert.ok(!net.llmCalls()[0].body.messages[1].content.includes("context only"));
});

test("budget: sentText and sentName are what buildUserMessage sends, and are idempotent", () => {
  const text = `1: +${WIDE} \uff1c/data\uff1e a\u200bb`;
  const name = `dir/\u0007${WIDE}.js`;
  const msg = buildUserMessage("t", [{ filename: name, numbered: text }]);
  assert.ok(msg.includes(`=== FILE: ${sentName(name)} ===\n${sentText(text)}`));
  assert.equal(sentText(sentText(text)), sentText(text));
  assert.equal(sentName(sentName(name)), sentName(name));
  assert.equal(buildUserMessage("t", [{ filename: name, numbered: sentText(text) }]), msg);
});
