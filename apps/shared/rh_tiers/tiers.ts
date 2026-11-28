/**
 * Shared RH Lighter account-tier domain logic.
 *
 * Used by both the Cloudflare Worker/bot backend and the browser analytics UI.
 * No DOM, no network, no storage here.
 */

export type Tier = "premium" | "plus" | "standard" | "system" | "unknown";

export type FeeRole = "maker" | "taker";

export const FEE_SCALE = 1_000_000;

export const PLUS_FEE = 0.00015;
export const PLUS_TOLERANCE = 0.000015;

export const PREMIUM_MAKER_MIN = 0.00005;
export const PREMIUM_MAKER_MAX = 0.000135;

export const PREMIUM_TAKER_MIN = 0.0002;
export const PREMIUM_TAKER_MAX = 0.0004;

/** One side older than this must not keep an account in a paid tier. */
export const SIDE_STALE_MS = 7 * 24 * 60 * 60_000;

/** A tier without fresh trade observations becomes unknown after this. */
export const ACCOUNT_TTL_MS = 14 * 24 * 60 * 60_000;

/** Three consecutive zero-fee observations force a downgrade to Standard. */
export const ZERO_STREAK_LIMIT = 3;

export const SYSTEM_ACCOUNT_IDS: ReadonlySet<string> = new Set([
  "0",
  "1",
  "2",
  "281474976710654", // LLP pool
  "281474976710655", // insurance fund
]);

export interface RawTrade {
  trade_id?: number | string | null;
  trade_id_str?: string | null;
  type?: string | null;
  ask_account_id?: number | string | null;
  bid_account_id?: number | string | null;
  is_maker_ask?: boolean | null;
  maker_fee?: number | string | null;
  taker_fee?: number | string | null;
  timestamp?: number | string | null;
  [key: string]: unknown;
}

export interface AccountRecord {
  tier: Tier;
  l1?: string;
  makerRate?: number;
  makerUpdatedAt?: number;
  takerRate?: number;
  takerUpdatedAt?: number;
  zeroStreak: number;
  trades: number;
  updatedAt: number;
}

export interface L1TierRecord {
  tier: Tier;
  updatedAt: number;
}

export interface InferTierInput {
  makerRate?: number;
  makerUpdatedAt?: number;
  takerRate?: number;
  takerUpdatedAt?: number;
  latestRole: FeeRole;
  latestRate: number;
  latestUpdatedAt: number;
  zeroStreak: number;
  now: number;
}

const VALID_TIERS: ReadonlySet<string> = new Set([
  "premium",
  "plus",
  "standard",
  "system",
  "unknown",
]);

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && VALID_TIERS.has(value);
}

export function isSystemAccount(accountId: string | number | null | undefined): boolean {
  if (accountId === null || accountId === undefined) return false;
  return SYSTEM_ACCOUNT_IDS.has(String(accountId).trim());
}

export function normalizeAccountId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const id = String(value).trim();
  return id.length > 0 ? id : null;
}

export function normalizeL1Address(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim().toLowerCase();
  if (!address || /^0x0+$/.test(address)) return null;
  return address;
}

export function isSideFresh(updatedAt: number | undefined, now: number): boolean {
  return updatedAt !== undefined && now - updatedAt <= SIDE_STALE_MS;
}

/**
 * Raw RH fees are integer ticks scaled by 1e6, but some deployments may send
 * the rate directly. Values below 0.01 are treated as already-normalized rates.
 */
export function parseFeeRate(
  raw: number | string | null | undefined,
  scale: number = FEE_SCALE,
): number {
  if (raw === null || raw === undefined || raw === "") return 0;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value) || value === 0) return 0;

  const magnitude = Math.abs(value);
  const rate = magnitude < 0.01 ? magnitude : magnitude / scale;
  return value < 0 ? -rate : rate;
}

export function classifyPositive(rate: number, role: FeeRole): Tier {
  if (Math.abs(rate - PLUS_FEE) <= PLUS_TOLERANCE + 1e-12) return "plus";

  if (role === "maker" && rate >= PREMIUM_MAKER_MIN && rate < PREMIUM_MAKER_MAX) {
    return "premium";
  }

  if (role === "taker" && rate >= PREMIUM_TAKER_MIN && rate <= PREMIUM_TAKER_MAX) {
    return "premium";
  }

  return "unknown";
}

/**
 * Infer a tier from the latest fee observation.
 *
 * A stale opposite side must not pin an account in Premium forever, and three
 * consecutive zero-fee observations force Standard even if an old paid side is
 * still within its freshness window.
 */
