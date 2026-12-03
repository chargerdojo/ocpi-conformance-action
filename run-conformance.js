/**
 * The whole implementation of the ChargerDojo GitHub Action: start a conformance run, poll it to a
 * terminal state, and turn the verdict into an exit code.
 *
 * This file is the only owner of the CI verdict. `docs/public/guide/run-a-suite.mdx` § Gate your
 * build on it documents its exit codes (1 when a required check failed, 2 when we never got an
 * answer), and that page's recipe for other CI systems downloads and runs this file rather than
 * copying its decisions. `docs/public/guide/quickstart.mdx` shows the same polling loop by hand
 * for a first run and gates nothing.
 *
 * Run directly (`node run-conformance.js`) it is standalone: plain log lines, no workflow commands
 * and no step outputs. The entry point named by `action.yml` enables GitHub annotations and
 * step outputs.
 *
 * Nothing free-form reaches the log or the outputs. Every line is a fixed sentence, and the only
 * values it carries are fields checked to a safe shape first: a status from the registry below,
 * counts as nonnegative safe integers, the report id as 24 hex characters, an HTTP status number,
 * an error code of a plain identifier shape, the plan a capability needs, and a stopped-run reason
 * matched to fixed text. API messages, refusal bodies and Node errors are never printed. The one
 * writer (`createWriters`) still removes the key from every write and breaks command markers where
 * the runner reads them, so a value this file misjudged cannot print the key or start a command.
 *
 * CommonJS, and the `package.json` beside it pins it, so a `"type": "module"` added to an enclosing
 * workspace one day cannot silently change how the runner loads this file. No dependencies: a
 * JavaScript action runs the file as it is committed, with no install step, so anything beyond a
 * Node 24 built-in would have to be vendored.
 *
 * The run statuses below are the product's, not this file's. They are pinned to
 * `apps/backend/src/database/models/report-status.ts` by
 * `apps/backend/src/database/models/action-status-parity.test.ts`, which fails by name when the
 * registry gains a status this script does not classify.
 */

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

/** Terminal statuses that carry a graded verdict, so the counters can be read. */
const GRADED_TERMINAL_STATUSES = ['completed', 'failed'];

/**
 * Terminal statuses that carry no verdict at all.
 *
 * These say something about our service, never about the partner's endpoint, so they exit 2 with
 * the network errors rather than 1 with a broken endpoint. A run stamped `interrupted` was cut by
 * a server restart and holds no summary; treating its absent counters as zero is how a killed run
 * reads as a pass. The one `interrupted` run with a summary is one ChargerDojo's run limit stopped:
 * it is read like a `failed` run that stopped early (`stoppedShortWithCounts`).
 */
const UNGRADED_TERMINAL_STATUSES = ['cancelled', 'interrupted'];

/** Statuses the run can still move out of, so seeing one means poll again. */
const IN_FLIGHT_STATUSES = ['queued', 'running', 'recovering', 'recovery_required'];

const TERMINAL_STATUSES = [...GRADED_TERMINAL_STATUSES, ...UNGRADED_TERMINAL_STATUSES];

/**
 * The shape a status in neither list must have before the Action names or publishes it: a short
 * lowercase identifier like every status above. Anything else is reported without its value.
 */
const UNKNOWN_STATUS_SHAPE = /^[a-z][a-z0-9_]{0,31}$/;

/** A required check failed. The one exit code that is the partner's fault. */
const EXIT_CHECKS_FAILED = 1;
/** We never got an answer: the API refused us, or the run ended without a verdict. */
const EXIT_NO_ANSWER = 2;

const DEFAULT_BASE_URL = 'https://chargerdojo.com';
/** The API clamps `wait` to 55 because the proxy cuts an idle read at 60. */
const MAX_WAIT_SECONDS = 55;
const DEFAULT_TIMEOUT_MINUTES = 20;
/** A timeout that rounds to no milliseconds, or to a deadline no clock can hold. */
const TIMEOUT_OUT_OF_RANGE =
  'timeout_minutes must be at least a millisecond and small enough to set a deadline.';

/**
 * How long to wait for a rate limit that names no `Retry-After`.
 *
 * Never zero and never derived from the header alone: a 429 whose header is missing, malformed or
 * zero would otherwise be retried immediately, which spins against the ceiling that just refused
 * us and burns the whole budget in one tick.
 */
const DEFAULT_RETRY_AFTER_MS = 5_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 120_000;
/** Total retries per request across transient responses. */
const MAX_REQUEST_RETRIES = 3;
/** Gap between polls, on top of the server-side long poll each one already holds open. */
const POLL_GAP_MS = 2_000;
/** Slack over the server-side `wait` before a request is considered hung rather than slow. */
const WAIT_TIMEOUT_MARGIN_SECONDS = 20;
/** Floor on the first attempt's timeout. Retries have only the time left before the deadline. */
const MIN_REQUEST_TIMEOUT_MS = 5_000;

/** Where the app shows one run, so a failing build links straight to the evidence. */
const RUNS_PAGE_PATH = '/app/testing/runs';
/** The query key that page reads the run id back from. */
const RUN_QUERY_PARAM = 'run';
/** Where the conformance runs live on the public API. */
const RUNS_API_PATH = '/api/v1/testing/runs';
/** The server's report id: a MongoDB ObjectId, as `String(report._id)` prints it. */
const REPORT_ID_PATTERN = /^[a-f0-9]{24}$/;
/** A `cdojo_` key is base64url after its prefix, so any other character is a typo or a paste error. */
const API_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
/**
 * The shape of a `base_url` before it is parsed: an explicit http or https scheme, an authority
 * with no `@` (so no user name, password or empty userinfo), and at most a trailing slash. Read on
 * the original string, because URL parsing drops an empty userinfo and folds `/./` into `/`.
 */
