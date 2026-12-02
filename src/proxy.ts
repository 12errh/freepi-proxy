// /v1/chat/completions proxy: forwards to free-pi with injected auth, streams
// the response through untouched, and tees usage (tokens) out of the SSE/JSON
// body for the dashboard. Also serves /v1/models from the live catalog.

import { CREDIT_DIFF_MIN_MS, DASHBOARD_URL, EST_CREDITS_PER_TOKEN } from "./config.ts";
import { freeModels } from "./models.ts";
import type { Ctx } from "./state.ts";
import { completeWithSessionRetry, settleSpend } from "./state.ts";

/** Instant local estimate: tokens × model multiplier × calibrated base rate. */
export function estimateCredits(ctx: Ctx, model: string, pt: number, ct: number): number {
  return Math.round((pt + ct) * ctx.upstream.multiplier(model) * EST_CREDITS_PER_TOKEN * 10) / 10;
}

interface Usage { prompt_tokens?: number; completion_tokens?: number }

/** Extract usage from a full non-stream JSON body. */
function usageFromJson(body: string): Usage | null {
  try {
    const j = JSON.parse(body) as { usage?: Usage };
    return j.usage ? { prompt_tokens: j.usage.prompt_tokens, completion_tokens: j.usage.completion_tokens } : null;
  } catch {
    return null;
  }
}

/** Extract the last non-null usage object from an SSE stream text. */
function usageFromSse(buf: string): Usage | null {
  let found: Usage | null = null;
  for (const line of buf.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const j = JSON.parse(payload) as { usage?: Usage | null };
      if (j.usage && (j.usage.prompt_tokens || j.usage.completion_tokens)) found = j.usage;
    } catch { /* partial line */ }
  }
  return found;
}

export function handleModels(ctx: Ctx): Response {
  // The omp custom provider discovers exactly this list. Keep paid and
  // unavailable catalog entries out so provider selection cannot spend
  // allowance unexpectedly.
  const models = freeModels(ctx.upstream.catalog)
    .map((m) => ({
      // OpenAI fields
      id: m.id,
      object: "model",
      owned_by: "free-pi",
      // Anthropic fields (Claude Code and other Anthropic clients read these)
      type: "model",
      display_name: m.display_name || m.name.split(" · ")[0] || m.id,
      created_at: new Date(ctx.upstream.catalog?.fetchedAt ?? Date.now()).toISOString(),
    }));
  return Response.json({
    object: "list",
    data: models,
    has_more: false,
    first_id: models[0]?.id ?? null,
    last_id: models[models.length - 1]?.id ?? null,
  });
}

export async function handleCompletions(req: Request, ctx: Ctx): Promise<Response> {
  const started = Date.now();
  const jwt = ctx.state.token.token;
  if (!jwt) {
    return Response.json(
      { error: { message: "No free-pi token. Open the dashboard to log in: " + DASHBOARD_URL, type: "freepi_proxy_error", code: "no_token" } },
      { status: 401 },
    );
  }

  const raw = await req.text();
  let model = "unknown";
  let isStream = false;
  try {
    const parsed = JSON.parse(raw) as { model?: string; stream?: boolean };
    model = parsed.model ?? model;
    isStream = parsed.stream === true;
  } catch { /* let upstream reject */ }

  const source = new URL(req.url).searchParams.get("source") || "api";

  // Every proxied request is a new CLI-style "turn": the free-pi server links
  // completions to the turn id whose ad cycle ran (measured: a fresh turn id
  // without an ad cycle is paused with ads_required; the turn id that had one
  // completes freely). completeWithSessionRetry mints that turn id, runs the ad
  // cycle, and replays the request on a fresh session if upstream reports that
  // the current session (not this request) is spent.
  let upstream: Response;
  let releaseSlot: (() => void) | undefined;
  try {
    const completion = await completeWithSessionRetry(ctx, jwt, raw, req.signal);
    upstream = completion.upstream;
    releaseSlot = completion.releaseSlot;
  } catch (e) {
    await ctx.tracker.add({
      ts: started, kind: "chat", model, pt: 0, ct: 0, credits: null, ms: Date.now() - started,
      status: 0, source, error: e instanceof Error ? e.message : String(e),
    });
    return Response.json(
      { error: { message: `Upstream connection failed: ${String(e)}`, type: "freepi_proxy_error", code: "network" } },
      { status: 502 },
    );
  }

  // The slot is held until the response body is drained; every exit from here
  // releases it, the streaming branch hands it to the drain's own finally.
  try {
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => "");
      releaseSlot?.();
      await ctx.tracker.add({
        ts: started, kind: "chat", model, pt: 0, ct: 0, credits: null, ms: Date.now() - started,
        status: upstream.status, source, error: text.slice(0, 300),
      });
      // pass upstream error shape through (401 daily caps etc.)
      return new Response(text || JSON.stringify({ error: { message: `upstream HTTP ${upstream.status}`, type: "freepi_proxy_error" } }), {
        status: upstream.status,
        headers: { "content-type": upstream.headers.get("content-type") || "application/json" },
      });
    }

    // ---------- success: stream through, tee usage ----------
    const ctype = upstream.headers.get("content-type") || "application/json";

    if (!upstream.body) {
      return new Response(upstream.body, { status: upstream.status, headers: { "content-type": ctype } });
    }

    const decoder = new TextDecoder();
    let carry = ""; // tail bytes that may split a multi-byte char
    let full = "";  // only populated for non-stream (small)
    let usage: Usage | null = null;

    const tee = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = carry + decoder.decode(chunk, { stream: true });
        if (isStream) {
          usage = usageFromSse(text) ?? usage;
          carry = tailAfterLastNewline(text);
        } else {
          full += text;
          carry = "";
        }
        controller.enqueue(chunk);
      },
      flush() {
        if (isStream) {
          const rest = carry + decoder.decode();
          usage = usageFromSse(rest) ?? usage;
        } else {
          full += decoder.decode();
          usage = usageFromJson(full) ?? usage;
        }
      },
    });

    // Split the parsed stream: one branch to the client, one drained locally to
    // capture usage — pipeTo on a single readable would consume it and the
    // client would receive nothing.
    const [clientStream, drainStream] = upstream.body.pipeThrough(tee).tee();

    // record with an instant estimate; reconcile later when the server settles.
    // The slot goes back before the metering: a slow /me/stats poll must not
    // keep the next request queued behind a body that is already drained.
    const releaseWhenDrained = releaseSlot;
    releaseSlot = undefined;
    void drainStream.pipeTo(new WritableStream({ write() {} })).catch(() => {}).finally(() => {
      releaseWhenDrained?.();
      void (async () => {
        const pt = usage?.prompt_tokens ?? 0;
        const ct = usage?.completion_tokens ?? 0;
        await ctx.tracker.add({
          ts: started, kind: "chat", model,
          pt, ct,
          credits: estimateCredits(ctx, model, pt, ct),
          ms: Date.now() - started, status: upstream.status, source,
        });
        const settle = await settleSpend(ctx, CREDIT_DIFF_MIN_MS);
        if (settle) ctx.tracker.reconcile(settle.credits, settle.sinceTs);
      })();
    });

    return new Response(clientStream, {
      status: upstream.status,
      headers: {
        "content-type": ctype,
        "cache-control": "no-cache",
      },
    });
  } finally {
    releaseSlot?.();
  }
}

function tailAfterLastNewline(text: string): string {
  const i = text.lastIndexOf("\n");
  return i === -1 ? text : text.slice(i + 1);
}
