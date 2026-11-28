/**
 * L3 order book normalization and tier aggregation.
 *
 * Shared by the Worker backend (exact price levels) and the browser UI
 * (roll-up into the selected tick step).
 */

import type { Tier } from "./tiers";

export interface RawL3Order {
  order_index?: number | string | null;
  order_id?: number | string | null;
  owner_account_index?: number | string | null;
  price?: number | string | null;
  remaining_base_amount?: number | string | null;
  initial_base_amount?: number | string | null;
  [key: string]: unknown;
}

export interface RawL3Response {
  code?: number;
  asks?: RawL3Order[];
  bids?: RawL3Order[];
  total_asks?: number;
  total_bids?: number;
}

export interface L3Order {
  orderIndex: number;
  account: string;
  price: number;
  base: number;
  usd: number;
}

export type TierResolver = (account: string) => Tier;

export const DEFAULT_SAFE_FRACTION = 0.5;

export interface L3Bucket {
  /** Exact price for backend snapshots, tick-step rounded for UI buckets. */
  price: number;
  totalBase: number;
  totalUsd: number;
  paidBase: number;
  paidUsd: number;
  /** Continuous paid base/usd from the head of the FIFO queue. */
  leadPaidBase: number;
  leadPaidUsd: number;
  premiumUsd: number;
  plusUsd: number;
  standardUsd: number;
  unknownUsd: number;
  systemUsd: number;
  headTier: Tier;
  headAccount: string;
  orderCount: number;
  /** True when every order in this bucket belongs to a Premium/Plus account. */
  allPaid: boolean;
}

export interface BucketSummary {
  level: L3Bucket | null;
  leadPaidBase: number;
  leadPaidUsd: number;
  safeIocBase: number;
  safeIocUsd: number;
  levelPaidPct: number;
  levelPremiumPct: number;
  topPremiumPct: number;
  topPaidPct: number;
  topUnkPct: number;
}

const TIER_KEYS: ReadonlySet<Tier> = new Set(["premium", "plus", "standard", "unknown", "system"]);

function toFiniteNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toAccountId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const id = String(value).trim();
  return id.length > 0 ? id : null;
}

export function normalizeL3Orders(orders: RawL3Order[], isAsk: boolean): L3Order[] {
  const normalized: L3Order[] = [];

  for (const order of orders ?? []) {
    const price = toFiniteNumber(order.price);
    const base = toFiniteNumber(order.remaining_base_amount ?? order.initial_base_amount);
    const orderIndex = toFiniteNumber(order.order_index ?? order.order_id);
    const account = toAccountId(order.owner_account_index);

    if (!account || price <= 0 || base <= 0 || orderIndex <= 0) continue;

    normalized.push({
      orderIndex,
      account,
      price,
      base,
      usd: price * base,
    });
  }

  normalized.sort((a, b) => {
    if (a.price !== b.price) {
      return isAsk ? a.price - b.price : b.price - a.price;
    }
    return a.orderIndex - b.orderIndex;
  });

  return normalized;
}

export function parseL3Response(json: RawL3Response): { asks: L3Order[]; bids: L3Order[] } {
  return {
    asks: normalizeL3Orders(json.asks ?? [], true),
    bids: normalizeL3Orders(json.bids ?? [], false),
  };
}

export function getStepDecimals(step: number): number {
  if (!step || !Number.isFinite(step) || step <= 0) return 0;

  // Very small steps stringify in exponential form (1e-7), where looking for
  // "." returns -1 and would collapse every price to an integer.
  const text = step.toString();
  const exponentMatch = /e-(\d+)$/i.exec(text);
  if (exponentMatch) {
    const mantissa = text.slice(0, exponentMatch.index);
    const mantissaDecimals = mantissa.includes(".") ? mantissa.split(".")[1]!.length : 0;
    return Math.min(12, Number(exponentMatch[1]) + mantissaDecimals);
  }

  const dot = text.indexOf(".");
  if (dot === -1) return 0;
  return Math.min(12, text.length - dot - 1);
}

export function roundPriceToBucket(price: number, tickStep: number, isAsk: boolean): number {
  if (!tickStep || !Number.isFinite(tickStep) || tickStep <= 0) return price;
  const raw = isAsk
    ? Math.ceil(price / tickStep - 1e-9) * tickStep
    : Math.floor(price / tickStep + 1e-9) * tickStep;
  const factor = 10 ** getStepDecimals(tickStep);
  return Math.round(raw * factor) / factor;
}

export function bucketKey(price: number, tickStep: number): string {
  if (!tickStep || !Number.isFinite(tickStep) || tickStep <= 0) return String(price);
  return price.toFixed(getStepDecimals(tickStep));
}

export function bucketPercent(part: number, total: number): number {
  if (total <= 0) return 0;
  return (part / total) * 100;
}

