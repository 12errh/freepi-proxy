import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// config.ts resolves ~/.freepi-proxy when it is imported, so point HOME at a
// temp dir first: rotating a session in a test must not touch the real proxy.
process.env.HOME = await mkdtemp(join(tmpdir(), "freepi-proxy-test-"));
process.env.FREEPI_QUEUE_TIMEOUT_MS = "1500";
process.env.FREEPI_SLOT_RELEASE_FALLBACK_MS = "60000";
const { completeWithSessionRetry, isSessionTooLong, resetAccountSlot } = await import("../src/state.ts");

// The account slot is module state shared by every case here.
beforeEach(() => resetAccountSlot());

type Ctx = Parameters<typeof completeWithSessionRetry>[0];

function fakeCtx(responses: Array<() => Response>): {
  ctx: Ctx;
  calls: Array<{ sessionId?: string; turnId?: string }>;
} {
  const calls: Array<{ sessionId?: string; turnId?: string }> = [];
  const ctx = {
    upstream: {
      completions: async (
        _jwt: string,
        _body: string,
        _signal: AbortSignal,
        opts?: { sessionId?: string; turnId?: string },
      ): Promise<Response> => {
        calls.push({ sessionId: opts?.sessionId, turnId: opts?.turnId });
        const next = responses.shift();
        if (!next) throw new Error("unexpected extra upstream call");
        return next();
      },
      runAdCycle: () => {},
    },
    tracker: { add: async () => {}, reconcile: () => {} },
    state: { sessionId: "session-old" },
  };
  return { ctx: ctx as unknown as Ctx, calls };
}

const ok = () => new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', {
  headers: { "content-type": "text/event-stream" },
});
const rejected = (status: number, body: string) => () =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

// Verbatim from ~/.freepi-proxy/requests.jsonl: the rejection free-pi actually
// returns once a session's context budget is spent.
const CONTEXT_TOO_LONG = JSON.stringify({
  code: "context_too_long",
  message: "This conversation is too long. Run /compact or start a new session with /new.",
  error: {
    message: "This conversation is too long. Run /compact or start a new session with /new.",
    code: "context_too_long",
    type: "free_pi_error",
  },
  limit: "context_too_long",
  remaining_credits_today: 15000,
  allowance_credits: 15000,
});

test("recognizes an upstream spent-session rejection", () => {
  assert.equal(isSessionTooLong(400, JSON.stringify({ error: { message: "session is too long" } })), true);
  assert.equal(isSessionTooLong(429, JSON.stringify({ code: "session_too_long" })), true);
  assert.equal(isSessionTooLong(400, '{"error":{"message":"Session is too long: compact and retry."}}'), true);
  assert.equal(isSessionTooLong(413, '{"error":{"message":"Session limit reached"}}'), true);
  assert.equal(isSessionTooLong(400, '{"message":"session token budget exhausted"}'), true);
  assert.equal(isSessionTooLong(413, CONTEXT_TOO_LONG), true, "free-pi's real context_too_long body");
});

test("ignores errors that a fresh session would not fix", () => {
  assert.equal(isSessionTooLong(400, '{"code":"daily_cap"}'), false);
  assert.equal(isSessionTooLong(429, '{"code":"rolling_cap"}'), false);
  assert.equal(isSessionTooLong(409, '{"code":"concurrent_session"}'), false);
  assert.equal(
    isSessionTooLong(400, '{"error":{"message":"maximum context length is 1048576 tokens"}}'),
    false,
  );
  assert.equal(isSessionTooLong(200, "session is too long"), false);
});

test("replays the request once on a fresh session after context_too_long", async () => {
  const { ctx, calls } = fakeCtx([rejected(413, CONTEXT_TOO_LONG), ok]);
  const result = await completeWithSessionRetry(ctx, "jwt", '{"messages":[]}', new AbortController().signal);
  result.releaseSlot();

  assert.equal(result.retried, true);
  assert.equal(result.upstream.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.sessionId, "session-old");
  assert.equal(calls[1]!.sessionId, result.sessionId);
  assert.notEqual(result.sessionId, "session-old");
  assert.equal(ctx.state.sessionId, result.sessionId, "the rotated session is kept for later requests");
  assert.ok(calls[0]!.turnId && calls[1]!.turnId, "each attempt gets its own ad-cycle turn");
  assert.notEqual(calls[0]!.turnId, calls[1]!.turnId);
});

test("passes unrelated errors through without rotating the session", async () => {
  const { ctx, calls } = fakeCtx([rejected(429, '{"code":"daily_cap","message":"used up"}')]);
  const result = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  result.releaseSlot();

  assert.equal(result.retried, false);
  assert.equal(result.upstream.status, 429);
  assert.equal(await result.upstream.text(), '{"code":"daily_cap","message":"used up"}');
  assert.equal(calls.length, 1);
  assert.equal(ctx.state.sessionId, "session-old");
});

test("does not retry a successful completion", async () => {
  const { ctx, calls } = fakeCtx([ok]);
  const result = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  result.releaseSlot();

  assert.equal(result.retried, false);
  assert.equal(result.upstream.status, 200);
  assert.equal(calls.length, 1);
});

test("serializes requests: the second one is not sent until the first is released", async () => {
  const { ctx, calls } = fakeCtx([ok, ok]);
  const signal = new AbortController().signal;

  const first = await completeWithSessionRetry(ctx, "jwt", "{}", signal);
  const second = completeWithSessionRetry(ctx, "jwt", "{}", signal);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, 1, "the queued request must not reach upstream");

  first.releaseSlot();
  const secondResult = await second;
  secondResult.releaseSlot();
  assert.equal(calls.length, 2);
  assert.equal(secondResult.upstream.status, 200);
});

