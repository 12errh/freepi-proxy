// Shared runtime state: token lifecycle, live stats, credit-diff attribution.

import {
  CATALOG_REFRESH_MS, STATS_POLL_MS, CREDITS_PER_USD, SESSION_ID_PATH,
  getCompletionQueueTimeoutMs, CONCURRENT_RETRIES, CONCURRENT_RETRY_MS,
  getSlotReleaseFallbackMs,
} from "./config.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { checkToken, loadJwt, saveJwt } from "./token.ts";
import type { TokenState } from "./token.ts";
import { Upstream } from "./upstream.ts";
import type { MeStats } from "./upstream.ts";
import type { Tracker } from "./track.ts";

export interface AppState {
  token: TokenState;
  live: MeStats | null;
  liveAt: number;
  sessionId: string;
  startedAt: number;
  lastCreditDiffAt: number;
  lastCreditDiff: number;
  /** server-owned notice (e.g. ads paused) from /me */
  notice: string | null;
  /** last settled spent_usd_today seen from /me/stats */
  lastSettledUsd: number | null;
  /** start of the window the next settlement will cover */
  lastSettleAt: number;
}

export interface Ctx {
  upstream: Upstream;
  tracker: Tracker;
  state: AppState;
  /** base64url Gravity context for ad attribution; undefined if pixel unavailable. */
  getGravityContext?: () => string | undefined;
}

/** Stable per-install session id: reuse across restarts so the server does not
 * count every proxy launch as a new concurrent session (account limit is 4). */
async function loadSessionId(): Promise<string> {
  try {
    const id = (await readFile(SESSION_ID_PATH, "utf8")).trim();
    if (id) return id;
  } catch {}
  const id = crypto.randomUUID();
  try {
    await mkdir(dirname(SESSION_ID_PATH), { recursive: true });
    await writeFile(SESSION_ID_PATH, id);
  } catch { /* best effort */ }
  return id;
}

// ---------- upstream sessions ----------
//
// free-pi meters a *session* (one `free-pi-cli` run, identified by
// x-session-id), not only a single request. If a session exhausts its
// context/token budget the backend may answer later completions with
// `context_too_long` ("This conversation is too long. Run /compact or start a
// new session with /new.") — a smaller prompt (a freshly compacted
// conversation) does not help, because the session itself is spent, not the
// request. The upstream bug that triggered this well below the 200k window is
// fixed; the rotation below stays as a defensive fallback.
//
// The CLI never notices: it starts a new session on every launch. This proxy
// persists one session id forever to hold a single concurrent-session slot, so
// a long agent run could otherwise wedge itself. We retire a spent session and
// replay the request on a fresh one instead, which is what makes compaction
// work again.

/** Session-level rejections. Deliberately excludes `concurrent_session`, which
 * is about the account's slot count — rotating more sessions would only make
 * that worse. The last branch is free-pi's real spent-context rejection:
 * `{"code":"context_too_long","message":"This conversation is too long…"}`.
 * A provider's per-request "maximum context length is N tokens" is not matched
 * on purpose: a fresh session would not make an oversized request fit. */
const SESSION_EXHAUSTED =
  /session[\s_-]*(?:is[\s_-]*)?too[\s_-]*long|session_too_long|session[\s_-]*(?:token[\s_-]*)?(?:limit|budget|quota|cap)\b|session[\s_-]*(?:exhausted|spent)|(?:context|conversation)[\s_-]*(?:is[\s_-]*)?too[\s_-]*long/i;

export function isSessionTooLong(status: number, body: string): boolean {
  if (status < 400) return false;
  if (/concurrent[\s_-]*session/i.test(body)) return false;
  return SESSION_EXHAUSTED.test(body);
}

/** Retire the current upstream session and persist a fresh one. The old
 * session's lease is left to expire; it is already unusable. */
export async function rotateSession(state: AppState, reason: string): Promise<string> {
  const previous = state.sessionId;
  const id = crypto.randomUUID();
  state.sessionId = id;
  try {
    await mkdir(dirname(SESSION_ID_PATH), { recursive: true });
    await writeFile(SESSION_ID_PATH, id);
  } catch { /* the in-memory rotation is enough for this run */ }
  console.warn(`[freepi-proxy] upstream session rotated (${reason}); retired ${previous}`);
  return id;
}

