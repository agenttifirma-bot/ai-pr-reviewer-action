import assert from "node:assert/strict";
import test from "node:test";
import { errorHint, main } from "../src/index.js";
import { marker } from "../src/render.js";
import { baseEnv, fakeNet, SHA2 } from "./helpers.js";

async function runMain(fetchImpl, env) {
  const orig = globalThis.fetch;
  const origLog = console.log;
  const lines = [];
  globalThis.fetch = fetchImpl;
  console.log = (m) => lines.push(String(m));
  try {
    return { code: await main(env), lines };
  } finally {
    globalThis.fetch = orig;
    console.log = origLog;
  }
}

const KEY = "test-key-not-real";

test("main: an LLM HTTP 400 names the code, a fixed hint and the runs left, without key, address or body", async () => {
  const net = fakeNet({ reply: "BODY-SHOULD-NOT-APPEAR", llmStatus: 400 });
  const { code, lines } = await runMain(net.fetchImpl, baseEnv());
  assert.equal(code, 0);
  const all = lines.join("\n");
  assert.ok(lines.includes("::warning::ai-pr-reviewer: llm_http_400 (the endpoint rejected the request: check the model name and the token limits); no review posted"), all);
  assert.ok(lines.includes("::notice::ai-pr-reviewer: this failed run still counts toward max-runs-per-pr: 1 of 5 used, 4 left."), all);
  for (const leak of [KEY, "llm.example", "BODY-SHOULD-NOT-APPEAR"]) assert.ok(!all.includes(leak), leak);
});

test("main: the runs-left notice follows the stored count and max-runs-per-pr", async () => {
  const prev = { id: 5, body: `${marker(SHA2, 2)}\nold review`, user: { type: "Bot", login: "github-actions[bot]" } };
  const net = fakeNet({ comments: [prev], llmStatus: 401 });
  const { lines } = await runMain(net.fetchImpl, baseEnv({ "INPUT_MAX-RUNS-PER-PR": "3" }));
  assert.ok(lines.some((l) => l.startsWith("::warning::ai-pr-reviewer: llm_http_401 (") && l.includes("api-key")));
  assert.ok(lines.includes("::notice::ai-pr-reviewer: this failed run still counts toward max-runs-per-pr: 3 of 3 used, 0 left."));
});

test("main: a failure before the run is reserved does not claim a run was used", async () => {
  const failing = async () => new Response("{}", { status: 403 });
  const { lines } = await runMain(failing, baseEnv());
  assert.ok(lines.some((l) => l.includes("github_http_403 (")));
  assert.ok(!lines.some((l) => l.includes("max-runs-per-pr")));
});

test("main: dry-run reserves nothing, so a failed dry run does not claim a run was used", async () => {
  const net = fakeNet({ llmStatus: 500 });
  const { lines } = await runMain(net.fetchImpl, baseEnv({ "INPUT_DRY-RUN": "true" }));
  assert.ok(lines.some((l) => l.includes("llm_http_500 (the model provider had a server error")));
  assert.ok(!lines.some((l) => l.includes("max-runs-per-pr")));
});

test("errorHint: fixed text for known codes, empty for unknown ones", () => {
  assert.match(errorHint("llm_http_401"), /api-key/);
  assert.match(errorHint("llm_http_503"), /server error/);
  assert.match(errorHint("llm_response_too_large"), /200000 bytes/);
  assert.equal(errorHint("llm_http_418"), "");
  assert.equal(errorHint("unexpected_error"), "");
  assert.equal(errorHint(undefined), "");
});