test("retries a concurrent rejection on the same session", async () => {
  const concurrent = rejected(429, JSON.stringify({ code: "concurrent", message: "one request at a time" }));
  const { ctx, calls } = fakeCtx([concurrent, ok]);
  const result = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  result.releaseSlot();

  assert.equal(result.upstream.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.sessionId, "session-old", "a concurrent rejection must not rotate the session");
  assert.equal(ctx.state.sessionId, "session-old");
});

// ---------- account slot: every exit path must hand the slot on ----------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForCall(calls: unknown[], count: number, budgetMs = 3_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (calls.length < count && Date.now() < deadline) await sleep(5);
  assert.equal(calls.length, count, "the queued request must reach upstream once the slot is free");
}

/** Abortable body: stands in for a client that hangs up mid-stream. */
function abortingBody(signal: AbortSignal): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
      signal.addEventListener("abort", () => {
        controller.error(new Error("client hung up"));
      }, { once: true });
    },
  }, { highWaterMark: 0 });
}

test("UC-1: abort while queued does not swallow the next release", async () => {
  const { ctx, calls } = fakeCtx([ok, ok]);
  const first = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  const aborted = new AbortController();
  const waiter = completeWithSessionRetry(ctx, "jwt", "{}", aborted.signal);
  await sleep(20);
  aborted.abort();
  await assert.rejects(waiter, /aborted while queued/);

  const third = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  first.releaseSlot();
  await waitForCall(calls, 2);
  const thirdResult = await third;
  thirdResult.releaseSlot();
  assert.equal(thirdResult.upstream.status, 200);
});

test("UC-2: a timed-out waiter does not block the queue for later requests", async () => {
  const { ctx, calls } = fakeCtx([ok, ok]);
  const first = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  const timedOut = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  await assert.rejects(timedOut, /timed out waiting for the account slot/);
  const third = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  first.releaseSlot();
  await waitForCall(calls, 2);
  const thirdResult = await third;
  thirdResult.releaseSlot();
  assert.equal(thirdResult.upstream.status, 200);
});

test("UC-4: a client that hangs up mid-stream frees the slot for the next request", async () => {
  const clientSignal = new AbortController();
  const body = abortingBody(clientSignal.signal);
  const { ctx, calls } = fakeCtx([() => new Response(body, { headers: { "content-type": "text/event-stream" } }), ok]);
  const first = await completeWithSessionRetry(ctx, "jwt", "{}", clientSignal.signal);

  const reader = first.upstream.body!.getReader();
  await reader.read();
  const second = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  await sleep(20);
  assert.equal(calls.length, 1, "the slot is held while the body is still being read");

  clientSignal.abort();
  await assert.rejects(reader.read());
  first.releaseSlot();

  await waitForCall(calls, 2);
  const secondResult = await second;
  secondResult.releaseSlot();
  assert.equal(secondResult.upstream.status, 200);
});

test("UC-5: waking a waiter passes the slot on instead of leaving it idle", async () => {
  const { ctx, calls } = fakeCtx([ok, ok, ok]);
  const first = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  const second = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  const third = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  first.releaseSlot();
  await waitForCall(calls, 2);
  const secondResult = await second;
  secondResult.releaseSlot();
  await waitForCall(calls, 3);
  const thirdResult = await third;
  thirdResult.releaseSlot();
  assert.equal(thirdResult.upstream.status, 200);
});

test("UC-6: the release path frees the slot on its own drain, not on the fallback timer", async () => {
  const { ctx, calls } = fakeCtx([ok, ok]);
  const first = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  first.releaseSlot();

  const second = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  await waitForCall(calls, 2, 500).catch(() => {
    assert.fail("the slot must be free before the 60 s fallback fires");
  });
  (await second).releaseSlot();
});

test("UC-7: a caller racing the hand-off in the same tick never gets a second slot", async () => {
  const { ctx, calls } = fakeCtx([ok, ok, ok]);
  const first = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  const queued = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  await sleep(10);

  // Release and start a fresh caller in the same tick: the queued waiter is
  // woken but has not resumed yet. The fresh caller must queue, not jump in.
  first.releaseSlot();
  const racer = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  await waitForCall(calls, 2);
  assert.equal(calls.length, 2, "only the queued waiter may be in flight after the hand-off");
  const queuedResult = await queued;
  await sleep(10);
  assert.equal(calls.length, 2, "the racing caller must still be waiting");

  queuedResult.releaseSlot();
  await waitForCall(calls, 3);
  const racerResult = await racer;
  racerResult.releaseSlot();
});

// Defensive guard: the abort usually wins the race before the hand-off reaches
// the waiter, so this branch is rarely hit via the public API; the test pins
// the invariant that an aborted waiter never leaves the slot wedged.
test("UC-8: aborting right as the slot is handed over releases it, not wedges it", async () => {
  const { ctx, calls } = fakeCtx([ok, ok, ok]);
  const signal = new AbortController();
  const first = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  const aborted = completeWithSessionRetry(ctx, "jwt", "{}", signal.signal);
  await sleep(10);

  first.releaseSlot();
  signal.abort();
  // The abort may lose the race against the hand-off: either way the request
  // must not keep the slot — it goes on to upstream or frees it for the next.
  const abortedResult = await aborted.catch(() => null);
  abortedResult?.releaseSlot();

  const next = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  await waitForCall(calls, 2);
  (await next).releaseSlot();
});
