import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RESPONSE_BYTES } from "../src/limits.js";
import { chat, LLMError } from "../src/llm.js";

const CHUNK = 64 * 1024;
const SAFETY_BYTES = 20 * 1024 * 1024; // the fake stream ends here so a broken reader cannot hang the suite

/** A response body that keeps producing data; counts how many bytes the reader pulled. */
function endlessResponse() {
  const stats = { pulled: 0, cancelled: false };
  const body = new ReadableStream({
    pull(ctl) {
      if (stats.pulled >= SAFETY_BYTES) { ctl.close(); return; }
      stats.pulled += CHUNK;
      ctl.enqueue(new Uint8Array(CHUNK).fill(0x78));
    },
    cancel() { stats.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stats, response: new Response(body, { status: 200, headers: { "content-type": "application/json" } }) };
}

const args = (fetchImpl) => ({ baseUrl: "https://llm.example/v1", apiKey: "k", model: "m", system: "S", user: "U", maxOutputTokens: 10, timeoutMs: 5000, fetchImpl });

test("an oversized reply is cut while it is read, not after the whole body is in memory", async () => {
  const { stats, response } = endlessResponse();
  await assert.rejects(chat(args(async () => response)), (e) => e instanceof LLMError && e.code === "llm_response_too_large");
  assert.ok(stats.pulled <= MAX_RESPONSE_BYTES + 2 * CHUNK, `read ${stats.pulled} bytes, limit ${MAX_RESPONSE_BYTES}`);
  assert.equal(stats.cancelled, true, "the body stream is cancelled after the limit");
});

test("a reply of exactly the limit is still accepted", async () => {
  const content = "y".repeat(MAX_RESPONSE_BYTES - JSON.stringify({ choices: [{ message: { content: "" } }] }).length);
  const text = JSON.stringify({ choices: [{ message: { content } }] });
  assert.equal(Buffer.byteLength(text), MAX_RESPONSE_BYTES);
  const r = await chat(args(async () => new Response(text, { status: 200 })));
  assert.equal(r.content.length, content.length);
});

test("an HTTP error body is never read", async () => {
  const { stats, response } = endlessResponse();
  const res = new Response(response.body, { status: 400 });
  await assert.rejects(chat(args(async () => res)), (e) => e.code === "llm_http_400");
  assert.equal(stats.pulled, 0);
});