const ORIGIN_SHAPE = /^https?:\/\/[^/\\?#@\s]+\/?$/i;
/** Plain http is accepted only for a ChargerDojo running on this machine, as the self-test runs it. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
/** The counters a verdict reads. Each one present must be a nonnegative safe integer. */
const COUNT_FIELDS = ['passed', 'failed', 'notApplicable', 'unobservable'];
/** An OCPI module identifier as the product names one, so a withheld module can be listed by name. */
const MODULE_PATTERN = /^[a-z][a-z0-9]{0,39}$/;
/**
 * Workbook outcomes in the order the report lists them, pinned to the shared rehearsal's `counts`
 * keys by `github-action.test.ts`.
 */
const GIREVE_OUTCOMES = ['passed', 'failed', 'not run', 'partial', 'manual', 'not covered'];
const GIREVE_ROLE_LABELS = { CPO: 'CPO', EMSP: 'eMSP' };
const GIREVE_REVISION_PATTERN = /^[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}$/;
const GIREVE_SOURCE_PATTERN = /^https:\/\/www\.gireve\.com\/[A-Za-z0-9._/-]{1,200}$/;
/**
 * The stopped-run reasons this file recognises, each matched whole and logged as its own fixed text.
 * The run limit's wording is ChargerDojo's `runLimitMessage`, pinned by `github-action.test.ts`.
 */
const DURATION = '(?:[0-9]+ min(?: [0-9]+ s)?|[0-9]+ s)';
const STOPPED_REASONS = [
  {
    pattern: new RegExp(
      `^Run interrupted: ChargerDojo's run limit of ${DURATION} stopped it after ${DURATION}\\. The checks it reached are graded in this report; the rest were not sent, so they say nothing about your endpoint\\.$`
    ),
    text: "ChargerDojo's run limit stopped it. The checks it reached are graded; the rest were not sent, so they say nothing about your endpoint.",
  },
];
/**
 * Node's names for a request that never got an answer. Any other error is named as a network
 * error, so the line never carries text this file did not write.
 */
const TRANSPORT_FAILURES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'TimeoutError',
  'AbortError',
];
/** What the writers print in place of the key. */
const REDACTED = '***';
const PRODUCTION_READ_ONLY_REASON =
  'Not run: this endpoint is marked production, so ChargerDojo sends it no writes.';

function isTerminal(status) {
  return TERMINAL_STATUSES.includes(status);
}

function isGraded(status) {
  return GRADED_TERMINAL_STATUSES.includes(status);
}

/**
 * Milliseconds to wait after a 429, from the header when it is usable and from the default when
 * it is not. Seconds and an HTTP-date are both legal spellings of `Retry-After`.
 */
function retryAfterMs(header) {
  const parsed = parseRetryAfter(header);
  if (parsed === null) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(Math.max(parsed, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
}

function parseRetryAfter(header) {
  if (typeof header !== 'string' || header.trim() === '') return null;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds)) {
    return seconds > 0 ? seconds * 1000 : null;
  }
  const at = Date.parse(header);
  if (Number.isNaN(at)) return null;
  const delta = at - Date.now();
  return delta > 0 ? delta : null;
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The inputs a JavaScript action receives, which the runner puts in the environment as
 * `INPUT_<NAME>`. Returns a `problem` sentence rather than throwing, so every refusal reaches the
 * caller through one path.
 */
function readInputs(env) {
  const apiKey = trimmed(env.INPUT_API_KEY);
  const connectionId = trimmed(env.INPUT_CONNECTION_ID);
  if (apiKey === '') {
    return { problem: 'No API key was given. Set api_key to a cdojo_ key from a secret.' };
  }
  // Refused before it reaches a header, where Node's own error message would quote it.
  if (!API_KEY_PATTERN.test(apiKey)) {
    return {
      problem:
        'The API key holds a character a cdojo_ key never has. Copy it again from Settings, Credentials.',
    };
  }
  if (connectionId === '') {
    return {
      problem: 'No connection was given. Set connection_id to a registered connection id.',
    };
  }

  const baseInput = trimmed(env.INPUT_BASE_URL);
  const baseUrl = baseInput === '' ? DEFAULT_BASE_URL : originOf(baseInput);
  if (baseUrl === null) {
    // Never echoed: a user name or password in the URL would be printed with it.
    return {
      problem:
        'base_url must be an https origin such as https://chargerdojo.com, or http on 127.0.0.1, localhost or [::1], with no user name, password, path or query.',
    };
  }
  // Refused before any request: the origin is printed in the report link and published as an
  // output, and URL parsing lowercases a key pasted into the host past the writer's redaction.
  if (
    secretPattern(apiKey).test(baseInput) ||
    baseUrl.toLowerCase().includes(apiKey.toLowerCase())
  ) {
    return {
      problem:
        'base_url holds the API key. Put the key in api_key only, from a secret, and rotate the one that was pasted.',
    };
  }

  // Input values are never echoed: a key pasted into the wrong input would be printed with it.
  const waitInput = Number(trimmed(env.INPUT_WAIT) || MAX_WAIT_SECONDS);
  if (!Number.isFinite(waitInput) || waitInput < 1) {
    return { problem: 'wait must be a whole number of seconds, 1 or more.' };
  }
  // Clamped here as well as by the API, so the number in the URL is the number that will be
  // honoured and a reader of the log is not told we asked for something we did not get.
  const wait = Math.min(Math.round(waitInput), MAX_WAIT_SECONDS);

  const timeoutMinutes = Number(trimmed(env.INPUT_TIMEOUT_MINUTES) || DEFAULT_TIMEOUT_MINUTES);
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    return {
      problem: 'timeout_minutes must be a number of minutes above 0.',
    };
  }
  // Rounded once, here: every request budget is cut from the deadline this sets, and
  // `AbortSignal.timeout` refuses a fractional millisecond, which would read as a network error.
  // Too large a value is refused where the deadline is set.
  const timeoutMs = Math.round(timeoutMinutes * 60_000);
  if (timeoutMs < 1) {
    return { problem: TIMEOUT_OUT_OF_RANGE };
  }

  return {
    apiKey,
    connectionId,
    baseUrl,
    wait,
    timeoutMinutes,
    timeoutMs,
    module: trimmed(env.INPUT_MODULE),
    seed: trimmed(env.INPUT_SEED),
  };
}

