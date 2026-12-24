import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { contextExtraTokens, cost, select } from "./budget.js";
import { addedLines, numberedPatch, numberedPatchWithContext, skipReason } from "./diff.js";
import { client, GitHubError } from "./github.js";
import { DEFAULTS, HARD_CAPS, MAX_CONTEXT_FILES, MAX_CONTEXT_LINE_CHARS, MAX_CONTEXT_LINES, MAX_RESPONSE_BYTES, TIMEOUT_MS } from "./limits.js";
import { chat, checkBaseUrl, LLMError } from "./llm.js";
import { buildUserMessage, CONTEXT_NOTE, sentName, sentText, SYSTEM_PROMPT } from "./prompt.js";
import { redact } from "./redact.js";
import { marker, parseMarker, render } from "./render.js";
import { extractJson, validate, ValidationError } from "./validate.js";

// Marker sha of a reservation comment that holds a run count but no review yet; never equals a real head sha.
const PENDING_SHA = "0".repeat(40);

export class ConfigError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const input = (env, name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
const intInput = (env, name, def, cap) => {
  const v = Number(input(env, name));
  return Number.isInteger(v) && v > 0 ? Math.min(v, cap) : def;
};
const priceInput = (env, name) => {
  const v = Number(input(env, name));
  return Number.isFinite(v) && v > 0 ? v : 0;
};

export async function run({ env = process.env, fetchImpl = fetch, log = console } = {}) {
  const notice = (m) => log.log(`::notice::${m}`);
  if (env.GITHUB_EVENT_NAME !== "pull_request") {
    throw new ConfigError(env.GITHUB_EVENT_NAME === "pull_request_target"
      ? "pull_request_target_refused: this Action reviews untrusted PR text and must not run with secrets from a fork. Use the pull_request trigger."
      : "unsupported_event: use the pull_request trigger");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY ?? "")) throw new ConfigError("bad_repository");
  const [owner, repo] = env.GITHUB_REPOSITORY.split("/");
  let event;
  try {
    event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  } catch {
    throw new ConfigError("bad_event_payload");
  }
  const number = event?.pull_request?.number;
  const sha = event?.pull_request?.head?.sha;
  if (!Number.isInteger(number) || number < 1 || !/^[0-9a-f]{7,40}$/.test(sha ?? "")) throw new ConfigError("bad_event_payload");

  const apiKey = input(env, "api-key");
  if (!apiKey) {
    notice("No api-key available (normal for pull requests from forks): skipping, nothing was sent anywhere.");
    return { outcome: "skipped_no_key" };
  }
  const baseUrl = input(env, "base-url");
  const model = input(env, "model");
  if (!baseUrl || !model) throw new ConfigError("base_url_and_model_required");
  // Validate before any GitHub write: a bad base-url must not leave a reservation comment or burn a run.
  checkBaseUrl(baseUrl);
  const maxInputTokens = intInput(env, "max-input-tokens", DEFAULTS.maxInputTokens, HARD_CAPS.maxInputTokens);
  const maxOutputTokens = intInput(env, "max-output-tokens", DEFAULTS.maxOutputTokens, HARD_CAPS.maxOutputTokens);
  const maxRuns = intInput(env, "max-runs-per-pr", DEFAULTS.maxRunsPerPr, HARD_CAPS.maxRunsPerPr);
  const contextLines = intInput(env, "context-lines", 0, MAX_CONTEXT_LINES);
  const dryRun = input(env, "dry-run") === "true";

  const gh = client({ token: input(env, "github-token") || env.GITHUB_TOKEN, apiUrl: env.GITHUB_API_URL || "https://api.github.com", fetchImpl });
  const mine = (await gh.listBotComments(owner, repo, number))
    .filter((c) => parseMarker(c.body))
    .sort((a, b) => b.id - a.id)[0];
  const prev = mine ? parseMarker(mine.body) : null;
  if (prev && prev.sha === sha) {
    notice("This commit was already reviewed: skipping.");
    return { outcome: "skipped_same_sha" };
  }
  if (prev && prev.runs >= maxRuns) {
    notice(`Run limit for this pull request reached (${maxRuns}): skipping.`);
    return { outcome: "skipped_run_limit" };
  }
  const runs = (prev?.runs ?? 0) + 1;

  const { files, truncated } = await gh.listFiles(owner, repo, number);
  const skipped = [];
  const candidates = [];
  for (const f of files) {
    const why = skipReason(f);
    if (why) {
      skipped.push({ filename: String(f?.filename ?? "?"), reason: why });
      continue;
    }
    candidates.push({ filename: f.filename, patch: f.patch });
  }
  if (truncated) skipped.push({ filename: "(files beyond the first 300)", reason: "GitHub API list limit" });
  // The budget is counted on the text that is really sent: redacted first, then normalized exactly as
  // buildUserMessage() does. Counting the raw patch would let NFKC expansion push the request past the ceiling.
  const toSent = (numbered) => {
    const r = redact(numbered);
    return { sent: sentText(r.text), redactions: r.count };
  };
  const prepared = candidates.map((c) => ({ filename: c.filename, label: sentName(c.filename), ...toSent(numberedPatch(c.patch)), added: addedLines(c.patch) }));
  const picked = select(prepared.map((p) => ({ filename: p.filename, label: p.label, text: p.sent })), maxInputTokens);
  skipped.push(...picked.skipped);
  if (picked.kept.length === 0) {
    notice("Nothing reviewable in this pull request: no model call was made.");
    return { outcome: "skipped_nothing_to_review" };
  }
  // Optional context (context-lines > 0): read the file at the head commit and show lines around each hunk.
  // Everything is best effort inside the existing input ceiling: on any problem the file keeps its plain patch.
  let usedTokens = picked.inputTokens;
  let withContext = 0;
  if (contextLines > 0) {
    const failures = {};
    const fail = (code) => { failures[code] = (failures[code] ?? 0) + 1; };
    let fetches = 0;
    for (const k of [...picked.kept].sort((a, b) => a.text.length - b.text.length || a.filename.localeCompare(b.filename))) {
      if (fetches >= MAX_CONTEXT_FILES) { fail("context_file_limit"); continue; }
      const p = prepared.find((x) => x.filename === k.filename);
      fetches += 1;
      let text;
      try {
        text = await gh.fileText(owner, repo, p.filename, sha);
      } catch (e) {
        fail(e instanceof GitHubError ? e.code : "unexpected_error");
        continue;
      }
      const numbered = numberedPatchWithContext(candidates.find((c) => c.filename === p.filename).patch, text, contextLines, MAX_CONTEXT_LINE_CHARS);
      if (numbered === null) { fail("context_mismatch"); continue; }
      const withCtx = toSent(numbered);
      const extra = contextExtraTokens(p.label, p.sent.length, withCtx.sent.length, withContext === 0 ? CONTEXT_NOTE.length + 1 : 0);
      if (usedTokens + extra > maxInputTokens) { fail("context_over_budget"); continue; }
      usedTokens += extra;
      withContext += 1;
      p.sent = withCtx.sent;
      p.redactions = withCtx.redactions;
    }
    for (const [code, n] of Object.entries(failures)) notice(`Context skipped for ${n} file(s): ${code}. The plain patch was reviewed instead.`);
  }
  let redacted = 0;
  const allowed = new Map();
  const toSend = picked.kept.map((k) => {
    const p = prepared.find((x) => x.filename === k.filename);
    redacted += p.redactions;
    allowed.set(p.filename, p.added);
    return { filename: p.filename, numbered: p.sent };
  });

  // Reserve the run before the paid call: this write doubles as the permission check (pull-requests: write).
  // If it fails, GitHubError stops the job before any LLM call, so a missing permission cannot cost money on every push.
  let commentId = mine?.id;
  if (!dryRun) {
    if (mine) {
      const rest = mine.body.slice(mine.body.indexOf("\n") + 1);
      await gh.update(owner, repo, mine.id, `${marker(prev.sha, runs)}\n${rest}`);
    } else {
      const created = await gh.create(owner, repo, number, `${marker(PENDING_SHA, runs)}\n## Automated AI review (can be wrong)\n\nReview in progress. If this text stays, the model call failed; the next push retries.`);
      commentId = created?.id;
    }
  }

  // From here on the run is counted. A failure keeps that count, so main() can say how many runs are left.
  try {
    const reply = await chat({
      baseUrl, apiKey, model, fetchImpl,
      system: withContext > 0 ? `${SYSTEM_PROMPT}\n${CONTEXT_NOTE}` : SYSTEM_PROMPT,
      user: buildUserMessage(String(event.pull_request.title ?? ""), toSend),
      maxOutputTokens,
    });
    const review = validate(extractJson(reply.content), allowed);
    const usage = reply.usage;
    const costUsd = cost(usage?.input ?? usedTokens, usage?.output ?? maxOutputTokens, priceInput(env, "price-in"), priceInput(env, "price-out"));
    const body = render({ review, sha, runs, skipped, redacted, usage, costUsd, model, reviewedFiles: toSend.length });
    if (dryRun) {
      log.log(body);
      return { outcome: "dry_run", body, review };
    }
    if (commentId !== undefined) await gh.update(owner, repo, commentId, body);
    else await gh.create(owner, repo, number, body);
    return { outcome: "reviewed", review, findings: review.findings.length };
  } catch (e) {
    if (!dryRun && e && typeof e === "object") e.runCount = { used: runs, max: maxRuns };
    throw e;
  }
}

