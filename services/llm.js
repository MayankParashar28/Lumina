// Every Gemini text call goes through here, so a busy or slow model doesn't
// fail the feature for the writer:
//
//   - each attempt has a timeout (the request is aborted, not just ignored)
//   - only errors that can pass are retried: 429, 500, 502, 503, 504, 529,
//     timeouts and network failures; a bad request or a bad key fails at once
//   - retries back off exponentially with jitter, and honour Google's
//     RetryInfo delay (its retry-after); a long delay skips straight to the
//     next model instead of making the writer wait
//   - when a model is still failing, the next one in the chain is tried
//   - one overall time budget per call, so retries never run on for minutes
//
// The chain, from environment variables (no new accounts or providers):
//   1. GOOGLE_GEMINI_MODEL (default gemini-2.5-flash) with the main key
//   2. GOOGLE_GEMINI_FALLBACK_MODEL (default gemini-2.5-flash-lite) with the
//      light key, or the main key when there is no light key
// A different model is the useful fallback: Google's 503 "high demand" is
// about one model, so the same model on another key would fail the same way.
//
// `light: true` (moderation, tags, comment suggestions) starts on the light
// key, as those calls did before, so they don't use up the main key's quota.
//
// Logged: which model answered and why a fallback happened. Never logged:
// keys or prompts.
const { GoogleGenerativeAI } = require("@google/generative-ai");
const logger = require("./logger");

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 529]);
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const MAX_WAIT_MS = 3000; // longest we will sleep before retrying the same model

class LlmError extends Error {
  constructor(message, { status, code, retryable = false, cause } = {}) {
    super(message);
    this.name = "LlmError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    if (cause) this.cause = cause;
  }
}

// ── seams for tests ─────────────────────────────────────────────────────────

let clientFactory = (key) => new GoogleGenerativeAI(key);
let sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let random = Math.random;
const clients = new Map();
const clientFor = (key) => {
  if (!clients.has(key)) clients.set(key, clientFactory(key));
  return clients.get(key);
};

// ── the chain ───────────────────────────────────────────────────────────────

function chain({ light = false } = {}) {
  const main = process.env.GOOGLE_GEMINI_API_KEY;
  const lightKey = process.env.GOOGLE_GEMINI_KEY_LIGHT;
  const primary = process.env.GOOGLE_GEMINI_MODEL || "gemini-2.5-flash";
  const fallback = process.env.GOOGLE_GEMINI_FALLBACK_MODEL || "gemini-2.5-flash-lite";
  const steps = light
    ? [{ model: primary, key: lightKey || main }, { model: fallback, key: main || lightKey }]
    : [{ model: primary, key: main || lightKey }, { model: fallback, key: lightKey || main }];
  const seen = new Set();
  return steps.filter((s) => {
    const id = `${s.model}|${s.key}`;
    if (!s.key || !s.model || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const enabled = () => chain().length > 0;

// ── errors ──────────────────────────────────────────────────────────────────

// Google puts the wait in errorDetails: { "@type": ".../google.rpc.RetryInfo", retryDelay: "32s" }.
function retryAfterMs(err) {
  const details = Array.isArray(err && err.errorDetails) ? err.errorDetails : [];
  for (const d of details) {
    const m = /^(\d+(?:\.\d+)?)s$/.exec(String((d && d.retryDelay) || ""));
    if (m) return Math.round(parseFloat(m[1]) * 1000);
  }
  const header = err && err.headers && (err.headers["retry-after"] || (err.headers.get && err.headers.get("retry-after")));
  if (header && /^\d+$/.test(String(header))) return Number(header) * 1000;
  return null;
}

function classify(err) {
  if (err instanceof LlmError) return err;
  const status = Number(err && err.status) || undefined;
  const code = (err && (err.code || (err.cause && err.cause.code))) || undefined;
  const msg = String((err && err.message) || err);
  const aborted = (err && err.name === "AbortError") || /aborted|timed out/i.test(msg);
  const network = NETWORK_CODES.has(code) || /fetch failed|network|socket hang up/i.test(msg);
  const retryable = (status && RETRYABLE_STATUS.has(status)) || aborted || (!status && network);
  return new LlmError(msg.slice(0, 300), {
    status,
    code: aborted ? "TIMEOUT" : code,
    retryable: !!retryable,
    cause: err,
  });
}

const reasonOf = (e) => (e.status ? String(e.status) : e.code || "error");

// ── one attempt ─────────────────────────────────────────────────────────────

async function attempt(step, prompt, { json, temperature, timeoutMs }) {
  const generationConfig = {};
  if (json) generationConfig.responseMimeType = "application/json";
  if (temperature !== undefined) generationConfig.temperature = temperature;
  const model = clientFor(step.key).getGenerativeModel(
    { model: step.model, ...(Object.keys(generationConfig).length ? { generationConfig } : {}) },
    { timeout: timeoutMs }
  );
  // The SDK aborts the request at `timeout`; the race is a backstop in case a
  // stalled body read never notices.
  let timer;
  const backstop = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new LlmError(`timed out after ${timeoutMs}ms`, { code: "TIMEOUT", retryable: true })), timeoutMs + 500);
    timer.unref && timer.unref();
  });
  try {
    const result = await Promise.race([model.generateContent(prompt), backstop]);
    return result.response.text();
  } finally {
    clearTimeout(timer);
  }
}