/**
 * The origin a `base_url` names, or null when it is not one.
 *
 * https anywhere, http only on loopback. The original string must already be an origin
 * (`ORIGIN_SHAPE`), so a user name, password, path, query or fragment is refused rather than
 * dropped, because each one means the caller pasted something other than an origin.
 */
function originOf(input) {
  if (!ORIGIN_SHAPE.test(input)) return null;
  let url;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:';
  const local = url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname);
  return secure || local ? url.origin : null;
}

/** So a one-minute timeout does not report itself as "1 minutes". */
function minutesLabel(count) {
  return count === 1 ? '1 minute' : `${count} minutes`;
}

/**
 * Repeat the same request for rate limits and temporary access checks within one retry budget.
 * A retry after a temporary access check can also wait for the original start to finish admitting.
 *
 * Return a fixed reason for transport errors so callers can report no answer without logging a
 * raw error.
 */
async function callForText(ctx, url, init, deadline) {
  try {
    const maxRequestTimeoutMs = (WAIT_TIMEOUT_MARGIN_SECONDS + MAX_WAIT_SECONDS) * 1000;
    let timeoutMs = Math.max(
      Math.min(deadline - ctx.now(), maxRequestTimeoutMs),
      MIN_REQUEST_TIMEOUT_MS
    );
    let retryingAccess = false;
    for (let attempt = 0; ; attempt += 1) {
      const response = await ctx.fetch(url, { ...init, timeoutMs });
      const text = await response.text();
      const rateLimited = response.status === 429;
      const { code } = response.status === 503 ? refusalFields(text) : {};
      const accessUnavailable = code === 'ORGANISATION_ACCESS_UNAVAILABLE';
      const startPending = retryingAccess && init.method === 'POST' && code === 'START_PENDING';
      if ((!rateLimited && !accessUnavailable && !startPending) || attempt >= MAX_REQUEST_RETRIES) {
        return { response, text };
      }
      const delayMs = retryAfterMs(response.headers.get('retry-after'));
      if (ctx.now() + delayMs >= deadline) return { response, text };
      if (rateLimited) {
        ctx.log(
          `Rate limited by the API. Waiting ${Math.round(delayMs / 1000)}s, then retry ${attempt + 1} of ${MAX_REQUEST_RETRIES}.`
        );
      } else if (startPending) {
        ctx.log('The API is still starting the run. Retrying.');
      } else {
        ctx.log('The API could not verify organisation access. Retrying.');
        retryingAccess = true;
      }
      await ctx.sleep(delayMs);
      timeoutMs = Math.min(deadline - ctx.now(), maxRequestTimeoutMs);
      if (timeoutMs <= 0) return { response, text };
    }
  } catch (error) {
    return { failure: transportFailure(error) };
  }
}

/**
 * What to say when the start call may have started a run the Action never saw: a 5xx, a failed
 * request or an answer with no readable report. The run history is the only place that knows, and
 * running again blind could start a second run, so the advice is to look first rather than retry.
 * `detail` is an HTTP status, a name from `TRANSPORT_FAILURES` or one of the fixed phrases below.
 */
function unconfirmedStart(detail) {
  return `${UNCONFIRMED_START.lead} (${detail}). ${UNCONFIRMED_START.advice}`;
}

/**
 * A fixed name for a failed request: one of Node's codes or error names in `TRANSPORT_FAILURES`,
 * never its message, which can quote the URL or a header.
 */
function transportFailure(error) {
  for (const name of [error?.cause?.code, error?.code, error?.name]) {
    if (TRANSPORT_FAILURES.includes(name)) return name;
  }
  return 'network error';
}

/**
 * The success envelope, or a sentence saying why the answer was not one.
 *
 * A body that is not JSON, an envelope without `success: true`, and a `data` that is absent, null,
 * a string or an array all land here rather than being read as a run. Every one of those has a
 * shape that would otherwise reach `data.status` as `undefined` and read as "not terminal yet".
 */
function readEnvelope(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { problem: 'The API answered something that is not JSON.' };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { problem: 'The API answered something that is not a run.' };
  }
  if (body.success !== true) {
    return { problem: 'The API refused the call. Treat this as no answer.' };
  }
  const { data } = body;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { problem: 'The API answered a success envelope with no run in it.' };
  }
  return { data };
}

/** A nonnegative safe integer, the only number this file treats as a count of checks. */
function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * The counters a summary carries, or `{ problem: true }` when one present is not a count.
 *
 * An absent counter stays absent, so `failed` can still be refused by name and a missing `passed`
 * still reads as zero. A negative, fractional, null or string counter is refused rather than read,
 * because a negative `failed` would otherwise slip past both the zero-graded and failure branches.
 */
