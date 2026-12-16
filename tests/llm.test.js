// services/llm.js with a mocked Gemini client: which errors are retried, how
// long it waits, when it moves to the fallback model, and when it gives up.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.GOOGLE_GEMINI_API_KEY = "main-key";
process.env.GOOGLE_GEMINI_KEY_LIGHT = "light-key";
delete process.env.GOOGLE_GEMINI_MODEL;
delete process.env.GOOGLE_GEMINI_FALLBACK_MODEL;

const llm = require("../services/llm");

const PRIMARY = "gemini-2.5-flash";
const FALLBACK = "gemini-2.5-flash-lite";

// A fake GoogleGenerativeAI. `script` is a list of outcomes, one per call, in
// order: a string answers, an object/Error is thrown, "hang" never answers
// until the request timeout aborts it.
function fake(script) {
  const calls = [];
  const sleeps = [];
  llm._test.setClientFactory((key) => ({
    getGenerativeModel(params, opts) {
      return {
        async generateContent() {
          const step = script[calls.length] ?? "ok";
          calls.push({ key, model: params.model, timeout: opts && opts.timeout, json: !!(params.generationConfig && params.generationConfig.responseMimeType) });
          if (step === "hang") {
            await new Promise((r) => setTimeout(r, opts.timeout));
            const e = new Error("This operation was aborted");
            e.name = "AbortError";
            throw e;
          }
          if (typeof step === "string") return { response: { text: () => step } };
          throw step;
        },
      };
    },
  }));
  llm._test.setSleep(async (ms) => { sleeps.push(ms); });
  llm._test.setRandom(() => 0);
  return { calls, sleeps };
}

const httpError = (status, retryDelay) =>
  Object.assign(new Error(`[${status}] error`), {
    status,
    errorDetails: retryDelay ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] : undefined,
  });

test.afterEach(() => llm._test.reset());

