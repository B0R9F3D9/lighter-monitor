/**
 * Annotated L3 service: RH snapshot + D1 tiers + two cache layers.
 */

import type { RhTierL3Response } from "../../../shared/rh_tiers/api";
import { buildL3Buckets, type L3Order } from "../../../shared/rh_tiers/l3";
import {
  createAccountRecord,
  effectiveTier,
  isSystemAccount,
  type AccountRecord,
  type L1TierRecord,
} from "../../../shared/rh_tiers/tiers";
import {
  applyTradesToRecords,
  getMarketRow,
  ingestTradesBatch,
  L1_ABSENT_COOLDOWN_MS,
  loadAccountsWithL1,
  queueL1Lookups,
  touchMarketViewed,
  type RhTierAccountRow,
} from "./db";
import {
  fetchRhL3,
  fetchRhRecentTrades,
  isRhRateLimited,
  RhRateLimitError,
  type RhClientEnv,
  type RhL3Snapshot,
} from "./rh_client";

export const L3_ISOLATE_TTL_MS = 3_000;
export const L3_EMPTY_TTL_MS = 5_000;
export const L3_TRADES_WARM_MS = 20_000;
// 80 exact levels looked like enough, but on ETH/SPY a coarse UI tick step
// collapsed them into 5-11 rows. Keep enough depth for the 15-row book.
export const L3_MAX_LEVELS = 160;

const CACHE_ORIGIN = "https://cache.lighter.internal";
const EDGE_CACHE_CONTROL = "public, max-age=2, s-maxage=3";

type WaitUntilContext = Pick<ExecutionContext, "waitUntil"> | undefined | null;

export interface TierServiceDeps {
  fetchL3: (
    env: RhClientEnv,
    marketId: number,
    limit: number,
    fetchImpl?: typeof fetch,
    now?: number,
  ) => Promise<RhL3Snapshot>;
  fetchRecentTrades: (
    env: RhClientEnv,
    marketId: number,
    limit: number,
    fetchImpl?: typeof fetch,
    now?: number,
  ) => Promise<unknown[]>;
  loadAccounts: typeof loadAccountsWithL1;
  getMarket: typeof getMarketRow;
  ingestTrades: typeof ingestTradesBatch;
  queueL1: typeof queueL1Lookups;
  touchMarket: typeof touchMarketViewed;
  now: () => number;
}

const defaultDeps: TierServiceDeps = {
  fetchL3: fetchRhL3,
  fetchRecentTrades: fetchRhRecentTrades,
  loadAccounts: loadAccountsWithL1,
  getMarket: getMarketRow,
  ingestTrades: ingestTradesBatch,
  queueL1: queueL1Lookups,
  touchMarket: touchMarketViewed,
  now: Date.now,
};

interface IsolateEntry {
  payload: RhTierL3Response;
  expiresAt: number;
}

const MARKET_CACHE_LIMIT = 256;

const isolateCache = new Map<number, IsolateEntry>();
const lastGood = new Map<number, RhTierL3Response>();
const lastTradesWarmAt = new Map<number, number>();
const lastMarketViewedAt = new Map<number, number>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MARKET_CACHE_LIMIT) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

export function resetTierServiceCaches(): void {
  isolateCache.clear();
  lastGood.clear();
  lastTradesWarmAt.clear();
  lastMarketViewedAt.clear();
}

function getDefaultCache(): Cache | null {
  try {
    if (typeof caches === "undefined") return null;
    return (caches as any).default ?? null;
  } catch {
    return null;
  }
}

function edgeCacheKey(marketId: number): string {
  return `${CACHE_ORIGIN}/api/analytics/rh/l3?market_id=${marketId}`;
}

