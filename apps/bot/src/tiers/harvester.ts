/**
 * Minute-cron tier harvester: keeps D1 warm without depending on open tabs.
 */

import type { Env } from "../types";
import {
  fetchRhAccountL1,
  fetchRhOrderBooks,
  fetchRhRecentTrades,
  isRhRateLimited,
  RhRateLimitError,
  type RhMarket,
} from "./rh_client";
import {
  getMarketSyncAt,
  ingestTradesBatch,
  listMarketsForHarvest,
  markL1Retry,
  pickL1LookupBatch,
  saveL1Result,
  saveMarketSyncAt,
  upsertMarkets,
  type RhTierMarketRow,
} from "./db";

export const TIER_MARKET_REFRESH_MS = 60 * 60_000;
export const TIER_VISIBLE_WINDOW_MS = 15 * 60_000;
export const L1_RETRY_MS = 10 * 60_000;

export interface TierHarvesterBudget {
  maxSubrequests: number;
  usedSubrequests: number;
  startedAtMs: number;
}

export interface TierHarvesterResult {
  subrequests: number;
  marketsRefreshed: number;
  marketsPolled: number;
  tradesIngested: number;
  l1Resolved: number;
  skippedReason?: string;
}

export interface TierHarvesterDeps {
  fetchOrderBooks: typeof fetchRhOrderBooks;
  fetchRecentTrades: typeof fetchRhRecentTrades;
  fetchAccountL1: typeof fetchRhAccountL1;
  upsertMarkets: typeof upsertMarkets;
  listMarkets: typeof listMarketsForHarvest;
  ingestTrades: typeof ingestTradesBatch;
  pickL1: typeof pickL1LookupBatch;
  saveL1: typeof saveL1Result;
  markL1Retry: typeof markL1Retry;
  getMarketSyncAt: typeof getMarketSyncAt;
  saveMarketSyncAt: typeof saveMarketSyncAt;
  now: () => number;
}

const defaultDeps: TierHarvesterDeps = {
  fetchOrderBooks: fetchRhOrderBooks,
  fetchRecentTrades: fetchRhRecentTrades,
  fetchAccountL1: fetchRhAccountL1,
  upsertMarkets,
  listMarkets: listMarketsForHarvest,
  ingestTrades: ingestTradesBatch,
  pickL1: pickL1LookupBatch,
  saveL1: saveL1Result,
  markL1Retry,
  getMarketSyncAt,
  saveMarketSyncAt,
  now: Date.now,
};

let lastMarketsRefreshAt = 0;
let marketSyncLoaded = false;

export function resetTierHarvesterState(): void {
  lastMarketsRefreshAt = 0;
  marketSyncLoaded = false;
}

async function marketsRefreshDue(
  db: D1Database,
  deps: TierHarvesterDeps,
  now: number,
): Promise<boolean> {
  if (marketSyncLoaded && now - lastMarketsRefreshAt < TIER_MARKET_REFRESH_MS) return false;

  try {
    const persisted = await deps.getMarketSyncAt(db);
    if (persisted > lastMarketsRefreshAt) lastMarketsRefreshAt = persisted;
    marketSyncLoaded = true;
  } catch (error) {
    console.warn("[rh-tiers] market sync timestamp read failed:", error);
    marketSyncLoaded = true;
  }

  return now - lastMarketsRefreshAt >= TIER_MARKET_REFRESH_MS;
}

function empty(subrequests = 0, skippedReason?: string): TierHarvesterResult {
  return {
    subrequests,
    marketsRefreshed: 0,
    marketsPolled: 0,
    tradesIngested: 0,
    l1Resolved: 0,
    skippedReason,
  };
}

