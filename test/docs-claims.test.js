import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { OWN_BOT_LOGIN } from "../src/github.js";

// Claims in the docs that a reader can check against the code. Each test fails when a doc drifts from master.
const root = new URL("../", import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), "utf8");
const readmes = ["README.md", "README.fi.md"].filter((p) => fs.existsSync(new URL(p, root)));

test("READMEs do not hard-code a test count that goes stale with every change", () => {
  for (const p of readmes) {
    const t = read(p);
    assert.doesNotMatch(t, /\b\d+ tests\b|\bTestejä on \d+/, p);
    assert.doesNotMatch(t, /`todo`/, `${p}: no test is marked todo any more`);
  }
});

test("SECURITY.md uses function names, not line numbers, and every named function exists", () => {
  const sec = read("SECURITY.md");
  assert.doesNotMatch(sec, /\.(js|ya?ml):\d/, "line-number reference");
  const refs = [...sec.matchAll(/`((?:src|test|examples)\/[\w./-]+|action\.yml): ([\w-]+(?:, [\w-]+)*)`/g)];
  assert.ok(refs.length >= 20, `only ${refs.length} references found`);
  for (const [, file, names] of refs) {
    const text = read(file);
    for (const name of names.split(", ")) {
      const esc = name.replace(/[-]/g, "\\-");
      const re = file.startsWith("src/")
        ? new RegExp(`(?:function|const|class|async)\\s+${esc}\\b`)
        : new RegExp(`(?:^|[^\\w-])${esc}(?:[^\\w-]|$)`, "m");
      assert.match(text, re, `${file}: ${name}`);
    }
  }
});

test("SECURITY.md describes the run-marker rule that the code enforces", () => {
  const sec = read("SECURITY.md");
  assert.ok(sec.includes(`\`${OWN_BOT_LOGIN}\``), "names the only trusted account");
  assert.doesNotMatch(sec, /trusted from any bot account/i);
});

test("action.yml description says the diff is sent to the model, not that PR code is never read", () => {
  const desc = read("action.yml").match(/^description:\s*"(.*)"\s*$/m)[1];
  assert.doesNotMatch(desc, /never reads/i);
  assert.match(desc, /sends the PR diff/i);
  assert.match(desc, /no checkout/i);
});

test("README 'In short' says the PR title and file names are sent unredacted", () => {
  assert.match(read("README.md"), /\*\*In short:\*\*[^\n]*title and the file names are sent too and are not redacted/);
  if (readmes.includes("README.fi.md")) {
    assert.match(read("README.fi.md"), /\*\*Lyhyesti:\*\*[^\n]*otsikko ja tiedostonimet lähtevät, eikä niitä siivota/);
  }
});

test("README module tables list exactly the files in src/", () => {
  const files = fs.readdirSync(new URL("src/", root)).map((f) => `src/${f}`).sort();
  for (const p of readmes) {
    const listed = [...read(p).matchAll(/^\| \[`(src\/[\w.-]+)`\]\(\1\) \|/gm)].map((m) => m[1]).sort();
    assert.deepEqual(listed, files, p);
  }
});