// ── the call ────────────────────────────────────────────────────────────────

/**
 * Generate text with retries and model fallback.
 * @param {string} prompt
 * @param {object} [o]
 * @param {boolean} [o.json]        ask for a JSON response
 * @param {number}  [o.temperature]
 * @param {number}  [o.timeoutMs]   per attempt (default 20s)
 * @param {number}  [o.budgetMs]    for the whole call, retries included (default 2.5 x timeout)
 * @param {number}  [o.attempts]    per model (default 2)
 * @param {boolean} [o.light]       start on the light key
 * @param {string}  [o.purpose]     for the logs, e.g. "titles"
 * @returns {Promise<{ text: string, model: string, fellBack: boolean }>}
 * @throws {LlmError} with .status of the last failure, when every model failed
 */
async function generate(prompt, o = {}) {
  const { json = false, temperature, timeoutMs = 20000, attempts = 2, light = false, purpose = "ai" } = o;
  const budgetMs = o.budgetMs || Math.round(timeoutMs * 2.5);
  const steps = chain({ light });
  if (!steps.length) throw new LlmError("AI is not configured on this server.", { code: "NOT_CONFIGURED" });

  const deadline = Date.now() + budgetMs;
  let last = null;

  for (let s = 0; s < steps.length; s++) {
    const step = steps[s];
    for (let a = 1; a <= attempts; a++) {
      const left = deadline - Date.now();
      if (left < 1000) break;
      try {
        const text = await attempt(step, prompt, { json, temperature, timeoutMs: Math.min(timeoutMs, left) });
        if (s > 0 || a > 1) {
          logger.info(`AI ${purpose}: answered by ${step.model}${s > 0 ? ` (fallback after ${reasonOf(last)})` : ` on attempt ${a}`}`);
        }
        return { text, model: step.model, fellBack: s > 0 };
      } catch (raw) {
        last = classify(raw);
        if (!last.retryable) {
          logger.warn(`AI ${purpose}: ${step.model} failed (${reasonOf(last)}), not retryable`);
          throw last;
        }
        if (a === attempts) break; // on to the next model
        const asked = retryAfterMs(raw);
        if (asked !== null && asked > MAX_WAIT_MS) {
          logger.warn(`AI ${purpose}: ${step.model} ${reasonOf(last)}, asked to wait ${Math.round(asked / 1000)}s; trying the next model`);
          break;
        }
        const backoff = asked !== null ? asked : Math.min(MAX_WAIT_MS, 400 * 2 ** (a - 1)) + Math.floor(random() * 300);
        if (Date.now() + backoff >= deadline - 1000) break;
        logger.warn(`AI ${purpose}: ${step.model} ${reasonOf(last)}, retrying in ${backoff}ms`);
        await sleep(backoff);
      }
    }
    if (s < steps.length - 1 && last) {
      logger.warn(`AI ${purpose}: ${step.model} still failing (${reasonOf(last)}), falling back to ${steps[s + 1].model}`);
    }
  }
  throw last || new LlmError("The AI didn't answer in time.", { code: "TIMEOUT", retryable: true });
}

/**
 * Retries for calls that must stay on one model (embeddings: vectors from
 * different models can't be compared, so there is no fallback for them).
 */
async function withRetries(fn, { attempts = 3, purpose = "ai" } = {}) {
  let last;
  for (let a = 1; a <= attempts; a++) {
    try {
      return await fn();
    } catch (raw) {
      last = classify(raw);
      if (!last.retryable || a === attempts) throw last;
      const asked = retryAfterMs(raw);
      if (asked !== null && asked > MAX_WAIT_MS) throw last;
      const backoff = asked !== null ? asked : Math.min(MAX_WAIT_MS, 400 * 2 ** (a - 1)) + Math.floor(random() * 300);
      logger.warn(`AI ${purpose}: ${reasonOf(last)}, retrying in ${backoff}ms`);
      await sleep(backoff);
    }
  }
  throw last;
}

module.exports = {
  generate,
  withRetries,
  enabled,
  chain,
  LlmError,
  _test: {
    setClientFactory(fn) { clientFactory = fn; clients.clear(); },
    setSleep(fn) { sleep = fn; },
    setRandom(fn) { random = fn; },
    reset() {
      clientFactory = (key) => new GoogleGenerativeAI(key);
      sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      random = Math.random;
      clients.clear();
    },
  },
};
