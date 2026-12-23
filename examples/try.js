#!/usr/bin/env node
// Try the Action in a minute: no API key, no pull request, no network.
//
//   npm run example
//
// Runs the real run() path from src/index.js on a small example diff. GitHub is replaced by an in-memory fake
// and the model by a STUB that follows a fixed rule. The printed comment is exactly what the Action would post,
// but the finding comes from the stub, so it says nothing about how well a real model reviews code.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { run } from "../src/index.js";

const REPO = "example/demo";
const PR = 1;
const SHA = "c0ffee0000000000000000000000000000000000";
const LLM_BASE = "https://stub-model.invalid/v1";
export const STUB_MODEL = "stub-model-not-a-real-llm";
// Made-up value: it only looks like a secret so that the redaction step has something to remove.
export const FAKE_SECRET = "example-only-not-a-real-password";

/** Files of the example pull request, in the shape the GitHub "list pull request files" API returns. */
export const EXAMPLE_FILES = [
  {
    filename: "src/users.js",
    status: "modified",
    patch: [
      "@@ -1,4 +1,9 @@",
      " import { db } from \"./db.js\";",
      "+",
      "+const dbPassword = \"" + FAKE_SECRET + "\";",
      "+",
      "+export function findUser(name) {",
      "+  return db.query(\"SELECT * FROM users WHERE name = '\" + name + \"'\");",
      "+}",
      " ",
      " export function countUsers() {",
      "-  return db.count(\"users\");",
      "+  return db.count(\"users\", { cache: true });",
    ].join("\n"),
  },
  // Lock files are never sent to the model: this one shows up under "Not reviewed".
  { filename: "package-lock.json", status: "modified", patch: "@@ -1,3 +1,3 @@\n {\n-  \"version\": \"1.0.0\",\n+  \"version\": \"1.0.1\",\n }" },
];

/**
 * Stub model: reports every added line that builds an SQL query by string concatenation. It reads only what the
 * Action really sends (the redacted, line-numbered diff), so its finding goes through the same validation as a
 * real model's would. It is a fixed rule, not a language model.
 */
export function stubModel(userMessage) {
  const findings = [];
  let file = null;
  for (const line of userMessage.split("\n")) {
    const f = /^=== FILE: (.+) ===$/.exec(line);
    if (f) { file = f[1]; continue; }
    const m = /^(\d+): \+.*\b(SELECT|INSERT|UPDATE|DELETE)\b.*["'] \+ \w/.exec(line);
    if (m && file) {
      findings.push({ file, line: Number(m[1]), severity: "high", confidence: "high", message: "SQL query is built by string concatenation from the name argument: SQL injection. Use a parameterized query." });
    }
  }
  return JSON.stringify({ result: "ok", analysis: "stub rule", summary: "One SQL injection risk in the new lookup function.", findings });
}

/** In-memory GitHub and model endpoint. Any other address throws: the example never touches the network. */
function fakeFetch(sent) {
  const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  return async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    if (u === `${LLM_BASE}/chat/completions` && method === "POST") {
      const body = JSON.parse(init.body);
      sent.user = body.messages[1].content;
      return reply({ choices: [{ message: { content: stubModel(sent.user) } }], usage: { prompt_tokens: 0, completion_tokens: 0 } });
    }
    if (u.startsWith(`https://api.github.invalid/repos/${REPO}/pulls/${PR}/files`)) return reply(EXAMPLE_FILES);
    if (u.startsWith(`https://api.github.invalid/repos/${REPO}/issues/${PR}/comments`) && method === "GET") return reply([]);
    throw new Error(`example: unexpected request ${method} ${u}`);
  };
}

const BANNER = [
  "=".repeat(72),
  "EXAMPLE RUN WITH A STUB MODEL - NOT A REAL LLM",
  "The finding below comes from a fixed rule in examples/try.js. It shows how the",
  "Action redacts, skips, validates and renders. It says NOTHING about the review",
  "quality of a real model. No API key, no pull request, no network were used.",
  "=".repeat(72),
];

/** @returns {Promise<{outcome: string, body: string, sentToModel: string, text: string}>} */
export async function example() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aipr-example-"));
  try {
    const eventPath = path.join(dir, "event.json");
    fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: PR, title: "Add user lookup", head: { sha: SHA } } }));
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: REPO,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_API_URL: "https://api.github.invalid",
      "INPUT_API-KEY": "stub-key-not-real",
      "INPUT_BASE-URL": LLM_BASE,
      INPUT_MODEL: STUB_MODEL,
      "INPUT_GITHUB-TOKEN": "stub-token-not-real",
      "INPUT_DRY-RUN": "true",
    };
    const sent = {};
    const r = await run({ env, fetchImpl: fakeFetch(sent), log: { log() {} } });
    if (r.outcome !== "dry_run") throw new Error(`example: unexpected outcome ${r.outcome}`);
    const secretSent = (sent.user ?? "").includes(FAKE_SECRET);
    const text = [
      ...BANNER,
      "",
      r.body,
      "",
      "-".repeat(72),
      `Made-up secret in the diff reached the model: ${secretSent ? "YES (bug)" : "no, it was redacted"}`,
      "Try your own diff: edit EXAMPLE_FILES in examples/try.js and run again.",
    ].join("\n");
    return { outcome: r.outcome, body: r.body, sentToModel: sent.user ?? "", text };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Belt and braces: the global fetch is never needed here.
  globalThis.fetch = () => { throw new Error("example: network is disabled"); };
  example().then(
    (r) => { console.log(r.text); },
    (e) => { console.error(`example failed: ${e?.name ?? "Error"}`); process.exitCode = 1; },
  );
}