export interface SessionCompletion {
  /** upstream response for the attempt that was returned to the client */
  upstream: Response;
  /** session id that response came from */
  sessionId: string;
  /** true when the first attempt was rejected and the request was replayed */
  retried: boolean;
  /** hand the account slot back; idempotent, must be called on every exit path */
  releaseSlot: () => void;
}

// ---------- account concurrency ----------
//
// free-pi meters one completion at a time per account and answers a second
// request with `{"code":"concurrent"}` before it starts. The ad cycle
// (GET /ads/next, POST /ads/impression) spends that same slot. Two clients —
// a subagent beside the main turn, a second Claude Code session, an OpenAI
// tool — therefore collide unless the proxy forwards them in line.
//
// The queue below is that account's slot: one turn in flight, the rest wait
// FIFO. The slot is handed straight to the next waiter on release — waking by
// array index would let a waiter that already gave up (abort/timeout) swallow
// the hand-off, since a dead promise cannot refuse a wake-up.

interface TurnSlot {
  /** resolves when this slot is handed on; the waiter that gets it owns it */
  whenFreed: Promise<void>;
  signalFreed: () => void;
  isFreed: boolean;
}

let currentSlot: TurnSlot | null = null;
const waiters: Array<TurnSlot> = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTurnSlot(): TurnSlot {
  let resolveWhenFreed!: () => void;
  const slot: TurnSlot = {
    whenFreed: new Promise<void>((resolve) => { resolveWhenFreed = resolve; }),
    signalFreed: () => {
      if (slot.isFreed) return;
      slot.isFreed = true;
      resolveWhenFreed();
    },
    isFreed: false,
  };
  return slot;
}

function removeWaiter(slot: TurnSlot): boolean {
  const index = waiters.indexOf(slot);
  if (index < 0) return false;
  waiters.splice(index, 1);
  return true;
}

interface Interruption {
  promise: Promise<never>;
  /** drop the timer and the abort listener once the wait is over */
  cancel: () => void;
}

/** Reject with `messageOnTimeout` after `ms`, or with `messageOnAbort` once
 * `signal` aborts (at once for an already-aborted signal). */
function createInterruption(
  signal: AbortSignal,
  ms: number,
  messageOnTimeout: string,
  messageOnAbort: string,
): Interruption {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectWith: (e: Error) => void = () => {};
  const cleanup = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", handleAbort);
  };
  const handleAbort = () => {
    cleanup();
    rejectWith(new Error(messageOnAbort));
  };
  const promise = new Promise<never>((_, reject) => {
    rejectWith = reject;
    timer = setTimeout(() => {
      cleanup();
      reject(new Error(messageOnTimeout));
    }, ms);
    if (signal.aborted) handleAbort();
    else signal.addEventListener("abort", handleAbort, { once: true });
  });
  return { promise, cancel: cleanup };
}

/** Queue for the account slot and take it. Ownership only ever transfers in
 * `releaseSlot` (which sets `currentSlot` to the next waiter *before* waking
 * it): re-taking it here would let a fresh caller claim the slot in the same
 * tick the hand-off woke someone, and the woken waiter would then overwrite
 * that live holder — two completions in flight. */
async function acquireSlot(signal: AbortSignal): Promise<TurnSlot> {
  if (currentSlot) {
    const waiterSlot = createTurnSlot();
    waiters.push(waiterSlot);
    const interruption = createInterruption(
      signal, getCompletionQueueTimeoutMs(),
      "timed out waiting for the account slot", "client aborted while queued",
    );
    try {
      await Promise.race([waiterSlot.whenFreed, interruption.promise]);
    } catch (e: unknown) {
      // releaseSlot may already have handed this waiter the slot (it woke it
      // and moved `currentSlot` to it) before the interruption rejected: that
      // slot is ours now and would otherwise be stuck until the watchdog.
      if (!removeWaiter(waiterSlot) && currentSlot === waiterSlot) releaseSlot(waiterSlot);
      throw e;
    } finally {
      interruption.cancel();
    }
    return waiterSlot;
  }
  const slot = createTurnSlot();
  currentSlot = slot;
  return slot;
}

