import { normalize, sentText } from "./prompt.js";

// Remove secret-looking strings from diff text BEFORE it leaves the runner. Best effort, not a guarantee:
// regexes miss formats. It is a second line of defence; the first is that the Action never checks out PR code.
const RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED private key]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g, "[REDACTED github token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED github token]"],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED api key]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED aws key id]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED slack token]"],
  [/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED bot token]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED jwt]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi, "Bearer [REDACTED]"],
  // Stripe secret (sk_) and restricted (rk_) keys. Publishable pk_ keys are public by design and stay.
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[REDACTED stripe key]"],
  [/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, "[REDACTED google api key]"],
  // `scheme://user:password@host`: only the password is replaced, so the reviewer still sees user and host.
  // Every part is bounded and none of them can cross `/`, `@` or whitespace, so the scan stays linear.
  [/\b([A-Za-z][A-Za-z0-9+.-]{0,30}:\/\/[^\s:@/]{0,256}:)[^\s@/]{1,256}@/g, (_m, userPart) => `${userPart}[REDACTED]@`],
];
// `Basic <base64>` is redacted only when the token decodes to printable `user:password`. Then the word "basic"
// in prose ("Basic authentication") stays, because such words are not valid base64 of a `user:password` pair.
const BASIC = /\b(Basic\s+)([A-Za-z0-9+/]{8,1024}={0,2})(?![A-Za-z0-9+/=])/gi;

function looksLikeBasicCredentials(b64) {
  if (b64.length % 4 !== 0) return false;
  const decoded = Buffer.from(b64, "base64").toString("latin1");
  return decoded.includes(":") && /^[\x20-\x7e]+$/.test(decoded);
}
// Assignments are found in two linear steps. PREFIX matches only `name<quote?><sep><quote?>` and the callback
// checks the name against SECRET_WORD. Only for secret names is the value read (quotedEnd for a quoted value,
// otherwise VALUE, sticky), so a non-secret
// name never swallows a later secret assignment (`user=bob&token=abcdef123`). Putting the keyword inside one
// regex between two [A-Za-z0-9_]* runs backtracks quadratically on long key-like words.
// An opening quote may have a string prefix (`b"`, `rb'`, `F"`). Both quotes may be escaped with backslashes, as in
// JSON inside a string (`{\"password\": \"...\"}`). Both additions are bounded.
const PREFIX = /\b([A-Za-z0-9_]+)(?:(\\{0,7})["'])?\s*[:=]\s*(?:([bBrRfFuU]{1,2}(?=["']))?(\\{0,7})(["']))?/g;
// A `;` belongs to the value when another value character follows it, unless an assignment starts inside the
// text after it. PREFIX finds a name at any word boundary, so the lookahead does the same: from the `;` it skips
// up to the next terminator (whitespace, quote, `,`, `;`, `=` or `:`), then needs a name character, an optional
// quote, optional spaces and a separator (`db.password=`, `my-password:`, `-password=`). Then the `;` ends the
// value, so the next assignment is still found by PREFIX and checked. A trailing `;` stays outside. The skip
// stops at the next `;`, so the scan stays linear.
const VALUE = /(?:[^\s"',;]|;(?=[^\s"',;])(?![^\s"',;=:]*[A-Za-z0-9_]["']?\s*[:=])){6,}/y;
const SECRET_WORD = /key|token|secret|password|passwd|pwd/i;

// A quoted value that an earlier rule has already hidden as a whole. It keeps its label and is not counted again.
const ALREADY_HIDDEN = /^(?:(?:Bearer|Basic)\s+)?\[REDACTED[^\]]*\]$/i;
const MIN_VALUE = 6; // the same minimum length as in VALUE

// End of a quoted value on the same line, or the end of the line when the quote is not closed. `depth` is the number
// of backslashes in front of the opening quote. At that depth an escaped backslash is 2 * (depth + 1) characters, so
// the rest of the division tells whether a quote ends the value (at most `depth`) or belongs to it (more).
// A plain loop, because a regex would need a backtracking stack as long as the line.
function quotedEnd(input, start, q, depth) {
  let run = 0; // backslashes just before position i
  let i = start;
  for (; i < input.length; i += 1) {
    const c = input[i];
    if (c === "\n" || c === "\r") break;
    if (c === q && run % (2 * depth + 2) <= depth) return i - (run % (2 * depth + 2));
    run = c === "\\" ? run + 1 : 0;
  }
  return i;
}

// The same for a value in triple quotes. Only its first line is hidden when it goes on to the next line.
function tripleEnd(input, start, q) {
  let i = start;
  for (; i < input.length; i += 1) {
    const c = input[i];
    if (c === "\n" || c === "\r" || (c === q && input[i + 1] === q && input[i + 2] === q)) break;
    if (c === "\\" && i + 1 < input.length && input[i + 1] !== "\n" && input[i + 1] !== "\r") i += 1;
  }
  return i;
}

// Tells which quote is open just before a position, counted from the start of its line. Positions must not
// decrease between calls, so the input is walked once.
function quoteTracker(input) {
  let pos = 0;
  let open = "";
  return (until) => {
    for (; pos < until; pos += 1) {
      const c = input[pos];
      if (c === "\n" || c === "\r") open = "";
      else if (open && c === "\\" && input[pos + 1] !== "\n" && input[pos + 1] !== "\r") pos += 1;
      else if (open ? c === open : c === '"' || c === "'") open = open ? "" : c;
    }
    return open;
  };
}
// In `log("password: " + name + " changed")` the quote after the name ends a string. Both signs are required (the
// quote is open already, and code follows it), because an apostrophe in prose also looks like an open quote.
const AFTER_STRING = /[\s,;)\]}+.]/;