function readCounts(summary) {
  if (summary === undefined || summary === null) return { counts: {} };
  if (typeof summary !== 'object' || Array.isArray(summary)) return { problem: true };
  const counts = {};
  for (const field of COUNT_FIELDS) {
    if (!(field in summary)) continue;
    if (!isCount(summary[field])) return { problem: true };
    counts[field] = summary[field];
  }
  return { counts };
}

/**
 * How many checks the run graded: `passed + failed`, and nothing else.
 *
 * The same arithmetic as `gradedCheckCount` in
 * `apps/frontend/src/features/testing/runs/conformanceVerdict.ts`, which is the product's one
 * verdict rule. `warned` overlaps both buckets (a warned check met every SHALL and declined a
 * SHOULD, so it is already counted) and `unobservable` is excluded because nothing graded it.
 *
 * A missing counter reads as zero here rather than as a refusal, which is deliberate: a summary
 * with neither counter graded nothing, and that is the same answer as a summary of zeroes.
 */
function gradedCheckCount(counts) {
  return (counts.passed ?? 0) + (counts.failed ?? 0);
}

/** A run our run limit stopped after grading some checks: `interrupted`, with the counts it reached. */
function stoppedShortWithCounts(run) {
  return run.status === 'interrupted' && run.summary !== null && typeof run.summary === 'object';
}

/**
 * Turn a terminal run into an exit code.
 *
 * The order of these decisions is the product's verdict rule, not this file's opinion, and it is
 * pinned to `conformanceVerdict.ts` by the tier table in `github-action.test.ts`. Nothing failing
 * is true of a run that asked nothing, so scope is settled before grade at every step:
 *
 * - a status that carries no verdict, and a run that graded zero checks, are both `no-checks`
 *   there and the no-answer exit here;
 * - a real failure outranks everything else, which is `not-compliant`;
 * - a run that stopped EARLY with nothing failing yet is the one case the counters cannot express.
 *   It never finished asking, so the checks it did not reach are unknown rather than clean, and it
 *   belongs with the no-answer group beside `interrupted`;
 * - withheld modules and unobservable checks are `partial-coverage`: a pass, whose scope the log
 *   has to disclose or it claims more than it examined.
 */
function verdictOf(ctx, run, read, reportUrl) {
  const status = run.status;
  if (!isGraded(status) && !stoppedShortWithCounts(run)) {
    ctx.fail(`The run ended as "${status}" and was never graded. Run it again.`);
    return EXIT_NO_ANSWER;
  }
  if (read.problem) {
    ctx.fail(
      'The run reported a count that is not a whole number of checks. Treat this as no answer, not as a pass.'
    );
    return EXIT_NO_ANSWER;
  }
  const { counts } = read;

  logGireveRehearsal(ctx, run.summary?.gireve);
  if (isReadOnly(run)) {
    ctx.log(`Read-only run. ${PRODUCTION_READ_ONLY_REASON}`);
  }
  const notApplicable = counts.notApplicable ?? 0;
  if (notApplicable > 0)
    ctx.log(`Not applicable: ${notApplicable} checks outside this peer's responsibilities.`);

  const stoppedEarly = status === 'failed' || stoppedShortWithCounts(run);
  if (stoppedEarly) ctx.log(stoppedReason(run.error));

  // `failed` is what the gate turns on, so its absence is a refusal rather than a zero. `passed`
  // is not: a summary carrying `failed: 3` and no passes is still a run that broke three rules,
  // and refusing it would move a real failure into the bucket the guide keeps separate.
  const failed = counts.failed;
  if (failed === undefined) {
    ctx.fail('The run reported no results to read. Treat this as no answer, not as a pass.');
    return EXIT_NO_ANSWER;
  }

  if (gradedCheckCount(counts) === 0) {
    ctx.fail(
      'The run graded no checks, so nothing is proved. Treat this as no answer, not a pass.'
    );
    return EXIT_NO_ANSWER;
  }

  if (failed > 0) {
    const rules = failed === 1 ? 'required check' : 'required checks';
    ctx.fail(`OCPI conformance: ${failed} ${rules} failed. Report: ${reportUrl}`);
    return EXIT_CHECKS_FAILED;
  }

  if (stoppedEarly) {
    ctx.fail(
      'The run stopped before it finished, with nothing failing yet. That is not a pass: the checks it never reached are untested. Run it again.'
    );
    return EXIT_NO_ANSWER;
  }

  // Read before a pass and only there: a failure is proved whatever the scope says, but a pass
  // whose scope cannot be read would claim the modules it never ran.
  const withheld = readWithheldModules(run.withheldModules);
  if (withheld === null) {
    ctx.fail(
      'The run reported its withheld modules in a shape this Action cannot read. Treat this as no answer, not as a pass.'
    );
    return EXIT_NO_ANSWER;
  }
  const passed = counts.passed ?? 0;
  const scope = untestedScope(run, counts, withheld);
  if (scope !== '') {
    ctx.log(
      `OCPI conformance: at least one check was graded, and every graded check passed (${passed} checks). Not tested: ${scope}. Report: ${reportUrl}`
    );
    return 0;
  }
  ctx.log(`OCPI conformance: all ${passed} checks passed. Report: ${reportUrl}`);
  return 0;
}

/**
 * What a passing run did not examine, in the words the report uses.
 *
 * Two routes to the same fact: a module the plan did not cover never ran, and an unobservable
 * check decided nothing because the peer's response carried nothing to grade or a prerequisite
 * was missing. Neither is the partner's fault and neither is a pass, so both are disclosed. A rule
 * outside the partner's advertised interfaces is not applicable, counted on its own line.
 */
