import assert from "node:assert/strict";
import test from "node:test";
import { redact } from "../src/redact.js";

// Every value here is made up and assembled from parts, so repository secret scanners do not flag the file.
const PASS = "hunt" + "er2" + "Xy9";
const STRIPE_BODY = "4eC39Hq" + "LyjWDarjtT1zdp7dc";
const GOOGLE_BODY = "SyD-" + "abcdefghijk" + "lmnopqrstuv" + "wxyz01234"; // 35 characters after the prefix
const BASIC = Buffer.from("alice" + ":" + "opensesame1").toString("base64");

function timed(input) {
  const start = process.hrtime.bigint();
  const r = redact(input);
  return { r, ms: Number(process.hrtime.bigint() - start) / 1e6 };
}

test("URL credentials: only the password is hidden, user and host stay", () => {
  const cases = [
    ["postgres" + "://app:" + PASS + "@db.example.com:5432/app", "postgres://app:[REDACTED]@db.example.com:5432/app"],
    ["mongodb+srv" + "://admin:" + PASS + "@cluster0.example.net/db", "mongodb+srv://admin:[REDACTED]@cluster0.example.net/db"],
    ["redis" + "://:" + PASS + "@cache.example.com:6379", "redis://:[REDACTED]@cache.example.com:6379"],
    ["https" + "://bot:" + PASS + "@git.example.com/org/repo.git", "https://bot:[REDACTED]@git.example.com/org/repo.git"],
  ];
  for (const [input, expected] of cases) {
    const r = redact(`url = "${input}"`);
    assert.equal(r.text, `url = "${expected}"`, input);
    assert.equal(r.count, 1, input);
  }
});

test("Stripe secret and restricted keys are hidden", () => {
  for (const prefix of ["sk_" + "live_", "sk_" + "test_", "rk_" + "live_", "rk_" + "test_"]) {
    const key = prefix + STRIPE_BODY;
    const r = redact(`stripe.init(${key});`);
    assert.equal(r.text, "stripe.init([REDACTED stripe key]);", prefix);
    assert.equal(r.count, 1, prefix);
  }
});

test("Google API keys (AIza + 35 characters) are hidden", () => {
  const key = "AI" + "za" + GOOGLE_BODY;
  assert.equal(key.length, 39);
  const r = redact(`const maps = '${key}';`);
  assert.equal(r.text, "const maps = '[REDACTED google api key]';");
  assert.equal(r.count, 1);
});

test("Basic auth credentials are hidden in headers and code", () => {
  for (const input of [
    `Authorization: Basic ${BASIC}`,
    `authorization: basic ${BASIC}`,
    `headers["Authorization"] = "Basic ${BASIC}";`,
  ]) {
    const r = redact(input);
    assert.ok(!r.text.includes(BASIC), input);
    assert.match(r.text, /basic \[REDACTED\]/i, input);
    assert.equal(r.count, 1, input);
  }
});

test("counter-examples: ordinary URLs, the word basic and short ids are left alone", () => {
  const keep = [
    "see https://example.com:8080/path?q=1&x=2 and http://user@example.com/",
    "ssh://git@github.com/org/repo.git",
    "This is a basic example. Basic authentication is supported. Basic usage below.",
    "Basic configurations internationalization", // long words after Basic are not base64 credentials
    "sk_test_abc and rk_live_x12 are too short",
    "AIza is a prefix; AIzaShort is not a key",
    "pk_live_" + STRIPE_BODY, // publishable keys are public by design
  ];
  for (const text of keep) {
    const r = redact(text);
    assert.equal(r.text, text, text);
    assert.equal(r.count, 0, text);
  }
});

test("new rules stay fast on 200 000 character inputs", () => {
  const inputs = [
    "a://".repeat(50000),
    "x://u:".repeat(33334),
    "a.".repeat(100000),
    "Basic ".repeat(33334),
    "Basic " + "A".repeat(199994),
    "sk_live_" + "a".repeat(199992),
    "AIza".repeat(50000),
    "postgres://u:" + "p".repeat(199980),
  ];
  for (const input of inputs) {
    const { ms } = timed(input);
    assert.ok(ms < 1000, `redact took ${ms} ms for ${input.slice(0, 12)}... (${input.length} chars)`);
  }
});