// Fixed, short explanations for known error codes. They never contain the reply body, the key or the base-url.
const HINTS = {
  llm_http_400: "the endpoint rejected the request: check the model name and the token limits",
  llm_http_401: "the endpoint did not accept the key: check the api-key secret",
  llm_http_403: "the key has no access to this model or endpoint",
  llm_http_404: "not found: check base-url (it should end before /chat/completions) and the model name",
  llm_http_408: "the endpoint timed out: retry later",
  llm_http_413: "the request was too large for the endpoint: lower max-input-tokens",
  llm_http_429: "rate limit or quota reached at the provider: retry later or check the account",
  llm_timeout: `no reply within ${TIMEOUT_MS / 1000} seconds`,
  llm_network: "network error or a redirect (redirects are refused)",
  llm_response_too_large: `the reply was larger than ${MAX_RESPONSE_BYTES} bytes and was not read further`,
  llm_bad_json: "the endpoint did not return JSON: check base-url",
  llm_empty_reply: "the model returned no text",
  model_reply_no_json: "the model did not answer in the requested JSON format",
  model_reply_bad_json: "the model did not answer in the requested JSON format",
  github_http_401: "the GitHub token was not accepted",
  github_http_403: "the GitHub token lacks a permission (pull-requests: write is needed to comment)",
  github_http_404: "pull request or repository not found with this token",
};

