/**
 * Server-side RH Lighter REST client for the tier subsystem.
 */

import {
  normalizeL3Orders,
  type L3Order,
  type RawL3Order,
  type RawL3Response,
} from "../../../shared/rh_tiers/l3";
import type { RawTrade } from "../../../shared/rh_tiers/tiers";

export const RH_API_BASE = "https://api.rh.lighter.xyz/api/v1";
export const RH_RATE_LIMIT_COOLDOWN_MS = 30_000;

export interface RhClientEnv {
  RH_API_KEY?: string;
  RH_API_BASE?: string;
  LIGHTER_API_KEY_RH?: string;
}

export interface RhL3Snapshot {
  marketId: number;
  receivedAt: number;
  asks: L3Order[];
  bids: L3Order[];
}

export interface RhMarket {
  market_id: number;
  symbol: string;
  market_type: string;
  status: string;
}

export class RhRateLimitError extends Error {
  constructor(message = "RH API rate limited") {
    super(message);
    this.name = "RhRateLimitError";
  }
}

export class RhApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RhApiError";
    this.status = status;
  }
}

let rateLimitedUntil = 0;

export function isRhRateLimited(now: number = Date.now()): boolean {
  return now < rateLimitedUntil;
}

export function resetRhRateLimit(): void {
  rateLimitedUntil = 0;
}

function getBaseUrl(env: RhClientEnv): string {
  return (env.RH_API_BASE || RH_API_BASE).replace(/\/$/, "");
}

async function fetchRhJson<T>(
  env: RhClientEnv,
  path: string,
  fetchImpl: typeof fetch,
  now: number = Date.now(),
): Promise<T> {
  if (isRhRateLimited(now)) {
    throw new RhRateLimitError();
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  // Deliberately do not fall back to the generic LIGHTER_API_KEY: that token
  // belongs to Mainnet and RH rejects an auth string from another environment
  // even on public endpoints, which would turn the whole L3 route into a 503.
  const apiKey = (env.RH_API_KEY ?? "").trim() || (env.LIGHTER_API_KEY_RH ?? "").trim();
  if (apiKey) headers.Authorization = apiKey;

  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(5_000)
      : undefined;

  const response = await fetchImpl.call(globalThis, `${getBaseUrl(env)}${path}`, {
    headers,
    signal,
  });

  if (response.status === 429) {
    rateLimitedUntil = now + RH_RATE_LIMIT_COOLDOWN_MS;
    throw new RhRateLimitError();
  }

  if (!response.ok) {
    throw new RhApiError(`RH API HTTP ${response.status}`, response.status);
  }

  const json = (await response.json()) as T & { code?: number; message?: string };
  if (typeof json.code === "number" && json.code !== 200) {
    throw new RhApiError(json.message || `RH API error ${json.code}`, json.code);
  }

  return json;
}

export async function fetchRhOrderBooks(
  env: RhClientEnv,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<RhMarket[]> {
  const json = await fetchRhJson<{ order_books?: RhMarket[] }>(env, "/orderBooks", fetchImpl, now);
  return Array.isArray(json.order_books) ? json.order_books : [];
}

export async function fetchRhL3(
  env: RhClientEnv,
  marketId: number,
  limit: number = 250,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<RhL3Snapshot> {
  const safeLimit = Math.max(1, Math.min(250, Math.floor(limit)));
  const json = await fetchRhJson<RawL3Response>(
    env,
    `/orderBookOrders?market_id=${marketId}&limit=${safeLimit}`,
    fetchImpl,
    now,
  );

  return {
    marketId,
    receivedAt: now,
    asks: normalizeL3Orders((json.asks ?? []) as RawL3Order[], true),
    bids: normalizeL3Orders((json.bids ?? []) as RawL3Order[], false),
  };
}

export async function fetchRhRecentTrades(
  env: RhClientEnv,
  marketId: number,
  limit: number = 100,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<RawTrade[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const json = await fetchRhJson<{ trades?: RawTrade[] }>(
    env,
    `/recentTrades?market_id=${marketId}&limit=${safeLimit}`,
    fetchImpl,
    now,
  );
  return Array.isArray(json.trades) ? json.trades : [];
}

export async function fetchRhAccountL1(
  env: RhClientEnv,
  accountId: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<string | null> {
  const json = await fetchRhJson<{
    accounts?: Array<{ l1_address?: string }>;
    l1_address?: string;
  }>(env, `/account?by=index&value=${encodeURIComponent(accountId)}`, fetchImpl, now);

  return json.accounts?.[0]?.l1_address ?? json.l1_address ?? null;
}