function untestedScope(run, counts, withheld) {
  const parts = [];
  // Named only when every entry is a module identifier; otherwise counted, never echoed.
  if (withheld.length > 0 && withheld.every((name) => MODULE_PATTERN.test(name)))
    parts.push(withheld.join(', '));
  else if (withheld.length > 0)
    parts.push(
      `${withheld.length} ${withheld.length === 1 ? 'module' : 'modules'} this plan does not cover`
    );
  const unobservable = counts.unobservable ?? 0;
  const policyWithheld = isReadOnly(run) ? policyWithheldCount(run.suites, unobservable) : 0;
  // A read-only run whose per-check rows are absent or unreadable: the start call's answer carries
  // no suites, and a malformed row cannot say which checks the policy withheld. Its unobservable
  // checks are counted without a cause; the read-only line above gives the policy.
  if (policyWithheld === null) {
    if (unobservable > 0) parts.push(`${unobservable} ${unobservable === 1 ? 'check' : 'checks'}`);
    return parts.join('; ');
  }
  if (policyWithheld > 0)
    parts.push(
      `${policyWithheld} ${policyWithheld === 1 ? 'check' : 'checks'} withheld on a production endpoint`
    );
  const ungraded = Math.max(0, unobservable - policyWithheld);
  if (ungraded > 0)
    parts.push(`${ungraded} ${ungraded === 1 ? 'check' : 'checks'} nothing could grade`);
  return parts.join('; ');
}

/** Only a boolean `true` says ChargerDojo sent no writes; a string or a number says nothing. */
function isReadOnly(run) {
  return run.summary?.readOnly === true;
}

/**
 * How many unobservable checks the read-only policy withheld, from the report's per-check rows, or
 * null when those rows cannot say. They say only when every row is an object, every unobservable
 * row gives a nonblank reason, and the unobservable rows number exactly what the summary
 * counts. Absent rows (the start call's answer omits `suites`), an empty or short list, or a row
 * without a readable reason leave the cause unknown, never zero.
 */
function policyWithheldCount(suites, unobservable) {
  if (!Array.isArray(suites)) return null;
  let rows = 0;
  let withheld = 0;
  for (const suite of suites) {
    if (suite === null || typeof suite !== 'object' || !Array.isArray(suite.checks)) return null;
    for (const check of suite.checks) {
      if (check === null || typeof check !== 'object') return null;
      if (check.unobservable !== true) continue;
      const { exchange } = check;
      const reason = exchange?.error;
      if (typeof reason !== 'string' || reason.trim() === '') return null;
      rows += 1;
      if (reason === PRODUCTION_READ_ONLY_REASON) withheld += 1;
    }
  }
  return rows === unobservable ? withheld : null;
}

/**
 * The modules a plan withheld from the run: none when the field is absent, which is how the API
 * answers an empty list, and null when it is present as anything but a list of nonblank strings.
 */
function readWithheldModules(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  return value.every((name) => typeof name === 'string' && name.trim() !== '') ? value : null;
}

/**
 * The run's stopped reason as a fixed sentence. A reason is free text the server built, sometimes
 * around a caller-supplied module name, so it is matched to `STOPPED_REASONS` and never echoed.
 */
function stoppedReason(error) {
  if (typeof error !== 'string' || error === '') return 'The run stopped early and gave no reason.';
  const known = STOPPED_REASONS.find(({ pattern }) => pattern.test(error));
  if (known) return `The run stopped early: ${known.text}`;
  return 'The run stopped early, for a reason this Action does not recognise. The report says why.';
}

/**
 * The Gireve workbook lines, when every field is one the shared rehearsal writes: a known role, a
 * dotted revision, a gireve.com source and a count for each known outcome. Anything else gets one
 * fixed line, because the rehearsal never changes the OCPI gate.
 */
function logGireveRehearsal(ctx, gireve) {
  if (gireve === undefined || gireve === null) return;
  const workbook = gireve?.workbook;
  const counts = gireve?.counts;
  const readable =
    workbook &&
    typeof workbook === 'object' &&
    // A string first: `Object.hasOwn` converts its key, so `['CPO']` would match and an object
    // whose `toString` is not a function would throw before the verdict is reported.
    typeof workbook.role === 'string' &&
    Object.hasOwn(GIREVE_ROLE_LABELS, workbook.role) &&
    typeof workbook.revision === 'string' &&
    GIREVE_REVISION_PATTERN.test(workbook.revision) &&
    typeof workbook.url === 'string' &&
    GIREVE_SOURCE_PATTERN.test(workbook.url) &&
    counts &&
    typeof counts === 'object' &&
    GIREVE_OUTCOMES.every((outcome) => isCount(counts[outcome]));
  if (!readable) {
    ctx.log(
      'The report carries a Gireve workbook rehearsal this Action cannot read. The report shows it.'
    );
    return;
  }
  ctx.log(
    `Gireve workbook rehearsal, ${GIREVE_ROLE_LABELS[workbook.role]} revision ${workbook.revision}. This is not Gireve certification.`
  );
  ctx.log(GIREVE_OUTCOMES.map((outcome) => `${counts[outcome]} ${outcome}`).join(' · '));
  ctx.log(`Source: ${workbook.url}`);
}

/**
 * Start a run, poll it to a terminal state, publish the outputs and answer with an exit code.
 *
 * Every dependency on the outside world is in `ctx`, so the suite that covers this drives the real
 * function rather than a copy of its loop.
 */