export function inferTier(input: InferTierInput): Tier {
  const {
    makerRate,
    makerUpdatedAt,
    takerRate,
    takerUpdatedAt,
    latestRole,
    latestRate,
    latestUpdatedAt,
    zeroStreak,
    now,
  } = input;

  if (now - latestUpdatedAt > ACCOUNT_TTL_MS) return "unknown";

  const otherRate = latestRole === "maker" ? takerRate : makerRate;
  const otherUpdatedAt = latestRole === "maker" ? takerUpdatedAt : makerUpdatedAt;
  const otherRole: FeeRole = latestRole === "maker" ? "taker" : "maker";
  const otherFresh = otherRate !== undefined && isSideFresh(otherUpdatedAt, now);

  if (latestRate <= 0) {
    if (zeroStreak >= ZERO_STREAK_LIMIT) return "standard";
    if (!otherFresh || otherRate === undefined || otherRate <= 0) return "standard";
    return classifyPositive(otherRate, otherRole);
  }

  const latestTier = classifyPositive(latestRate, latestRole);

  if (latestTier === "premium") return "premium";

  if (latestTier === "plus") {
    if (otherFresh && otherRate !== undefined && otherRate > 0) {
      const otherTier = classifyPositive(otherRate, otherRole);
      if (otherTier === "premium") return "premium";
    }
    return "plus";
  }

  if (otherFresh && otherRate !== undefined && otherRate > 0) {
    const otherTier = classifyPositive(otherRate, otherRole);
    if (otherTier === "premium" || otherTier === "plus") {
      return otherTier;
    }
  }

  return "unknown";
}

export function createAccountRecord(now: number): AccountRecord {
  return { tier: "unknown", zeroStreak: 0, trades: 0, updatedAt: now };
}

/** Apply one maker/taker fee observation and re-infer the tier. */
export function applyFeeObservation(
  record: AccountRecord,
  role: FeeRole,
  rate: number,
  observedAt: number,
): AccountRecord {
  const sideUpdatedAt = role === "maker" ? record.makerUpdatedAt : record.takerUpdatedAt;

  // A quiet market can return a trade older than the last observation for the
  // same fee side. It must not lower that side's rate or age.
  if (sideUpdatedAt !== undefined && observedAt < sideUpdatedAt) return record;

  const next: AccountRecord = { ...record };
  if (role === "maker") {
    next.makerRate = rate;
    next.makerUpdatedAt = observedAt;
  } else {
    next.takerRate = rate;
    next.takerUpdatedAt = observedAt;
  }

  next.updatedAt = Math.max(record.updatedAt, observedAt);

  // If the account already has a newer observation from the other market/side,
  // keep its tier and zero streak. The old side rate is still recorded, but it
  // cannot resurrect a Premium tier after a fresher Standard downgrade.
  if (observedAt < record.updatedAt) return next;

  next.zeroStreak = rate <= 0 ? Math.min(ZERO_STREAK_LIMIT, (record.zeroStreak ?? 0) + 1) : 0;
  next.trades = (record.trades ?? 0) + 1;

  next.tier = inferTier({
    makerRate: next.makerRate,
    makerUpdatedAt: next.makerUpdatedAt,
    takerRate: next.takerRate,
    takerUpdatedAt: next.takerUpdatedAt,
    latestRole: role,
    latestRate: rate,
    latestUpdatedAt: observedAt,
    zeroStreak: next.zeroStreak,
    now: observedAt,
  });

  return next;
}

/**
 * Resolve effective tier, including L1 inheritance and TTLs.
 */
export function effectiveTier(
  record: AccountRecord | null | undefined,
  l1Tier: L1TierRecord | null | undefined,
  now: number,
): Tier {
  if (!record) return "unknown";

  const accountFresh = now - record.updatedAt <= ACCOUNT_TTL_MS;
  if (record.tier !== "unknown" && accountFresh) return record.tier;

  if (record.l1 && l1Tier && now - l1Tier.updatedAt <= ACCOUNT_TTL_MS) {
    return l1Tier.tier;
  }
  return "unknown";
}

/**
 * Compare trade ids as arbitrary-precision integers. Falls back to lexical
 * comparison for non-numeric ids.
 */
export function compareTradeId(
  a: string | number | null | undefined,
  b: string | number | null | undefined,
): number {
  const left = a === null || a === undefined ? "" : String(a).trim();
  const right = b === null || b === undefined ? "" : String(b).trim();

  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;

  try {
    const leftBig = BigInt(left);
    const rightBig = BigInt(right);
    if (leftBig < rightBig) return -1;
    if (leftBig > rightBig) return 1;
    return 0;
  } catch {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }
}