export async function runTierHarvesterTick(
  env: Env,
  budget: TierHarvesterBudget,
  overrides: Partial<TierHarvesterDeps> = {},
): Promise<TierHarvesterResult> {
  const deps: TierHarvesterDeps = { ...defaultDeps, ...overrides };
  const now = deps.now();
  const remaining = budget.maxSubrequests - budget.usedSubrequests;

  if (remaining < 6) return empty(0, "subrequest-budget");
  if (now - budget.startedAtMs > 10_000) return empty(0, "wall-clock");
  if (isRhRateLimited(now)) return empty(0, "rate-limited");

  const result = empty();
  let used = 0;
  const stillHasBudget = (needed: number): boolean =>
    remaining - used >= needed && deps.now() - budget.startedAtMs <= 10_000;

  // 1. Refresh the active perp market list once per hour. The timestamp lives
  // in D1 because a minute cron gets fresh isolates and an in-memory value
  // would rewrite every market row on each cold start.
  if (stillHasBudget(1) && (await marketsRefreshDue(env.DB, deps, now))) {
    used += 1;
    try {
      const books = await deps.fetchOrderBooks(env, undefined, now);
      const markets = books
        .filter(
          (market: RhMarket) =>
            market.market_type === "perp" &&
            market.status === "active" &&
            Number.isFinite(market.market_id),
        )
        .map((market) => ({ market_id: market.market_id, symbol: market.symbol }));
      result.marketsRefreshed = await deps.upsertMarkets(env.DB, markets, now);
      lastMarketsRefreshAt = now;
      marketSyncLoaded = true;
      try {
        await deps.saveMarketSyncAt(env.DB, now);
      } catch (error) {
        console.warn("[rh-tiers] market sync timestamp write failed:", error);
      }
    } catch (error) {
      if (isRhRateLimited(deps.now())) {
        result.subrequests = used;
        result.skippedReason = "rate-limited";
        return result;
      }
      console.warn("[rh-tiers] market refresh failed:", error);
    }
  }

  // 2. Harvest recent trades for up to two markets.
  if (stillHasBudget(1)) {
    try {
      const markets = await deps.listMarkets(env.DB, 2, now);
      const toPoll = markets.slice(0, Math.max(0, Math.min(2, remaining - used)));
      if (toPoll.length > 0) {
        const settles = await Promise.allSettled(
          toPoll.map((market: RhTierMarketRow) =>
            deps.fetchRecentTrades(env, market.market_id, 100, undefined, now),
          ),
        );
        used += toPoll.length;
        result.marketsPolled = toPoll.length;

        for (let i = 0; i < settles.length; i++) {
          const settled = settles[i]!;
          const market = toPoll[i]!;
          if (settled.status !== "fulfilled") continue;
          try {
            const ingest = await deps.ingestTrades(
              env.DB,
              market.market_id,
              market.symbol,
              settled.value,
              now,
            );
            result.tradesIngested += ingest.processed;
          } catch (error) {
            console.warn(`[rh-tiers] trade ingest failed for ${market.symbol}:`, error);
          }
        }

        // A 429 from recentTrades must stop the tick before L1 lookups: those
        // would also fail and could poison their retry timestamps.
        if (isRhRateLimited(deps.now())) {
          result.subrequests = used;
          result.skippedReason = "rate-limited";
          return result;
        }
      }
    } catch (error) {
      console.warn("[rh-tiers] market selection failed:", error);
    }
  }

  // 3. Resolve up to two L1 addresses.
  if (stillHasBudget(1)) {
    try {
      const batch = await deps.pickL1(env.DB, Math.min(2, remaining - used), L1_RETRY_MS, now);
      if (batch.length > 0) {
        const settles = await Promise.allSettled(
          batch.map((accountId) => deps.fetchAccountL1(env, accountId, undefined, now)),
        );
        used += batch.length;

        for (let i = 0; i < settles.length; i++) {
          const settled = settles[i]!;
          const accountId = batch[i]!;
          try {
            if (settled.status === "fulfilled") {
              await deps.saveL1(env.DB, accountId, settled.value, now);
              if (settled.value) result.l1Resolved += 1;
            } else if (settled.reason instanceof RhRateLimitError || isRhRateLimited(deps.now())) {
              result.skippedReason = "rate-limited";
            } else {
              // Transient 5xx/timeout: defer the retry but keep the queue flag
              // so this account does not lose priority.
              await deps.markL1Retry(env.DB, accountId, now);
            }
          } catch (error) {
            console.warn(`[rh-tiers] L1 save failed for ${accountId}:`, error);
          }
        }
      }
    } catch (error) {
      console.warn("[rh-tiers] L1 batch failed:", error);
    }
  }

  result.subrequests = used;
  return result;
}
