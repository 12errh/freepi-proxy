import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Short queue budget so a wedged slot fails the follow-up request in a test run.
process.env.HOME = await mkdtemp(join(tmpdir(), "freepi-proxy-handlers-test-"));
process.env.FREEPI_QUEUE_TIMEOUT_MS = "1500";
process.env.FREEPI_SLOT_RELEASE_FALLBACK_MS = "60000";
const { handleCompletions } = await import("../src/proxy.ts");
const { handleAnthropicMessages } = await import("../src/anthropic.ts");
const { resetAccountSlot } = await import("../src/state.ts");

type Ctx = Parameters<typeof handleCompletions>[1];

interface UpstreamCallRecord {
  body: string;
}

function fakeCtx(responses: Array<() => Response>): { ctx: Ctx; calls: UpstreamCallRecord[] } {
  const calls: UpstreamCallRecord[] = [];
  const ctx = {
    upstream: {
      completions: async (_jwt: string, body: string): Promise<Response> => {
        calls.push({ body });
        const next = responses.shift();
        if (!next) throw new Error("unexpected extra upstream call");
        return next();
      },
      runAdCycle: () => {},
      stats: async () => null,
      multiplier: () => 1,
    },
    tracker: { add: async () => {}, reconcile: () => {} },
    state: {
      token: { token: "jwt" },
      sessionId: "session-old",
      lastCreditDiffAt: Date.now(),
      lastSettledUsd: null,
      lastSettleAt: 0,
    },
  };
  return { ctx: ctx as unknown as Ctx, calls };
}

const completionResponse = (text: string, cachedTokens = 0) => () =>
  new Response(JSON.stringify({
    id: "resp1",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 2,
      prompt_tokens_details: { cached_tokens: cachedTokens },
    },
  }), { headers: { "content-type": "application/json" } });

const openAiRequest = (): Request =>
  new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
  });

const anthropicRequest = (): Request =>
  new Request("http://localhost/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "deepseek-v4.1-flash",
      max_tokens: 5,
      messages: [{ role: "user", content: "hi" }],
    }),
  });

beforeEach(() => resetAccountSlot());

/** The slot must be free again: the follow-up has to reach upstream. A wedged
 * slot makes it queue until the timeout and answer 502 without calling out. */
async function assertSlotFree(second: Promise<Response>, calls: UpstreamCallRecord[]): Promise<void> {
  await second;
  assert.equal(calls.length, 2, "the next request reached upstream instead of waiting on a wedged slot");
}

test("UC-1: the OpenAI handler frees the slot on a non-streaming success", async () => {
  const { ctx, calls } = fakeCtx([completionResponse("ok"), completionResponse("ok")]);
  const first = await handleCompletions(openAiRequest(), ctx);
  assert.equal(first.status, 200);
  const body = await first.json() as { choices: Array<{ message: { content: string } }> };
  assert.equal(body.choices[0]!.message.content, "ok");

  await assertSlotFree(handleCompletions(openAiRequest(), ctx), calls);
  assert.equal(calls.length, 2);
});

test("UC-2: the OpenAI handler frees the slot after an upstream error", async () => {
  const { ctx, calls } = fakeCtx([
    () => new Response('{"code":"daily_cap","message":"used up"}', { status: 429 }),
    completionResponse("ok"),
  ]);
  const first = await handleCompletions(openAiRequest(), ctx);
  assert.equal(first.status, 429);

  await assertSlotFree(handleCompletions(openAiRequest(), ctx), calls);
});

test("UC-3: the Anthropic handler frees the slot and reports cache reads", async () => {
  const { ctx, calls } = fakeCtx([completionResponse("ok", 4), completionResponse("ok", 4)]);
  const first = await handleAnthropicMessages(anthropicRequest(), ctx);
  assert.equal(first.status, 200);
  // Cached prefix must reach the client through the whole handler, not only
  // through the translator unit test.
  const body = await first.json() as { usage: Record<string, number> };
  assert.deepEqual(body.usage, {
    input_tokens: 6, cache_read_input_tokens: 4, cache_creation_input_tokens: 0, output_tokens: 2,
  });

  await assertSlotFree(handleAnthropicMessages(anthropicRequest(), ctx), calls);
});

test("UC-4: the Anthropic handler frees the slot after an upstream error", async () => {
  const { ctx, calls } = fakeCtx([
    () => new Response('{"code":"daily_cap","message":"used up"}', { status: 429 }),
    completionResponse("ok"),
  ]);
  const first = await handleAnthropicMessages(anthropicRequest(), ctx);
  assert.equal(first.status, 429);

  await assertSlotFree(handleAnthropicMessages(anthropicRequest(), ctx), calls);
});