async function readEdgeCache(
  cache: Cache | null,
  marketId: number,
): Promise<RhTierL3Response | null> {
  if (!cache) return null;
  try {
    const cached = await cache.match(edgeCacheKey(marketId));
    if (!cached) return null;
    const payload = (await cached.json()) as RhTierL3Response;
    if (
      !payload ||
      payload.market_id !== marketId ||
      !Array.isArray(payload.asks) ||
      !Array.isArray(payload.bids)
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function writeEdgeCache(
  cache: Cache | null,
  payload: RhTierL3Response,
  ctx: WaitUntilContext,
): void {
  if (!cache) return;
  const response = new Response(JSON.stringify(payload), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": EDGE_CACHE_CONTROL,
    },
  });
  const put = cache.put(edgeCacheKey(payload.market_id), response);
  if (ctx) ctx.waitUntil(put.catch(() => {}));
  else void put.catch(() => {});
}

function schedule(ctx: WaitUntilContext, promise: Promise<unknown>): void {
  const guarded = promise.catch((error) => {
    console.warn("[rh-tiers] background task failed:", error);
  });
  if (ctx) ctx.waitUntil(guarded);
  else void guarded;
}

function uniqueOwners(asks: L3Order[], bids: L3Order[]): string[] {
  const owners = new Set<string>();
  for (const order of asks) owners.add(order.account);
  for (const order of bids) owners.add(order.account);
  return [...owners];
}

function accountTier(
  accountId: string,
  accounts: Map<string, AccountRecord>,
  l1Tiers: Map<string, L1TierRecord>,
  now: number,
): ReturnType<typeof effectiveTier> {
  if (isSystemAccount(accountId)) return "system";
  const record = accounts.get(accountId);
  const l1 = record?.l1 ? l1Tiers.get(record.l1) : undefined;
  return effectiveTier(record, l1, now);
}

function collectL1Candidates(
  orders: L3Order[],
  accounts: Map<string, AccountRecord>,
  l1Tiers: Map<string, L1TierRecord>,
  rows: Map<string, RhTierAccountRow>,
  now: number,
  levelLimit: number,
): string[] {
  const candidates = new Set<string>();
  let levels = 0;
  let currentPrice = NaN;

  for (const order of orders) {
    if (order.price !== currentPrice) {
      if (levels >= levelLimit) break;
      levels += 1;
      currentPrice = order.price;
    }

    const accountId = order.account;
    if (isSystemAccount(accountId)) continue;
    const record = accounts.get(accountId);
    if (record?.l1) continue;

    const row = rows.get(accountId);
    // Already queued, or an empty L1 lookup was confirmed recently: the cron
    // will handle the first case and the cooldown prevents a re-queue loop for
    // accounts whose account endpoint genuinely has no L1 address.
    if (row?.needs_l1_lookup === 1) continue;
    if (row && row.l1_checked_at > 0 && now - row.l1_checked_at < L1_ABSENT_COOLDOWN_MS) {
      continue;
    }

    // Paid accounts without L1 are the best seeds for the shared L1 registry:
    // resolving them lets other unknown subaccounts inherit immediately.
    const tier = accountTier(accountId, accounts, l1Tiers, now);
    if (tier !== "unknown" && tier !== "premium" && tier !== "plus") continue;
    candidates.add(accountId);
    if (candidates.size >= 80) break;
  }

  return [...candidates];
}

async function loadAndAnnotate(
  env: RhClientEnv & { DB: D1Database },
  ctx: WaitUntilContext,
  marketId: number,
  symbol: string | undefined,
  deps: TierServiceDeps,
): Promise<RhTierL3Response> {
  const cache = getDefaultCache();
  const edgePayload = await readEdgeCache(cache, marketId);
  if (edgePayload) {
    // Keep the isolate TTL anchored to the snapshot time; using `now` would
    // silently double the lifetime of an edge-cached response.
    setBounded(isolateCache, marketId, {
      payload: edgePayload,
      expiresAt: edgePayload.as_of + L3_ISOLATE_TTL_MS,
    });
    setBounded(lastGood, marketId, edgePayload);
    return edgePayload;
  }

  const now = deps.now();
  if (isRhRateLimited(now)) {
    // Do not spend a D1 read on every request during the 30s cooldown.
    throw new RhRateLimitError();
  }

  const market = await deps.getMarket(env.DB, marketId);

  const lastTradesAt = Math.max(lastTradesWarmAt.get(marketId) ?? 0, market?.last_trades_at ?? 0);
  const shouldWarmTrades = now - lastTradesAt >= L3_TRADES_WARM_MS;

  const [l3Settled, tradesSettled] = await Promise.allSettled([
    deps.fetchL3(env, marketId, 250, undefined, now),
    shouldWarmTrades
      ? deps.fetchRecentTrades(env, marketId, 100, undefined, now)
      : Promise.resolve([] as unknown[]),
  ]);

  if (l3Settled.status === "rejected") {
    throw l3Settled.reason;
  }

  const l3 = l3Settled.value;
  const trades = tradesSettled.status === "fulfilled" ? (tradesSettled.value as any[]) : [];
  if (shouldWarmTrades && tradesSettled.status === "fulfilled") {
    setBounded(lastTradesWarmAt, marketId, now);
  }

  const owners = uniqueOwners(l3.asks, l3.bids);
  const loaded = await deps.loadAccounts(env.DB, owners);

  // Ensure every visible owner has an in-memory record so a fresh trade can
  // immediately classify it without waiting for the D1 write.
  for (const accountId of owners) {
    if (!loaded.accounts.has(accountId)) {
      // No observation yet: an old trade must supply its own timestamp rather
      // than inheriting "now" from this request.
      loaded.accounts.set(accountId, createAccountRecord(0));
    }
  }

  if (trades.length > 0) {
    // Apply the same cursor-filtered trades in memory for this response, then
    // persist only when the batch actually contained new observations.
    const applied = applyTradesToRecords(
      loaded.accounts,
      loaded.l1Tiers,
      trades,
      now,
      market?.last_trade_id ?? null,
    );

    if (applied.processed > 0) {
      const marketSymbol = symbol || market?.symbol || "";
      schedule(ctx, deps.ingestTrades(env.DB, marketId, marketSymbol, trades, now));
    }
  }

  const tierOf = (accountId: string): ReturnType<typeof effectiveTier> =>
    accountTier(accountId, loaded.accounts, loaded.l1Tiers, now);

  // Cap the exact levels sent to the browser; 219+ levels per side are not
  // needed for a 15-row book after client-side rollup.
  const asks = buildL3Buckets(l3.asks, true, 0, tierOf, L3_MAX_LEVELS);
  const bids = buildL3Buckets(l3.bids, false, 0, tierOf, L3_MAX_LEVELS);

  const totalAccounts = owners.length;
  let knownAccounts = 0;
  for (const accountId of owners) {
    if (tierOf(accountId) !== "unknown") knownAccounts += 1;
  }

  const l1Candidates = [
    ...collectL1Candidates(l3.asks, loaded.accounts, loaded.l1Tiers, loaded.rows, now, 15),
    ...collectL1Candidates(l3.bids, loaded.accounts, loaded.l1Tiers, loaded.rows, now, 15),
  ];

  const hasBook = l3.asks.length > 0 || l3.bids.length > 0;
  const marketSymbol = symbol || market?.symbol || "";
  if ((market || hasBook) && now - (lastMarketViewedAt.get(marketId) ?? 0) >= 60_000) {
    setBounded(lastMarketViewedAt, marketId, now);
    schedule(ctx, deps.touchMarket(env.DB, marketId, marketSymbol, now));
  }
  if (l1Candidates.length > 0) {
    schedule(ctx, deps.queueL1(env.DB, l1Candidates, now));
  }

  const payload: RhTierL3Response = {
    market_id: marketId,
    as_of: l3.receivedAt,
    stale: false,
    asks,
    bids,
    meta: {
      knownAccounts,
      totalAccounts,
      lastTradesAt: trades.length > 0 ? now : (market?.last_trades_at ?? 0),
    },
  };

  if (hasBook || market) {
    // Real markets keep a last-good payload for transient RH failures.
    setBounded(lastGood, marketId, payload);
    setBounded(isolateCache, marketId, { payload, expiresAt: now + L3_ISOLATE_TTL_MS });
    writeEdgeCache(cache, payload, ctx);
  } else {
    // Enumerated/nonexistent ids get a short isolate cache so repeated probes
    // do not hit RH + D1 every time, but they must not evict real last-good
    // markets or enter the edge cache.
    setBounded(isolateCache, marketId, { payload, expiresAt: now + L3_EMPTY_TTL_MS });
  }

  return payload;
}

export async function getAnnotatedL3(
  env: RhClientEnv & { DB: D1Database },
  ctx: WaitUntilContext,
  marketId: number,
  symbol?: string,
  overrides: Partial<TierServiceDeps> = {},
): Promise<RhTierL3Response> {
  const deps: TierServiceDeps = { ...defaultDeps, ...overrides };
  const now = deps.now();
  const cached = isolateCache.get(marketId);
  if (cached && now < cached.expiresAt) return cached.payload;

  // Do NOT coalesce via a module-scope Promise map in Cloudflare Workers.
  // With `handle_cross_request_promise_resolution`, a promise belongs to the
  // request that created it: if that request is aborted by the client, the
  // promise never settles, `.finally()` cleanup is dropped, and every later
  // request in the isolate fails with 503 ("This promise was created by a
  // request that has since ended"). Only plain data may be shared (isolate
  // cache / last-good); strict single-flight requires a Durable Object.
  try {
    return await loadAndAnnotate(env, ctx, marketId, symbol, deps);
  } catch (error) {
    const stale = lastGood.get(marketId);
    if (stale) {
      const payload = { ...stale, stale: true };
      // Short negative cache: without it, every request during an RH outage
      // repeats the upstream fetch and the D1 market lookup.
      setBounded(isolateCache, marketId, {
        payload,
        expiresAt: deps.now() + L3_ISOLATE_TTL_MS,
      });
      return payload;
    }
    throw error;
  }
}
