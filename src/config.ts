// Constants and paths for freepi-proxy. Zero dependencies.

import { homedir } from "node:os";
import { join } from "node:path";

/** free-pi backend, overridable for dev like the CLI does. */
export const BASE_URL = process.env.FREEPI_BASE_URL || "https://api.freepi.ai";

/** Port the proxy listens on. */
export const PORT = Number(process.env.FREEPI_PROXY_PORT || 8452);

/** Public base URL used in user-facing messages (defaults to loopback). */
export const DASHBOARD_URL = process.env.FREEPI_PROXY_URL || `http://127.0.0.1:${PORT}`;

/** free-pi CLI stores its JWT here (mode 0600). We share the same file. */
export const CREDENTIALS_PATH = join(homedir(), ".free-pi", "agent", "credentials.json");

/** Our own data dir: usage log + cached state. */
export const DATA_DIR = join(homedir(), ".freepi-proxy");
export const REQUESTS_PATH = join(DATA_DIR, "requests.jsonl");
export const SESSION_ID_PATH = join(DATA_DIR, "session-id");

/** Consent version free-pi-cli 0.6.x submits during login (src/consent.ts). */
export const CONSENT_VERSION = "4";

/** Header the server's forced-update gate reads; we send the catalog's latest
 * (refreshed live at startup), or this floor if the catalog fetch fails. */
export const FALLBACK_CLIENT_VERSION = "0.6.19";

/** Public catalog refresh cadence. */
export const CATALOG_REFRESH_MS = 10 * 60 * 1000;

/** How often we sync authoritative /me/stats for the dashboard. */
export const STATS_POLL_MS = 60_000;

/** Min gap between credit-diff polls triggered by completions. */
export const CREDIT_DIFF_MIN_MS = 3_000;

/** free-pi serves one completion at a time per account: a second concurrent
 * request is rejected with `code:"concurrent"` before it starts. Requests are
 * therefore serialized locally (FIFO), never sent in parallel. */
export const COMPLETION_QUEUE_TIMEOUT_MS = 10 * 60 * 1000;

/** Queue budget, read per call so tests can shorten it without a restart. */
export function getCompletionQueueTimeoutMs(): number {
  const timeoutOverrideMs = Number(process.env.FREEPI_QUEUE_TIMEOUT_MS);
  return timeoutOverrideMs > 0 ? timeoutOverrideMs : COMPLETION_QUEUE_TIMEOUT_MS;
}

/** Watchdog for a caller that never reports finishing the body at all. Must stay
 * well above a real stream: the slot has to outlive the longest response. */
export const SLOT_RELEASE_FALLBACK_MS = 10 * 60 * 1000;

/** Extra attempts when upstream still reports `concurrent` (the slot frees a
 * beat after the stream ends). Same request, same session — safe to replay. */
export const CONCURRENT_RETRIES = 2;
export const CONCURRENT_RETRY_MS = 600;

/** Same per-call override as the queue budget, so tests can shorten it. */
export function getSlotReleaseFallbackMs(): number {
  const fallbackOverrideMs = Number(process.env.FREEPI_SLOT_RELEASE_FALLBACK_MS);
  return fallbackOverrideMs > 0 ? fallbackOverrideMs : SLOT_RELEASE_FALLBACK_MS;
}

/** Days of request history kept in requests.jsonl. */
export const HISTORY_DAYS = 14;

/** Server peg: $1.125 daily cap = 15,000 credits → 1 credit = $0.000075. */
export const CREDITS_PER_USD = 15_000 / 1.125;

/** Local instant estimate: credits per token at 1x multiplier. Calibrated from
 * a live measurement (glm-flash 1x: $0.000421 for 2,526 tokens ≈ 0.00222 cr/tok).
 * Reconciled against the server's settled spend when it lands. */
export const EST_CREDITS_PER_TOKEN = 0.00222;

/** Where MCP generate_image saves files when the cwd is not writable. */
export const IMAGE_FALLBACK_DIR = join(homedir(), "freepi-images");

export const UA = "freepi-proxy/1.0";