// After a hidden quoted value the search goes on from the start of that value, so a quote that was read wrongly
// cannot make it skip a later assignment. After an unquoted value it goes on from the end, unless its name
// began inside a hidden value or the match has escaped quotes or a string prefix.
// A quoted value that begins inside a hidden value but ends after it makes the hidden part longer.
// Linear: an opening quote always ends the search of an earlier one of the same kind (character, depth, triple or
// not), so every character is read at most once per kind, and the number of kinds is fixed.
function redactAssignments(input, onHit) {
  let out = "";
  let last = 0;
  const openQuoteAt = quoteTracker(input);
  PREFIX.lastIndex = 0;
  let m;
  while ((m = PREFIX.exec(input)) !== null) {
    const [prefix, name, nameEscapes, letters, escapes = "", q = ""] = m;
    let start = m.index + prefix.length;
    if (!SECRET_WORD.test(name)) continue;
    let end;
    if (q && (escapes || !(openQuoteAt(start - 1) === q && AFTER_STRING.test(input[start] ?? "")))) {
      if (!escapes && input[start] === q && input[start + 1] === q) {
        start += 2;
        end = tripleEnd(input, start, q);
      } else end = quotedEnd(input, start, q, escapes.length);
      if (end - start < MIN_VALUE || ALREADY_HIDDEN.test(input.slice(start, end))) continue;
      if (start < last) {
        last = Math.max(last, end);
        continue;
      }
    } else {
      if (start < last) continue;
      VALUE.lastIndex = start;
      const v = VALUE.exec(input);
      if (!v || v[0].startsWith("[REDACTED")) continue;
      end = start + v[0].length;
      if (q && input[end] !== q) continue;
      if (m.index >= last && !nameEscapes && !letters) PREFIX.lastIndex = end + q.length;
    }
    onHit();
    out += `${input.slice(last, start)}[REDACTED]`;
    last = end;
  }
  return out + input.slice(last);
}

/** @returns {{text: string, count: number}} */
export function redact(text) {
  let count = 0;
  let out = String(text);
  for (const [re, label] of RULES) {
    out = out.replace(re, (...match) => {
      count += 1;
      return typeof label === "function" ? label(...match) : label;
    });
  }
  out = out.replace(BASIC, (whole, prefix, b64) => {
    if (!looksLikeBasicCredentials(b64)) return whole;
    count += 1;
    return `${prefix}[REDACTED]`;
  });
  out = redactAssignments(out, () => {
    count += 1;
  });
  return { text: out, count };
}

// What is left of a secret when an invisible or a compatibility character (fullwidth letters etc.) ended the match in
// the raw text: such a character right after a label, and the rest of that word.
const TAIL = /(\[REDACTED(?: [a-z ]{1,20})?\])([[\S\ufeff]--["',;]]+)/gv;
const joinsWord = (c) => c > "\x7f" && /^[\w.~+/=-]*$/.test(normalize(c));

/**
 * Redacts a file body and returns the exact text to send. sentText() removes invisible characters and applies NFKC,
 * so a secret can be broken in the raw text and whole in the sent text. The raw text is redacted first, because
 * normalization can also hide a secret from the rules (it can join a word to a key or add a space to a value).
 * When normalization changed something, the result is redacted again.
 * @returns {{sent: string, redactions: number}}
 */
export function redactToSent(text) {
  const raw = redact(text);
  const whole = raw.text.replace(TAIL, (all, label, tail) => (joinsWord(String.fromCodePoint(tail.codePointAt(0))) ? label : all));
  const normalized = sentText(whole);
  if (normalized === raw.text) return { sent: normalized, redactions: raw.count };
  const again = redact(normalized);
  return { sent: sentText(again.text), redactions: raw.count + again.count };
}
