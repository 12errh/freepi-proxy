import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Own process (node:test isolates files), so the short fallback does not leak
// into the other queue tests. Production fallback is a 10-minute watchdog.
process.env.HOME = await mkdtemp(join(tmpdir(), "freepi-proxy-fallback-test-"));
process.env.FREEPI_SLOT_RELEASE_FALLBACK_MS = "60";
const { completeWithSessionRetry } = await import("../src/state.ts");

type Ctx = Parameters<typeof completeWithSessionRetry>[0];

function fakeCtx(calls: Array<{ sessionId?: string }>): Ctx {
  return {
    upstream: {
      completions: async (
        _jwt: string,
        _body: string,
        _signal: AbortSignal,
        opts?: { sessionId?: string },
      ): Promise<Response> => {
        calls.push({ sessionId: opts?.sessionId });
        return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      },
      runAdCycle: () => {},
    },
    tracker: { add: async () => {}, reconcile: () => {} },
    state: { sessionId: "session-old" },
  } as unknown as Ctx;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("UC-3: a caller that never reports finishing a body still frees the slot via the watchdog", async () => {
  const calls: Array<{ sessionId?: string }> = [];
  const ctx = fakeCtx(calls);

  await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  const second = completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);
  await sleep(150);

  assert.equal(calls.length, 2, "the watchdog must hand the slot on without a release report");
  (await second).releaseSlot();
});
