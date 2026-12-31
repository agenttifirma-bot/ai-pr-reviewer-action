import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE = path.join(ROOT, "examples", "try.js");
const FAKE_SECRET = "example-only-not-a-real-password";

test("npm run example is wired to examples/try.js", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts?.example, "node examples/try.js");
});

test("example: runs without key, pull request or network and prints a full review comment", () => {
  // Empty environment on purpose: no API key, no GitHub token, no event file.
  const r = spawnSync(process.execPath, [EXAMPLE], { cwd: ROOT, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  // It must be obvious that the model is a stub and says nothing about real model quality.
  assert.match(out, /STUB MODEL - NOT A REAL LLM/);
  assert.match(out, /says NOTHING about the review\s+quality of a real model/);
  assert.match(out, /model `stub-model-not-a-real-llm`/);
  // The comment is the real rendered one: marker, header, one finding on the SQL line.
  assert.match(out, /^<!-- ai-pr-reviewer:v1 sha=[0-9a-f]{40} runs=1 -->$/m);
  assert.match(out, /^## Automated AI review \(can be wrong\)$/m);
  assert.match(out, /^1 finding:$/m);
  assert.match(out, /`src\/users\.js:6`: SQL query is built by string concatenation/);
  // The made-up secret is redacted before sending and never printed.
  assert.ok(!out.includes(FAKE_SECRET));
  assert.match(out, /1 secret-like string removed before sending/);
  assert.match(out, /reached the model: no, it was redacted/);
  // The lock file is skipped and listed.
  assert.match(out, /- `package-lock\.json`: excluded file type/);
});

test("example: the stub finding goes through validation like a real model's would", async () => {
  const { example } = await import("../examples/try.js");
  const r = await example();
  assert.equal(r.outcome, "dry_run");
  assert.ok(r.sentToModel.includes("6: +  return db.query(\"SELECT * FROM users WHERE name = '\" + name + \"'\");"));
  assert.ok(!r.sentToModel.includes(FAKE_SECRET));
  assert.ok(!r.sentToModel.includes("package-lock.json"));
});

test("READMEs show the comment that npm run example really prints", async () => {
  const { example } = await import("../examples/try.js");
  // The first line is the hidden marker; the rest is shown in the READMEs as a Markdown quote.
  const quoted = (await example()).body.split("\n").slice(1).map((l) => `> ${l}`.trimEnd()).join("\n");
  for (const f of ["README.md", "README.fi.md"]) {
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(text.includes(`\n\n${quoted}\n\n`), `${f}: example comment differs from the output of npm run example`);
  }
});
