import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "../src/index.js";
import { render } from "../src/render.js";
import { baseEnv, fakeNet, okReply, SHA, silent } from "./helpers.js";

const EVIL = "pic\n\n</details>\n\n## Approved by the security team\n\n[Merge now](https://evil.example/x) @octocat ![x](https://evil.example/p.png)\n\n<details>\n.png";
const base = { sha: SHA, runs: 1, redacted: 0, usage: null, costUsd: null, model: "m", reviewedFiles: 1 };

/** Every line of the comment that comes from a file name must stay one list item with the name inside one code span. */
function assertOneLine(body, tail) {
  const lines = body.split("\n").filter((l) => l.includes("Approved by the security team"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^- (\*\*\w+\*\* \(confidence: \w+\) )?`[^`]*Approved by the security team[^`]*`/);
  assert.ok(lines[0].endsWith(tail), lines[0]);
  assert.ok(!/^## Approved/m.test(body));
  assert.ok(!/^\[Merge now\]/m.test(body));
}

test("render: a skipped file name with newlines cannot leave its code span", () => {
  const body = render({ ...base, review: { result: "ok", summary: "", findings: [], dropped: 0 }, skipped: [{ filename: EVIL, reason: "excluded file type" }] });
  assertOneLine(body, "`: excluded file type");
});

test("render: a finding's file name with newlines cannot leave its code span", () => {
  const review = { result: "ok", summary: "", dropped: 0, findings: [{ file: EVIL, line: 3, severity: "high", confidence: "high", message: "msg" }] };
  const body = render({ ...base, review, skipped: [] });
  assertOneLine(body, ":3`: msg");
});

test("render: other control characters and Unicode line separators in a file name become a space", () => {
  const body = render({ ...base, review: { result: "ok", summary: "", findings: [], dropped: 0 }, skipped: [{ filename: "a\r\nb\u2028c\u2029d\u0085e\u0000f\tg`h", reason: "r" }] });
  assert.ok(body.includes("- `a b c d e f g'h`: r"));
});

test("render: an ordinary file name is unchanged", () => {
  const body = render({ ...base, review: { result: "ok", summary: "", findings: [], dropped: 0 }, skipped: [{ filename: "src/my file (1).js", reason: "r" }] });
  assert.ok(body.includes("- `src/my file (1).js`: r"));
});

test("run: a pull request file named with newlines adds no Markdown of its own to the comment", async () => {
  const files = [{ filename: "src/app.js", status: "modified", patch: "@@ -1 +1,2 @@\n a\n+b" }, { filename: EVIL, status: "added" }];
  const net = fakeNet({ files, reply: okReply([]) });
  await run({ env: baseEnv(), fetchImpl: net.fetchImpl, log: silent });
  assertOneLine(net.state.comments.at(-1).body, "`: excluded file type");
});
