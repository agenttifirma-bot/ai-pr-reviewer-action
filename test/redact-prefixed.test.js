import assert from "node:assert/strict";
import test from "node:test";
import { run } from "../src/index.js";
import { CHARS_PER_TOKEN } from "../src/limits.js";
import { redact, redactToSent } from "../src/redact.js";
import { baseEnv, fakeNet, okReply, silent } from "./helpers.js";

// Every value here is made up. Key-shaped values are joined from parts.
function check(cases) {
  for (const [input, expected, count = 1] of cases) {
    const r = redact(input);
    assert.equal(r.text, expected, input);
    assert.equal(r.count, count, `count: ${input}`);
  }
}
const stays = (lines) => check(lines.map((line) => [line, line, 0]));

test("a quoted value with a string prefix is hidden", () => {
  check([
    ['token = b"valesana1234"', 'token = b"[REDACTED]"'],
    ['token = b"valesana yksi"', 'token = b"[REDACTED]"'],
    ["password = r'valesana, yksi'", "password = r'[REDACTED]'"],
    ['"api_key": f"valesana {x} yksi",', '"api_key": f"[REDACTED]",'],
    ["secret: u'valesana1234'", "secret: u'[REDACTED]'"],
  ]);
  for (const p of ["rb", "bR", "Rb", "BR", "fr", "RF", "B", "F", "R", "U"]) {
    check([[`password = ${p}"valesana yksi"`, `password = ${p}"[REDACTED]"`]]);
  }
});

test("JSON inside a string is hidden, at any quote depth that is usual", () => {
  check([
    [String.raw`body = "{\"password\": \"valesana1234\"}"`, String.raw`body = "{\"password\": \"[REDACTED]\"}"`],
    [String.raw`body = "{\"password\": \"valesana, yksi\", \"n\": 1}"`, String.raw`body = "{\"password\": \"[REDACTED]\", \"n\": 1}"`],
    [String.raw`"{\\\"token\\\": \\\"valesana yksi\\\"}"`, String.raw`"{\\\"token\\\": \\\"[REDACTED]\\\"}"`],
    [String.raw`b = '{\'password\': \'valesana yksi\'}'`, String.raw`b = '{\'password\': \'[REDACTED]\'}'`],
    [String.raw`"{\"token\": \"valesana1\", \"password\": \"valesana2\"}"`, String.raw`"{\"token\": \"[REDACTED]\", \"password\": \"[REDACTED]\"}"`, 2],
  ]);
});

test("inside JSON in a string, a quote that belongs to the value does not end it", () => {
  check([
    [String.raw`"{\"password\": \"vale \\\"sana\\\" yksi\"}"; f("x")`, String.raw`"{\"password\": \"[REDACTED]\"}"; f("x")`],
    [String.raw`"{\"password\": \"valesana yksi\\\\\"}"; f("x")`, String.raw`"{\"password\": \"[REDACTED]\"}"; f("x")`],
    // Without a closing quote the value ends where the outer string ends.
    [String.raw`"{\"password\": \"valesana yksi"; f("x")`, String.raw`"{\"password\": \"[REDACTED]"; f("x")`],
  ]);
});

test("a triple-quoted value is hidden on its first line", () => {
  check([
    ['password = """valesana yksi"""', 'password = """[REDACTED]"""'],
    ["password = rb'''vale 'sana' yksi''' # note", "password = rb'''[REDACTED]''' # note"],
    ['password = """valesana yksi\nnext line', 'password = """[REDACTED]\nnext line'],
  ]);
});

test("forms that already worked still work", () => {
  check([
    ['password: "valesana yksi kaksi"', 'password: "[REDACTED]"'],
    ['"password": "valesana yksi"', '"password": "[REDACTED]"'],
  ]);
});

test("text without a secret name and short values stay", () => {
  stays([
    'monkey_count = b"x"',
    'monkey = b"x"',
    'title = b"valesana yksi"',
    'name = """valesana yksi"""',
    String.raw`body = "{\"title\": \"valesana yksi\", \"n\": 1}"`,
    String.raw`body = "{\"password\": \"\"}"`,
    String.raw`body = "{\"password\": \"" + value + "\"}"`,
    'token = b""',
    'password = """"""',
    "The bus route b 'north' has a key stop, and the token machine is at the door.",
    'log("password: " + name + " changed")',
  ]);
});

test("a new form never makes a secret after it visible", () => {
  // Each of these was hidden by the previous version and was lost in a draft of this change.
  for (const line of [
    String.raw`\"pwd\": btoken = "valesana yksi"`,
    String.raw`password: rb\"xtoken: b"}token="valesana yksi"`,
    `key=b'a b token="c d' valesana yksi"`,
  ]) {
    assert.ok(!/valesana|yksi/.test(redact(line).text), redact(line).text);
  }
});

const GITHUB = ["gh", "p_", "a1B2".repeat(9)].join("");
const cutAt = (s, i, c) => s.slice(0, i) + c + s.slice(i);