/** Short fixed explanation for an error code, or "" when there is none. */
export function errorHint(code) {
  if (typeof code !== "string") return "";
  if (HINTS[code]) return HINTS[code];
  if (/^llm_http_5\d\d$/.test(code)) return "the model provider had a server error: retry later";
  if (/^github_http_5\d\d$/.test(code)) return "GitHub had a server error: retry later";
  return "";
}

export async function main(env = process.env) {
  try {
    const r = await run({ env });
    console.log(`::notice::ai-pr-reviewer: ${r.outcome}`);
    return 0;
  } catch (e) {
    const code = e?.code ?? "unexpected_error";
    if (e instanceof ConfigError) {
      console.log(`::error::ai-pr-reviewer: ${e.message}`);
      return 1;
    }
    const known = e instanceof LLMError || e instanceof GitHubError || e instanceof ValidationError;
    const shown = known ? code : "unexpected_error";
    const hint = errorHint(shown);
    console.log(`::warning::ai-pr-reviewer: ${shown}${hint ? ` (${hint})` : ""}; no review posted`);
    const rc = e?.runCount;
    if (rc && Number.isInteger(rc.used) && Number.isInteger(rc.max)) {
      const left = Math.max(rc.max - rc.used, 0);
      console.log(`::notice::ai-pr-reviewer: this failed run still counts toward max-runs-per-pr: ${rc.used} of ${rc.max} used, ${left} left.`);
    }
    return input(env, "fail-on-error") === "true" ? 1 : 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => { process.exitCode = c; });
}
