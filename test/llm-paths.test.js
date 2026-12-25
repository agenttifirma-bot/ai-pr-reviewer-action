import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RESPONSE_BYTES } from "../src/limits.js";
import { chat, LLMError } from "../src/llm.js";

const args = (fetchImpl, over = {}) => ({ baseUrl: "https://llm.example/v1", apiKey: "k", model: "m", system: "S", user: "U", maxOutputTokens: 10, timeoutMs: 5000, fetchImpl, ...over });
const reply = (data) => async () => new Response(JSON.stringify(data), { status: 200 });
const code = (c) => (e) => e instanceof LLMError && e.code === c && e.message === c;

test("a fetch that throws becomes llm_network and leaks no detail", async () => {
  await assert.rejects(chat(args(async () => { throw new Error("SECRET-detail"); })), (e) => code("llm_network")(e) && !String(e.message).includes("SECRET"));
});

test("an invalid base URL is rejected before any request is made", async () => {
  let called = false;
  await assert.rejects(chat(args(async () => { called = true; }, { baseUrl: "not a url" })), code("llm_bad_base_url"));
  await assert.rejects(chat(args(async () => { called = true; }, { baseUrl: "http://llm.example/v1" })), code("llm_base_url_must_be_https"));
  assert.equal(called, false);
});

test("a response without a body is treated as bad JSON", async () => {
  const res = { ok: true, status: 200, body: null };
  await assert.rejects(chat(args(async () => res)), code("llm_bad_json"));
});

test("a fetch aborted by the timeout while waiting becomes llm_timeout", async () => {
  const slow = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await assert.rejects(chat(args(slow, { timeoutMs: 20 })), code("llm_timeout"));
});

test("replies with a missing or wrongly shaped message are llm_empty_reply", async () => {
  const bodies = [
    {},
    { choices: [] },
    { choices: [{}] },
    { choices: [{ message: {} }] },
    { choices: [{ message: { content: null } }] },
    { choices: [{ message: { content: 42 } }] },
    { choices: [{ message: { content: ["x"] } }] },
    null,
  ];
  for (const b of bodies) {
    await assert.rejects(chat(args(reply(b))), code("llm_empty_reply"), JSON.stringify(b));
  }
});

test("usage is reported only when both token counts are finite numbers", async () => {
  const msg = { choices: [{ message: { content: "hi" } }] };
  const usageOf = async (usage) => (await chat(args(reply({ ...msg, usage })))).usage;
  assert.deepEqual(await usageOf({ prompt_tokens: 3, completion_tokens: 0 }), { input: 3, output: 0 });
  assert.equal(await usageOf({ prompt_tokens: 3 }), null);
  assert.equal(await usageOf({ completion_tokens: 3 }), null);
  assert.equal(await usageOf({ prompt_tokens: "3", completion_tokens: "5" }), null);
  assert.equal(await usageOf({ prompt_tokens: NaN, completion_tokens: 5 }), null);
  assert.equal(await usageOf({ prompt_tokens: 1, completion_tokens: null }), null);
  assert.equal(await usageOf(null), null);
});

test("the request goes to the trimmed base URL with a bearer key and no redirect following", async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] })); };
  await chat(args(fetchImpl, { baseUrl: "https://llm.example/v1///" }));
  assert.equal(seen.url, "https://llm.example/v1/chat/completions");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.redirect, "error");
  assert.equal(seen.init.headers.authorization, "Bearer k");
  assert.equal(seen.init.headers["content-type"], "application/json");
  const body = JSON.parse(seen.init.body);
  assert.deepEqual(body.messages, [{ role: "system", content: "S" }, { role: "user", content: "U" }]);
  assert.equal(body.model, "m");
});

test("an oversized reply is still llm_response_too_large when cancelling the stream fails", async () => {
  const chunk = new Uint8Array(MAX_RESPONSE_BYTES + 1).fill(0x78);
  const body = new ReadableStream({
    start(ctl) { ctl.enqueue(chunk); },
    cancel() { throw new Error("cancel failed"); },
  });
  await assert.rejects(chat(args(async () => new Response(body, { status: 200 }))), code("llm_response_too_large"));
});

test("a signal aborted by the size limit stops the request", async () => {
  let signal;
  const body = new ReadableStream({ start(ctl) { ctl.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1)); } });
  const fetchImpl = async (url, init) => { signal = init.signal; return new Response(body, { status: 200 }); };
  await assert.rejects(chat(args(fetchImpl)), code("llm_response_too_large"));
  assert.equal(signal.aborted, true);
});