async function runConformance(ctx) {
  const inputs = readInputs(ctx.env);
  if (inputs.problem) {
    ctx.fail(inputs.problem);
    return EXIT_NO_ANSWER;
  }

  // A deadline past the largest safe integer would make every budget cut from it inexact.
  const deadline = ctx.now() + inputs.timeoutMs;
  if (!Number.isSafeInteger(deadline)) {
    ctx.fail(TIMEOUT_OUT_OF_RANGE);
    return EXIT_NO_ANSWER;
  }

  const headers = {
    Authorization: `Bearer ${inputs.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const body = { connectionId: inputs.connectionId };
  if (inputs.module !== '') body.module = inputs.module;
  if (inputs.seed !== '') body.seed = inputs.seed;

  const start = await callForText(
    ctx,
    `${inputs.baseUrl}${RUNS_API_PATH}?wait=${inputs.wait}`,
    {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(body),
    },
    deadline
  );
  if (start.failure) {
    ctx.fail(unconfirmedStart(start.failure));
    return EXIT_NO_ANSWER;
  }
  if (!start.response.ok) {
    ctx.fail(startCallRefusal(start.response.status, start.text));
    return EXIT_NO_ANSWER;
  }
  const startedEnvelope = readEnvelope(start.text);
  if (startedEnvelope.problem) {
    ctx.fail(unconfirmedStart('no run in the answer'));
    return EXIT_NO_ANSWER;
  }

  let run = startedEnvelope.data;
  const reportId = typeof run.reportId === 'string' ? run.reportId : '';
  if (reportId === '') {
    ctx.fail(unconfirmedStart('no report id in the answer'));
    return EXIT_NO_ANSWER;
  }
  // Checked before it is published or put in a URL, so a malformed answer never reaches a later
  // step's shell or the report link.
  if (!REPORT_ID_PATTERN.test(reportId)) {
    ctx.fail(unconfirmedStart('a malformed report id'));
    return EXIT_NO_ANSWER;
  }
  const reportUrl = `${inputs.baseUrl}${RUNS_PAGE_PATH}?${RUN_QUERY_PARAM}=${encodeURIComponent(reportId)}`;
  ctx.setOutput('report_id', reportId);
  ctx.setOutput('report_url', reportUrl);
  ctx.log(`Run started. Report: ${reportUrl}`);

  const pollUrl = `${inputs.baseUrl}${RUNS_API_PATH}/${encodeURIComponent(reportId)}?wait=${inputs.wait}`;
  let terminalReceipt = start.response.status === 202 && isTerminal(run.status);
  while (terminalReceipt || !isTerminal(run.status)) {
    // A status in neither list means the product added one and this copy of the action predates
    // it. Refusing beats polling something that may already be settled: a consumer pinned to an
    // old release sees a sentence saying the status is unknown and asking for an update, not a
    // build that hangs until its timeout. The status is published and named only when it has the
    // shape of a status (a short lowercase identifier), which keeps the `status` output's promise
    // without letting a value from outside carry free text into the log.
    if (!terminalReceipt && !IN_FLIGHT_STATUSES.includes(run.status)) {
      if (typeof run.status === 'string' && UNKNOWN_STATUS_SHAPE.test(run.status)) {
        ctx.setOutput('status', run.status);
        ctx.fail(
          `The API reported a run status this Action does not know: "${run.status}". Treat this as no answer, and update the Action.`
        );
        return EXIT_NO_ANSWER;
      }
      ctx.fail(
        'The API reported a run status this Action does not know. Treat this as no answer, and update the Action.'
      );
      return EXIT_NO_ANSWER;
    }
    if (ctx.now() >= deadline) {
      ctx.setOutput('status', run.status);
      ctx.fail(
        terminalReceipt
          ? 'The timeout expired before the Action could read the run report. Treat this as no answer.'
          : `The run was still "${run.status}" after ${minutesLabel(inputs.timeoutMinutes)}. Treat this as no answer, not as a failure.`
      );
      return EXIT_NO_ANSWER;
    }
    if (!terminalReceipt) await ctx.sleep(POLL_GAP_MS);
    terminalReceipt = false;
    const poll = await callForText(ctx, pollUrl, { method: 'GET', headers }, deadline);
    if (poll.failure) {
      ctx.fail(`Could not read the run (${poll.failure}).`);
      return EXIT_NO_ANSWER;
    }
    if (!poll.response.ok) {
      ctx.fail(
        `Could not read the run${httpStatus(poll.response.status)}. Treat this as no answer.`
      );
      return EXIT_NO_ANSWER;
    }
    const envelope = readEnvelope(poll.text);
    if (envelope.problem) {
      ctx.fail(envelope.problem);
      return EXIT_NO_ANSWER;
    }
    run = envelope.data;
  }

  ctx.setOutput('status', run.status);
  const read = readCounts(run.summary);
  const counts = read.counts ?? {};
  ctx.setOutput('passed', counts.passed === undefined ? '' : String(counts.passed));
  ctx.setOutput('failed', counts.failed === undefined ? '' : String(counts.failed));
  return verdictOf(ctx, run, read, reportUrl);
}

/** ` (HTTP 404)` for a status that is an HTTP status code, and nothing for anything else. */
function httpStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? ` (HTTP ${status})` : '';
}

/**
 * The shape of an error `code` the API sends, which is printed as it stands. The start route's
 * codes mix `plan_required` and `ORGANISATION_ACCESS_REVOKED`, so both cases are allowed; neither
 * `:`, `%`, `#` nor a space fits, so a code cannot start a command or carry a sentence.
 */
const REFUSAL_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The cheapest plan that buys each capability a 402 can name, as the pricing page names it.
 * Pinned to the shared `planForCapability` and `planDisplayName` by `github-action.test.ts`,
 * because a hand-kept copy is what drifts when a capability moves between plans.
 */
const PLAN_FOR_CAPABILITY = {
  'external-endpoints': 'Integrate',
  'ci-handoff': 'Integrate',
  'saved-presets': 'Integrate',
  'roaming-hub-identity': 'Integrate',
  'load-testing': 'Automate',
  'direct-payment': 'Automate',
  bookings: 'Automate',
  'scheduled-runs': 'Automate',
  'roaming-hub-relay': 'Automate',
  'partner-profiles': 'Automate',
};

/** A start that may have created a run the Action could not see. See `unconfirmedStart`. */
const UNCONFIRMED_START = {
  lead: 'ChargerDojo could not confirm the run started',
  advice: 'Check the run history before you run it again.',
};

/**
 * What the start route and its admission answer with a code of their own, keyed by the HTTP status
 * each is sent with: the tenant check in `apps/backend/src/middleware/tenant.ts` and the version
 * check in `apps/backend/src/ocpi-client/conformance/admit-run.ts`. A code on any other status is
 * not that refusal, so it gets the status's sentence with the code as a fact.
 */
const START_REFUSALS_BY_CODE = {
  ORGANISATION_ACCESS_REVOKED: {
    status: 403,
    lead: 'This key no longer has access to its organisation',
    advice: 'Ask an admin of that organisation for a new key.',
  },
  // A key resolved with no organisation keeps none: signing in changes the account, not the key.
  NO_ORGANISATION: {
    status: 403,
    lead: 'This key belongs to no organisation',
    advice: 'Sign in to ChargerDojo, select an organisation and mint a replacement key.',
  },
  run_scope: {
    status: 422,
    lead: "ChargerDojo does not run this connection's OCPI version",
    advice: 'Register the endpoint on a version ChargerDojo tests.',
  },
};

/**
 * What the start route answers by status, for a refusal whose code is not one of the above: every
 * 4xx `POST /api/v1/testing/runs` and its admission return. Any other 4xx gets the generic lead, and
 * every 5xx gets `UNCONFIRMED_START` in `startCallRefusal`.
 */
const START_REFUSALS_BY_STATUS = {
  400: {
    lead: "ChargerDojo refused the run's inputs",
    advice: 'Check connection_id and seed.',
  },
  401: {
    lead: 'ChargerDojo refused the API key',
    advice: 'Check that the secret holds a current cdojo_ key.',
  },
  402: { lead: 'Your plan does not include this run', advice: '' },
  403: {
    lead: 'ChargerDojo refused this key access to the run',
    // Without a code this is admission's own check: the tenant and the connection already
    // resolved, and the member the key acts for was no longer active or allowed at the write.
    advice:
      'Check that the person who created this key still has access to its organisation, and ask an admin for a replacement key if it was revoked.',
  },
  404: {
    lead: 'ChargerDojo found no registered connection with that id for this key',
    advice: 'Check connection_id.',
  },
  409: {
    lead: 'This start conflicts with another one that used the same Idempotency-Key',
    advice: 'Send it again without that key.',
  },
  422: { lead: 'ChargerDojo cannot run this connection as it is', advice: '' },
  // Neutral, because several limits answer 429 with no code: the per-IP API budget before any
  // account is read, then the run quota and the full queue.
  429: {
    lead: 'ChargerDojo is limiting these requests',
    advice: 'Retry once the limit clears.',
  },
};

/** The fields a refusal body may contribute, each kept only when it has a safe shape. */
function refusalFields(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return {};
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return {};
  const code =
    typeof body.code === 'string' && REFUSAL_CODE_PATTERN.test(body.code) ? body.code : undefined;
  // A string first, as for the Gireve role: `Object.hasOwn` converts a non-string key.
  const plan =
    typeof body.capability === 'string' && Object.hasOwn(PLAN_FOR_CAPABILITY, body.capability)
      ? PLAN_FOR_CAPABILITY[body.capability]
      : undefined;
  return { code, plan };
}

/**
 * What to say about a start call the API refused: a fixed sentence for the status or the code,
 * the code itself when it is safe-shaped and unmapped, and the plan a 402 needs when the
 * capability it names is one `PLAN_FOR_CAPABILITY` knows. The message is never quoted: it is the
 * API's free text, and on a proxy error any page at all.
 */
function startCallRefusal(status, text) {
  const { code, plan } = refusalFields(text);
  // A 5xx can come after the run was admitted: a report read that fails as a database or network
  // error answers 503 through the global error handler. No 5xx code proves a refusal came before
  // admission (`START_PENDING` says the start may still admit), so every 5xx is unconfirmed, and
  // ahead of any code: the codes below are 4xx refusals, and a body naming one on a 5xx does not
  // make it one.
  const serverError = Number.isInteger(status) && status >= 500 && status <= 599;
  const byCode =
    !serverError &&
    code !== undefined &&
    Object.hasOwn(START_REFUSALS_BY_CODE, code) &&
    START_REFUSALS_BY_CODE[code].status === status;
  let known;
  if (serverError) known = UNCONFIRMED_START;
  else if (byCode) known = START_REFUSALS_BY_CODE[code];
  else
    known = START_REFUSALS_BY_STATUS[status] ?? { lead: 'ChargerDojo refused the run', advice: '' };
  const facts = [
    Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : '',
    code !== undefined && !byCode ? `code ${code}` : '',
  ].filter(Boolean);
  let advice = known.advice;
  if (status === 402) {
    advice = plan
      ? `It needs the ${plan} plan.`
      : 'Compare the plans at https://chargerdojo.com/pricing/.';
  }
  const lead = facts.length > 0 ? `${known.lead} (${facts.join(', ')}).` : `${known.lead}.`;
  return advice === '' ? lead : `${lead} ${advice}`;
}

/**
 * Escape workflow-command data the way `@actions/core` does (`command.ts`, `escapeData`), so a
 * value cannot end the command or start a second one.
 */
function escapeData(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/**
 * A pattern for the key and every percent-escaped spelling of it, in either hex case, so
 * `cdojo%5Fkey` and `cdojo%5fkey` are found as well as `cdojo_key`.
 */
function secretPattern(secret) {
  const chars = [...secret].map((char) => {
    const literal = char.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
    const code = char.codePointAt(0);
    if (code > 0x7f) return literal;
    const hex = code
      .toString(16)
      .padStart(2, '0')
      .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
    return `(?:${literal}|%${hex})`;
  });
  return new RegExp(chars.join(''), 'g');
}

/**
 * Break the legacy `##[` command prefix, which the runner's legacy parser looks for anywhere in a
 * line (`ActionCommand.cs`, `TryParse`).
 */
function breakLegacyCommands(line) {
  return line.replace(/##\[/g, '## [');
}

/**
 * Break every command marker in a plain log line: a `::` at its start after leading whitespace,
 * which is where `TryParseV2` reads one, and the legacy prefix anywhere. A `::` later in the line
 * is left alone, because it is data the runner never parses, such as an IPv6 host in a report link.
 */
function plainLine(line) {
  return breakLegacyCommands(line.replace(/^(\s*):(?=:)/, '$1: '));
}

/**
 * The one log writer and the one output writer for a run.
 *
 * Defence in depth: the lines this file builds are fixed sentences around checked fields, and the
 * writer still treats each as hostile. Every write removes the key first, read straight from the
 * input so it is known before anything is validated, from the full value. Each destination is then
 * encoded for its own format, so a value keeps its meaning where it is data:
 *
 * - a plain log line is flattened to one line and its command markers broken (`plainLine`);
 * - an `::error::` annotation's data is flattened, its legacy prefix broken, and escaped the way
 *   `@actions/core` escapes command data, so a `::` inside it stays data;
 * - an output is appended to `GITHUB_OUTPUT` in the heredoc form `@actions/core` writes, with a
 *   random delimiter the value may not contain, and nothing else changed.
 *
 * Standalone (`github: false`), every line is plain and `setOutput` does nothing.
 */
function createWriters({ github, env, write, appendFile }) {
  const secret = trimmed(env.INPUT_API_KEY);
  const pattern = secret === '' ? null : secretPattern(secret);
  const redact = (text) => (pattern ? String(text).replace(pattern, REDACTED) : String(text));
  const oneLine = (text) => redact(text).replace(/[\r\n]+/g, ' ');
  const writeLine = (line) => write(`${line}\n`);
  const plain = (text) => writeLine(plainLine(oneLine(text)));
  return {
    // A plain line is not a command, so it is printed as `@actions/core`'s `info` prints it.
    log: plain,
    fail: (text) =>
      github
        ? writeLine(`::error::${escapeData(breakLegacyCommands(oneLine(text)))}`)
        : plain(text),
    setOutput: (name, value) => {
      if (!github) return;
      const file = env.GITHUB_OUTPUT;
      if (!file) return;
      const text = redact(value);
      const delimiter = `ghadelimiter_${randomUUID()}`;
      if (text.includes(delimiter)) throw new Error('An output value held its own delimiter.');
      appendFile(file, `${name}<<${delimiter}\n${text}\n${delimiter}\n`);
    },
  };
}

/**
 * Run once with real I/O and answer with the exit code. Of the shipped files, only
 * `github-entry.js` sets `github`. Injected I/O lets tests drive the real writers without a child
 * process.
 */
async function main({
  github = false,
  env = process.env,
  write = (text) => process.stdout.write(text),
  appendFile = fs.appendFileSync,
  fetch = (url, { timeoutMs, ...init }) =>
    globalThis.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  const writers = createWriters({ github, env, write, appendFile });
  try {
    return await runConformance({ env, fetch, sleep, now, ...writers });
  } catch {
    // A bug in this file. The build learned nothing about the partner, so it exits with the
    // no-answer code. The error's message is never printed: it can quote a value it was given.
    writers.fail(
      'The conformance run could not be completed because this Action hit an error of its own. Treat this as no answer.'
    );
    return EXIT_NO_ANSWER;
  }
}

module.exports = {
  PRODUCTION_READ_ONLY_REASON,
  GRADED_TERMINAL_STATUSES,
  UNGRADED_TERMINAL_STATUSES,
  IN_FLIGHT_STATUSES,
  TERMINAL_STATUSES,
  EXIT_CHECKS_FAILED,
  EXIT_NO_ANSWER,
  MAX_REQUEST_RETRIES,
  DEFAULT_RETRY_AFTER_MS,
  RUNS_PAGE_PATH,
  RUN_QUERY_PARAM,
  RUNS_API_PATH,
  MAX_WAIT_SECONDS,
  REPORT_ID_PATTERN,
  GIREVE_OUTCOMES,
  PLAN_FOR_CAPABILITY,
  retryAfterMs,
  runConformance,
  createWriters,
  main,
};

if (require.main === module) {
  main({ github: false }).then((code) => {
    process.exitCode = code;
  });
}