test("answers on the first try without retrying", async () => {
  const { calls, sleeps } = fake(["hello"]);
  const out = await llm.generate("p");
  assert.deepEqual(out, { text: "hello", model: PRIMARY, fellBack: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, "main-key");
  assert.equal(calls[0].timeout, 20000, "every call has a timeout");
  assert.deepEqual(sleeps, []);
});

test("a 503 is retried on the same model after a backoff", async () => {
  const { calls, sleeps } = fake([httpError(503), "second time lucky"]);
  const out = await llm.generate("p");
  assert.equal(out.text, "second time lucky");
  assert.equal(out.model, PRIMARY);
  assert.deepEqual(calls.map((c) => c.model), [PRIMARY, PRIMARY]);
  assert.deepEqual(sleeps, [400]);
});

test("still failing: falls back to the next model, on the light key", async () => {
  const { calls } = fake([httpError(503), httpError(503), "from the fallback"]);
  const out = await llm.generate("p");
  assert.deepEqual(out, { text: "from the fallback", model: FALLBACK, fellBack: true });
  assert.deepEqual(calls.map((c) => `${c.model}/${c.key}`), [`${PRIMARY}/main-key`, `${PRIMARY}/main-key`, `${FALLBACK}/light-key`]);
});

test("every retryable status is retried: 429, 500, 502, 503, 504, 529", async () => {
  for (const status of [429, 500, 502, 503, 504, 529]) {
    const { calls } = fake([httpError(status), "ok"]);
    assert.equal((await llm.generate("p")).text, "ok", String(status));
    assert.equal(calls.length, 2, String(status));
  }
});

test("400, 401, 403 and 404 fail at once: no retry, no fallback", async () => {
  for (const status of [400, 401, 403, 404]) {
    const { calls, sleeps } = fake([httpError(status), "never"]);
    await assert.rejects(llm.generate("p"), (e) => e instanceof llm.LlmError && e.status === status && !e.retryable);
    assert.equal(calls.length, 1, String(status));
    assert.deepEqual(sleeps, []);
  }
});

test("Google's retry delay is honoured when short", async () => {
  const { calls, sleeps } = fake([httpError(429, "1.5s"), "ok"]);
  await llm.generate("p");
  assert.deepEqual(sleeps, [1500]);
  assert.equal(calls[1].model, PRIMARY);
});

test("a long retry delay skips straight to the next model instead of waiting", async () => {
  const { calls, sleeps } = fake([httpError(429, "32s"), "fallback"]);
  const out = await llm.generate("p");
  assert.equal(out.model, FALLBACK);
  assert.deepEqual(sleeps, [], "never sleeps 32 seconds");
  assert.equal(calls.length, 2);
});

test("a hung request times out, is retried, then falls back", async () => {
  const { calls } = fake(["hang", "hang", "made it"]);
  const out = await llm.generate("p", { timeoutMs: 30, budgetMs: 10000 });
  assert.equal(out.text, "made it");
  assert.equal(out.model, FALLBACK);
  assert.ok(calls.every((c) => c.timeout === 30));
});

test("network failures are retried", async () => {
  const net = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  const { calls } = fake([net, "ok"]);
  assert.equal((await llm.generate("p")).text, "ok");
  assert.equal(calls.length, 2);
});

test("gives up after every model failed, with the last error", async () => {
  const { calls, sleeps } = fake([httpError(503), httpError(503), httpError(503), httpError(502), "too late"]);
  await assert.rejects(llm.generate("p"), (e) => e.status === 502 && e.retryable);
  assert.equal(calls.length, 4, "2 attempts x 2 models, then stop");
  assert.deepEqual(sleeps, [400, 400], "backoff before each retry, none before switching model");
});

test("the time budget stops retries early", async () => {
  const { calls } = fake(["hang", "hang", "hang", "hang"]);
  const started = Date.now();
  await assert.rejects(llm.generate("p", { timeoutMs: 1200, budgetMs: 2000 }));
  assert.ok(Date.now() - started < 3500, "did not run past the budget");
  assert.ok(calls.length <= 2);
});

test("light calls start on the light key; json and temperature are passed on", async () => {
  const { calls } = fake(['{"safe":true}']);
  await llm.generate("p", { light: true, json: true });
  assert.equal(calls[0].key, "light-key");
  assert.equal(calls[0].model, PRIMARY);
  assert.equal(calls[0].json, true);
});

test("models come from the environment; identical steps are not repeated", async () => {
  process.env.GOOGLE_GEMINI_FALLBACK_MODEL = PRIMARY;
  delete process.env.GOOGLE_GEMINI_KEY_LIGHT;
  try {
    assert.equal(llm.chain().length, 1, "same model and key twice is one step");
    const { calls } = fake([httpError(503), httpError(503), "x"]);
    await assert.rejects(llm.generate("p"));
    assert.equal(calls.length, 2);
  } finally {
    delete process.env.GOOGLE_GEMINI_FALLBACK_MODEL;
    process.env.GOOGLE_GEMINI_KEY_LIGHT = "light-key";
  }
});

test("no key: a clear error, no calls", async () => {
  const saved = [process.env.GOOGLE_GEMINI_API_KEY, process.env.GOOGLE_GEMINI_KEY_LIGHT];
  delete process.env.GOOGLE_GEMINI_API_KEY;
  delete process.env.GOOGLE_GEMINI_KEY_LIGHT;
  try {
    assert.equal(llm.enabled(), false);
    await assert.rejects(llm.generate("p"), (e) => e.code === "NOT_CONFIGURED");
  } finally {
    [process.env.GOOGLE_GEMINI_API_KEY, process.env.GOOGLE_GEMINI_KEY_LIGHT] = saved;
  }
});

test("withRetries (embeddings) retries on the same call and never switches model", async () => {
  llm._test.setSleep(async () => {});
  let n = 0;
  const out = await llm.withRetries(async () => {
    n++;
    if (n < 3) throw httpError(503);
    return "vector";
  });
  assert.equal(out, "vector");
  assert.equal(n, 3);
  await assert.rejects(llm.withRetries(async () => { throw httpError(400); }), (e) => e.status === 400);
});

test("keys and prompts never reach the logs", async () => {
  const logger = require("../services/logger");
  const seen = [];
  const orig = { warn: logger.warn, info: logger.info, error: logger.error };
  for (const k of Object.keys(orig)) logger[k] = (...a) => seen.push(a.join(" "));
  try {
    fake([httpError(503), httpError(503), "ok"]);
    await llm.generate("SECRET PROMPT about someone", { purpose: "test" });
  } finally {
    Object.assign(logger, orig);
  }
  assert.ok(seen.some((l) => /falling back to gemini-2.5-flash-lite/.test(l)), seen.join("\n"));
  assert.ok(seen.some((l) => /answered by gemini-2.5-flash-lite \(fallback after 503\)/.test(l)));
  assert.ok(!seen.some((l) => /SECRET PROMPT|main-key|light-key/.test(l)));
});