/** Drop every waiter without handing the slot on; tests only. */
export function resetAccountSlot(): void {
  currentSlot?.signalFreed();
  currentSlot = null;
  waiters.length = 0;
}

/** Free the slot and hand it to the longest-waiting live request. Must run
 * exactly once per slot — `acquireSlot` returns an idempotent wrapper. */
function releaseSlot(slot: TurnSlot): void {
  if (currentSlot !== slot) return;
  const nextSlot = waiters.shift() ?? null;
  currentSlot = nextSlot;
  slot.signalFreed();
  nextSlot?.signalFreed();
}

/** Rebuild a failed response whose body we had to consume to classify it. */
function replayed(res: Response, body: string): Response {
  const headers = new Headers();
  const ctype = res.headers.get("content-type");
  if (ctype) headers.set("content-type", ctype);
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/** Per-account `{"code":"concurrent"}` — the slot was taken between the queue
 * check and the upstream call. Not a session problem, so the same request on
 * the same session is retried after a short pause. */
function isConcurrent(status: number, body: string): boolean {
  if (status < 400) return false;
  return /concurrent/i.test(body) && !/concurrent[\s_-]*session/i.test(body);
}

/** Send one completion as a CLI-style turn (ad cycle + turn id on the current
 * session). If upstream reports the session itself is spent, retire it and
 * replay the same body once on a fresh session. */
export async function completeWithSessionRetry(
  ctx: Ctx,
  jwt: string,
  body: string,
  signal: AbortSignal,
): Promise<SessionCompletion> {
  // Take the account slot before bumping the turn id or running the ad cycle:
  // both are metered against the same per-account concurrency as the
  // completion, so a queued request must not touch them ahead of its turn.
  const slot = await acquireSlot(signal);
  try {
    const send = async (sessionId: string): Promise<Response> => {
      const turnId = crypto.randomUUID();
      // The ad cycle must run for this turn id on this session, or upstream
      // pauses the completion with ads_required.
      ctx.upstream.runAdCycle(jwt, sessionId, turnId, ctx.getGravityContext?.());
      return ctx.upstream.completions(jwt, body, signal, {
        sessionId,
        turnId,
        gravityContext: ctx.getGravityContext?.(),
      });
    };

    // The slot frees a beat after the previous stream ends, so a `concurrent`
    // here is a race, not a session problem: replay the same body.
    let first = await send(ctx.state.sessionId);
    let text = "";
    for (let attempt = 0; !first.ok && attempt < CONCURRENT_RETRIES; attempt++) {
      text = await first.text().catch(() => "");
      if (!isConcurrent(first.status, text)) break;
      await sleep(CONCURRENT_RETRY_MS * (attempt + 1));
      first = await send(ctx.state.sessionId);
      text = "";
    }

    const release = createSlotRelease(slot);
    if (first.ok) return { upstream: first, sessionId: ctx.state.sessionId, retried: false, releaseSlot: release };

    if (!text) text = await first.text().catch(() => "");
    if (!isSessionTooLong(first.status, text)) {
      return { upstream: replayed(first, text), sessionId: ctx.state.sessionId, retried: false, releaseSlot: release };
    }

    const sessionId = await rotateSession(ctx.state, `upstream ${first.status}: ${text.slice(0, 120)}`);
    const second = await send(sessionId);
    return { upstream: second, sessionId, retried: true, releaseSlot: release };
  } catch (e) {
    releaseSlot(slot);
    throw e;
  }
}

/** Hand the slot on when the caller is done with the response. The watchdog
 * only covers a caller that never reports at all (a route that discards the
 * body); it must stay above the longest real stream. */
function createSlotRelease(slot: TurnSlot): () => void {
  let isReleased = false;
  const release = () => {
    if (isReleased) return;
    isReleased = true;
    clearTimeout(timer);
    releaseSlot(slot);
  };
  const timer = setTimeout(release, getSlotReleaseFallbackMs());
  timer.unref();
  return release;
}

export async function bootState(): Promise<AppState> {
  const token = await loadJwt();
  const st: TokenState = { token, status: token ? "unknown" : "missing", checkedAt: 0 };
  return {
    token: st,
    live: null,
    liveAt: 0,
    sessionId: await loadSessionId(),
    startedAt: Date.now(),
    lastCreditDiffAt: 0,
    lastCreditDiff: 0,
    notice: null,
    lastSettledUsd: null,
    lastSettleAt: Date.now(),
  };
}

/** Validate the stored token and record status/handle. */
export async function refreshTokenState(state: AppState): Promise<void> {
  if (!state.token.token) {
    state.token = { token: null, status: "missing", checkedAt: Date.now() };
    return;
  }
  const r = await checkToken(state.token.token);
  if (r.ok) {
    state.token = { token: state.token.token, status: "ok", handle: r.handle, checkedAt: Date.now() };
  } else {
    state.token = { token: state.token.token, status: r.code === "rejected" ? "rejected" : "unknown", checkedAt: Date.now() };
  }
}

/** Pull authoritative /me/stats and return remaining_credits_today. */
export async function pollStats(ctx: Ctx): Promise<MeStats | null> {
  const jwt = ctx.state.token.token;
  if (!jwt) return null;
  try {
    const s = await ctx.upstream.stats(jwt);
    if (s) {
      ctx.state.live = s;
      ctx.state.liveAt = Date.now();
    } else {
      console.error("[freepi-proxy] pollStats: upstream returned no stats");
    }
    return s;
  } catch (e) {
    console.error("[freepi-proxy] pollStats failed:", e instanceof Error ? e.message : e);
    return null;
  }
}

/** After usage: check whether the server's settled spend meter has moved.
 * The server meters request_count and tokens live, but settles USD/credits on
 * a delay. When a settlement lands we return the newly settled credits and
 * the window they apply to, so recorded estimates can be reconciled. */
export async function settleSpend(ctx: Ctx, minGapMs: number): Promise<{ credits: number; sinceTs: number } | null> {
  const now = Date.now();
  if (now - ctx.state.lastCreditDiffAt < minGapMs) return null;
  const s = await pollStats(ctx);
  ctx.state.lastCreditDiffAt = now;
  if (!s || typeof s.spent_usd_today !== "number") return null;
  const before = ctx.state.lastSettledUsd;
  ctx.state.lastSettledUsd = s.spent_usd_today;
  if (typeof before !== "number" || s.spent_usd_today <= before) return null;
  const credits = (s.spent_usd_today - before) * CREDITS_PER_USD;
  const sinceTs = ctx.state.lastSettleAt;
  ctx.state.lastSettleAt = now;
  ctx.state.lastCreditDiff = credits;
  return { credits, sinceTs };
}

/** Pull /me for the server-owned notice line (ads paused etc.). */
export async function pollNotice(ctx: Ctx): Promise<void> {
  const jwt = ctx.state.token.token;
  if (!jwt) { ctx.state.notice = null; return; }
  const me = await ctx.upstream.me(jwt);
  ctx.state.notice = me?.notice ?? null;
}

export function startBackgroundLoops(ctx: Ctx, loginSaved: () => void): void {
  // catalog + client version
  void ctx.upstream.refreshCatalog();
  setInterval(() => void ctx.upstream.refreshCatalog(), CATALOG_REFRESH_MS);
  // token check + stats
  void refreshTokenState(ctx.state).then(loginSaved);
  setInterval(() => void refreshTokenState(ctx.state), 5 * 60_000);
  setInterval(() => void pollStats(ctx).catch(() => {}), STATS_POLL_MS);
  void pollStats(ctx).catch(() => {});
  setInterval(() => void pollNotice(ctx).catch(() => {}), STATS_POLL_MS);
  void pollNotice(ctx).catch(() => {});
}

/** Called by the login manager after a successful device flow. */
export function onLoginToken(ctx: Ctx): (token: string) => void {
  return (token: string) => {
    void saveJwt(token).then(() => {
      ctx.state.token = { token, status: "ok", checkedAt: Date.now() };
      void pollStats(ctx).catch(() => {});
    });
  };
}