export function buildL3Buckets(
  orders: L3Order[],
  isAsk: boolean,
  tickStep: number,
  resolveTier: TierResolver,
  depth: number = Number.POSITIVE_INFINITY,
): L3Bucket[] {
  const buckets: L3Bucket[] = [];
  // Whether the contiguous paid segment from the bucket head is still intact.
  const leadActive: boolean[] = [];

  for (const order of orders) {
    const bucketPrice = roundPriceToBucket(order.price, tickStep, isAsk);
    const key = bucketKey(bucketPrice, tickStep);
    let bucketIndex = buckets.length - 1;
    let bucket = bucketIndex >= 0 ? buckets[bucketIndex] : undefined;

    if (!bucket || bucketKey(bucket.price, tickStep) !== key) {
      if (buckets.length >= depth) break;
      bucket = {
        price: bucketPrice,
        totalBase: 0,
        totalUsd: 0,
        paidBase: 0,
        paidUsd: 0,
        leadPaidBase: 0,
        leadPaidUsd: 0,
        premiumUsd: 0,
        plusUsd: 0,
        standardUsd: 0,
        unknownUsd: 0,
        systemUsd: 0,
        headTier: "unknown",
        headAccount: order.account,
        orderCount: 0,
        allPaid: true,
      };
      buckets.push(bucket);
      leadActive.push(true);
      bucketIndex = buckets.length - 1;
    }

    const resolved = resolveTier(order.account);
    const tier: Tier = TIER_KEYS.has(resolved) ? resolved : "unknown";

    if (bucket.orderCount === 0) {
      bucket.headTier = tier;
      bucket.headAccount = order.account;
    }

    bucket.totalBase += order.base;
    bucket.totalUsd += order.usd;
    bucket.orderCount += 1;

    switch (tier) {
      case "premium":
        bucket.premiumUsd += order.usd;
        break;
      case "plus":
        bucket.plusUsd += order.usd;
        break;
      case "standard":
        bucket.standardUsd += order.usd;
        break;
      case "system":
        bucket.systemUsd += order.usd;
        break;
      default:
        bucket.unknownUsd += order.usd;
        break;
    }

    if (tier === "premium" || tier === "plus") {
      bucket.paidBase += order.base;
      bucket.paidUsd += order.usd;
      if (leadActive[bucketIndex]) {
        bucket.leadPaidBase += order.base;
        bucket.leadPaidUsd += order.usd;
      }
    } else {
      bucket.allPaid = false;
      leadActive[bucketIndex] = false;
    }
  }

  return buckets;
}

/**
 * Losslessly roll exact price levels up into the UI tick step.
 *
 * Exact levels must be ordered best-first (the same order used by
 * `buildL3Buckets(..., tickStep = 0, ...)`).
 */
export function rollupL3Buckets(
  exactBuckets: L3Bucket[],
  isAsk: boolean,
  tickStep: number,
  depth: number = Number.POSITIVE_INFINITY,
): L3Bucket[] {
  if (exactBuckets.length === 0) return [];

  const rolled: L3Bucket[] = [];
  let currentKey: string | null = null;
  let leadActive = false;

  for (const exact of exactBuckets) {
    const key = bucketKey(roundPriceToBucket(exact.price, tickStep, isAsk), tickStep);

    if (!currentKey || key !== currentKey) {
      if (rolled.length >= depth) break;

      const bucket: L3Bucket = {
        price: roundPriceToBucket(exact.price, tickStep, isAsk),
        totalBase: 0,
        totalUsd: 0,
        paidBase: 0,
        paidUsd: 0,
        leadPaidBase: 0,
        leadPaidUsd: 0,
        premiumUsd: 0,
        plusUsd: 0,
        standardUsd: 0,
        unknownUsd: 0,
        systemUsd: 0,
        headTier: exact.headTier,
        headAccount: exact.headAccount,
        orderCount: 0,
        allPaid: true,
      };
      rolled.push(bucket);
      currentKey = key;
      leadActive = true;
    }

    const bucket = rolled[rolled.length - 1]!;

    bucket.totalBase += exact.totalBase;
    bucket.totalUsd += exact.totalUsd;
    bucket.paidBase += exact.paidBase;
    bucket.paidUsd += exact.paidUsd;
    bucket.premiumUsd += exact.premiumUsd;
    bucket.plusUsd += exact.plusUsd;
    bucket.standardUsd += exact.standardUsd;
    bucket.unknownUsd += exact.unknownUsd;
    bucket.systemUsd += exact.systemUsd;
    bucket.orderCount += exact.orderCount;

    if (!exact.allPaid) bucket.allPaid = false;

    // The leading segment is the first exact level's head, extended only while
    // every exact level in the group is fully paid.
    if (leadActive) {
      bucket.leadPaidBase += exact.leadPaidBase;
      bucket.leadPaidUsd += exact.leadPaidUsd;
    }
    if (!exact.allPaid) leadActive = false;
  }

  return rolled;
}

export function summarizeBuckets(
  buckets: L3Bucket[],
  topN: number = 5,
  safeFraction: number = DEFAULT_SAFE_FRACTION,
): BucketSummary {
  const level = buckets[0] ?? null;
  const fraction = Math.min(1, Math.max(0, safeFraction));

  let totalUsd = 0;
  let premiumUsd = 0;
  let paidUsd = 0;
  let unknownUsd = 0;

  const take = Math.max(0, Math.min(topN, buckets.length));
  for (let i = 0; i < take; i++) {
    const bucket = buckets[i]!;
    totalUsd += bucket.totalUsd;
    premiumUsd += bucket.premiumUsd;
    paidUsd += bucket.paidUsd;
    unknownUsd += bucket.unknownUsd + bucket.systemUsd;
  }

  const leadPaidBase = level?.leadPaidBase ?? 0;
  const leadPaidUsd = level?.leadPaidUsd ?? 0;

  return {
    level,
    leadPaidBase,
    leadPaidUsd,
    safeIocBase: leadPaidBase * fraction,
    safeIocUsd: leadPaidUsd * fraction,
    levelPaidPct: level ? bucketPercent(level.paidUsd, level.totalUsd) : 0,
    levelPremiumPct: level ? bucketPercent(level.premiumUsd, level.totalUsd) : 0,
    topPremiumPct: bucketPercent(premiumUsd, totalUsd),
    topPaidPct: bucketPercent(paidUsd, totalUsd),
    topUnkPct: bucketPercent(unknownUsd, totalUsd),
  };
}