test("invisible characters do not hide a secret from the rules", () => {
  for (const c of ["\u200b", "\u00ad", "\ufeff", "\u2060", "\u{e0041}"]) {
    assert.deepEqual(redactToSent(`pa${c}ssword=valesana1234`), { sent: "password=[REDACTED]", redactions: 1 });
    // Before the length limit of the rule, and after it: then the raw text matches only up to the character.
    for (const i of [2, 20, 36]) {
      assert.deepEqual(redactToSent(`x ${cutAt(GITHUB, i, c)} y`), { sent: "x [REDACTED github token] y", redactions: 1 }, `at ${i}`);
    }
    assert.deepEqual(redactToSent(`password=valesana${c}1234 y`), { sent: "password=[REDACTED] y", redactions: 1 });
  }
});

test("fullwidth letters and signs do not hide a secret from the rules", () => {
  assert.equal(redactToSent("ｐａｓｓｗｏｒｄ＝ｖａｌｅｓａｎａ").sent, "password=[REDACTED]");
  assert.equal(redactToSent("password＝＂valesana yksi＂").sent, 'password="[REDACTED]"');
  assert.equal(redactToSent(`${GITHUB}ＡＢ y`).sent, "[REDACTED github token] y");
});

test("what the raw text shows as a secret is hidden, although normalization would break the match", () => {
  // Removing the character joins `a` to the key, and a fullwidth comma ends an unquoted value.
  assert.equal(redactToSent(`a\u200b${GITHUB}`).sent, "a[REDACTED github token]");
  assert.equal(redactToSent("password=vale，sana").sent, "password=[REDACTED]");
});

test("ordinary text with invisible or fullwidth characters is only normalized", () => {
  assert.deepEqual(redactToSent("a\u200bb ＡＢ title=valesana"), { sent: "ab AB title=valesana", redactions: 0 });
  assert.deepEqual(redactToSent(`${GITHUB}。日本`), { sent: "[REDACTED github token]。日本", redactions: 1 });
});

test("run(): the request to the model has none of the secrets, in the diff and in context lines", async () => {
  const lines = [
    "pa\u200bssword=valesana1234",
    "pa\u00adssword=valesana1234",
    cutAt(GITHUB, 20, "\u200b"),
    'token = b"valesana yksi"',
    String.raw`body = "{\"password\": \"valesana1234\"}"`,
    'title = "visible words"',
  ];
  const added = `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`;
  const first = fakeNet({ files: [{ filename: "src/app.py", status: "added", patch: added }], reply: okReply([]) });
  await run({ env: baseEnv(), fetchImpl: first.fetchImpl, log: silent });
  const user = first.llmCalls()[0].body.messages[1].content;
  assert.ok(!/valesana|yksi|a1B2/.test(user), user);
  assert.ok(user.includes('title = "visible words"'));
  assert.match(first.state.comments.at(-1).body, /5 secret-like strings removed before sending/);

  const patch = "@@ -2,1 +2,2 @@\n const a = 1;\n+const b = 2;";
  const text = "pa\u200bssword=valesana1234\nconst a = 1;\nconst b = 2;\n";
  const net = fakeNet({ files: [{ filename: "src/app.js", status: "modified", patch }], contents: { "src/app.js": text }, reply: okReply([]) });
  await run({ env: baseEnv({ "INPUT_CONTEXT-LINES": "3" }), fetchImpl: net.fetchImpl, log: silent });
  const sent = net.llmCalls()[0].body.messages[1].content;
  assert.ok(sent.includes("1:  password=[REDACTED]"), sent);
});

test("run(): the input ceiling holds when the second redaction makes the text longer", async () => {
  // `p<U+200B>wd=abcdef` (11) becomes `pwd=[REDACTED]` (14).
  const max = 3000;
  let reviewed = 0;
  for (let n = 100; n <= 400; n += 20) {
    const patch = `@@ -0,0 +1,${n} @@\n${Array(n).fill("+p\u200bwd=abcdef").join("\n")}`;
    const net = fakeNet({ files: [{ filename: "a.txt", status: "added", patch }], reply: okReply([]) });
    await run({ env: baseEnv({ "INPUT_MAX-INPUT-TOKENS": String(max) }), fetchImpl: net.fetchImpl, log: silent });
    if (net.llmCalls().length === 0) continue;
    reviewed += 1;
    const { messages } = net.llmCalls()[0].body;
    assert.ok(messages[0].content.length + messages[1].content.length <= max * CHARS_PER_TOKEN, `n ${n}`);
  }
  assert.ok(reviewed > 0 && reviewed < 16, `the sizes must cross the ceiling: ${reviewed} of 16 were sent`);
});

test("hostile input is read in linear time", () => {
  const N = 300_000;
  const parts = ['key=b"\'', String.raw`key=\"key=\\\"`, `key='''key="""`, String.raw`\"key\": `, "\\", "[REDACTED", "[REDACTED]\u200b", "pass\u200bword=abcdefgh "];
  for (const part of parts) {
    for (const start of ["", String.raw`key=\"`, 'key="""']) {
      const input = start + part.repeat(Math.ceil(N / part.length));
      const t = process.hrtime.bigint();
      redactToSent(input);
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      assert.ok(ms < 2000, `${start}${part}: ${ms.toFixed(0)} ms`);
    }
  }
});
